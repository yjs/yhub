/**
 * Presence (proposals/presence-index.md): which users are connected to which documents of an org.
 * It follows the websocket, not awareness: the server that holds a socket writes it.
 *
 *   presence       zset  `<userid>:<connection id>` → ms of the connection's last heartbeat
 *   presence_docs  zset  doc member → the stamp of the last change of the document's presence,
 *                        negative if that change left nobody connected
 *
 * A heartbeat is the redis TIME. A server renews its connections every `outdatedTimeout` / 2. A
 * connection is present while its heartbeat is newer than `outdatedTimeout`, and is removed once
 * it is older than twice that: by the worker, or by a reader that met it. A document's zset
 * expires that long after its last heartbeat.
 *
 * A stamp is `max(TIME in ms × 1000, the highest stamp of the org + 1)`: the stamps of an org
 * strictly increase, so a reader that holds one can ask for what changed after it. A document
 * is stamped when a connection is added or removed, and when a heartbeat brings back a
 * connection that was not present anymore - never by another heartbeat. `presence_docs` has no
 * TTL: the worker empties it. A document that emptied stays in it for `minMessageLifetime`, so
 * that a reader with a cursor hears of it.
 *
 * The servers write what they know and clean up nothing. What a server that died left behind is
 * the worker's: an org has one presence task in its queue (`org-tasks.js`) while it has a
 * `presence_docs`, and a run of that task checks every document that is listed as open. The
 * write that creates `presence_docs` enqueues the task, and the completion of a run enqueues its
 * successor if `presence_docs` still exists - each in one script, so the two stay one fact.
 *
 * A read is plain commands, with the redis TIME in the same transaction: javascript decides who
 * is present.
 */

import * as redis from 'redis'
import * as array from 'lib0/array'
import * as map from 'lib0/map'
import * as math from 'lib0/math'
import * as promise from 'lib0/promise'
import { outdatedTimeout } from '@y/protocols/awareness'
import * as keys from './keys.js'
import { markOrgUpdated } from './global.js'
import { group, luaEnqueuePresence } from './org-tasks.js'
import { timeReplyToMs } from './clock.js'
import { logger } from '../logger.js'

const log = logger.child({ module: 'stream' })

/**
 * @typedef {import('../stream.js').Stream} Stream
 */

/**
 * @typedef {import('../types.js').DocRef} DocRef
 */

/**
 * A document of an org.
 *
 * @typedef {{ docid: string, branch: string }} Doc
 */

/**
 * The connections of a document as redis holds them, oldest heartbeat first.
 *
 * @typedef {Array<{ value: string, score: number }>} Connections
 */

/**
 * The documents of one transaction, and of one pipeline.
 */
const batchSize = 500

/**
 * Lua: `now`, the redis TIME in ms, and `mark(index, doc, open)`, which stamps `doc` in the
 * `presence_docs` `index` - negative if nobody is connected.
 */
const luaMark = `
  local time = redis.call("TIME")
  local now = time[1] * 1000 + math.floor(time[2] / 1000)
  local stamp
  local function mark(index, doc, open)
    if stamp then stamp = stamp + 1 else
      stamp = now * 1000
      local top = redis.call("ZRANGE", index, -1, -1, "WITHSCORES")
      if top[2] then stamp = math.max(stamp, tonumber(top[2]) + 1) end
      local bottom = redis.call("ZRANGE", index, 0, 0, "WITHSCORES")
      if bottom[2] then stamp = math.max(stamp, 1 - tonumber(bottom[2])) end
    end
    redis.call("ZADD", index, open and stamp or -stamp, doc)
  end
`

export const scripts = {
  /**
   * A server adds, renews or removes connections of one document (§4).
   */
  writePresence: redis.defineScript({
    NUMBER_OF_KEYS: 3,
    SCRIPT: `
      -- KEYS[1]  the document's presence
      -- KEYS[2]  the org's presence_docs
      -- KEYS[3]  the org's task queue
      -- ARGV[1]  outdatedTimeout (ms)
      -- ARGV[2]  the doc member
      -- ARGV[3]  n: the number of connections to add or renew
      -- ARGV[4+] those connections, then the connections to remove
      -- returns 1 if it enqueued the org's presence task, else 0
      ${luaMark}
      ${luaEnqueuePresence}
      local doc, n = ARGV[2], tonumber(ARGV[3])
      local changed = false
      -- the connections that are stored and not present: without a heartbeat for outdatedTimeout
      local away = n > 0 and redis.call("ZCOUNT", KEYS[1], "-inf", now - ARGV[1]) or 0
      for i = 4, 3 + n do
        if redis.call("ZADD", KEYS[1], now, ARGV[i]) == 1 then changed = true end
      end
      -- a renewed connection that was not present anymore, of a server that was stalled: every
      -- read since left its user out, also the read of a reader with a cursor
      if away > 0 and redis.call("ZCOUNT", KEYS[1], "-inf", now - ARGV[1]) < away then changed = true end
      if #ARGV > 3 + n and redis.call("ZREM", KEYS[1], unpack(ARGV, 4 + n)) > 0 then changed = true end
      local open = n > 0 or redis.call("EXISTS", KEYS[1]) == 1
      if n > 0 then redis.call("PEXPIRE", KEYS[1], ARGV[1] * 2) end
      -- the stamp of the document's last change, negative if that change left nobody connected.
      -- 0: presence_docs does not hold the document
      local listed = tonumber(redis.call("ZSCORE", KEYS[2], doc) or 0)
      local enqueued = 0
      -- a change, or presence_docs does not say what is the case: redis lost the member or the
      -- document's zset, or the worker closed the document while its server was stalled
      if changed or (open and listed <= 0) or (not open and listed > 0) then
        -- the task that makes a worker check the org: one while it has a presence_docs
        if redis.call("EXISTS", KEYS[2]) == 0 then
          enqueuePresence(KEYS[3])
          enqueued = 1
        end
        mark(KEYS[2], doc, open)
      end
      return enqueued
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} presenceKey
     * @param {string} presenceDocsKey
     * @param {string} taskKey
     * @param {string} member
     * @param {Array<string>} add
     * @param {Array<string>} remove
     */
    parseCommand (parser, presenceKey, presenceDocsKey, taskKey, member, add, remove) {
      parser.pushKey(presenceKey)
      parser.pushKey(presenceDocsKey)
      parser.pushKey(taskKey)
      parser.push(outdatedTimeout.toString(), member, add.length.toString(), ...add, ...remove)
    },
    transformReply (reply) { return reply }
  }),
  /**
   * The worker, or a reader, checks one document (§5): the connections that a dead server left
   * go, and `presence_docs` says whether the document has connections.
   */
  cleanPresence: redis.defineScript({
    NUMBER_OF_KEYS: 2,
    SCRIPT: `
      -- KEYS[1]  the document's presence
      -- KEYS[2]  the org's presence_docs
      -- ARGV[1]  outdatedTimeout (ms)
      -- ARGV[2]  the doc member
      -- returns 0 if presence_docs does not hold the document, else 1
      ${luaMark}
      local doc = ARGV[2]
      -- a document that presence_docs does not hold is listed by its next heartbeat, with a task
      local listed = tonumber(redis.call("ZSCORE", KEYS[2], doc) or 0)
      if listed == 0 then return 0 end
      -- the connections without a heartbeat for twice outdatedTimeout. A number is formatted,
      -- not concatenated: tostring rounds to 14 digits
      local trimmed = redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", "(" .. string.format("%.0f", now - ARGV[1] * 2)) > 0
      local open = redis.call("EXISTS", KEYS[1]) == 1
      if open and (trimmed or listed < 0) then mark(KEYS[2], doc, true) end
      if not open and listed > 0 then mark(KEYS[2], doc, false) end
      return 1
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} presenceKey
     * @param {string} presenceDocsKey
     * @param {string} member
     */
    parseCommand (parser, presenceKey, presenceDocsKey, member) {
      parser.pushKey(presenceKey)
      parser.pushKey(presenceDocsKey)
      parser.push(outdatedTimeout.toString(), member)
    },
    transformReply (reply) { return reply }
  }),
  /**
   * The completion of a presence task (§5): forget the documents that emptied long ago, and
   * enqueue the successor if `presence_docs` still exists.
   */
  completePresence: redis.defineScript({
    NUMBER_OF_KEYS: 2,
    SCRIPT: `
      -- KEYS[1]  the org's presence_docs
      -- KEYS[2]  the org's task queue
      -- ARGV[1]  minMessageLifetime (ms): how long a document that emptied stays in presence_docs
      -- ARGV[2]  the id of the task
      -- returns 1 if it completed the task, 0 if another worker did
      ${luaMark}
      ${luaEnqueuePresence}
      -- the stamps of the documents that emptied so long ago that no cursor asks for them.
      -- Computed before the first write: an error from here on would leave presence_docs
      -- without a task
      local old = "(-" .. string.format("%.0f", (now - ARGV[1]) * 1000)
      local acked = redis.call("XACK", KEYS[2], "${group}", ARGV[2])
      redis.call("XDEL", KEYS[2], ARGV[2])
      -- acked == 0: another worker took the task over and completed it. The successor is its
      if acked == 1 then
        redis.call("ZREMRANGEBYSCORE", KEYS[1], old, "(0")
        if redis.call("EXISTS", KEYS[1]) == 1 then enqueuePresence(KEYS[2]) end
      end
      return acked
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} presenceDocsKey
     * @param {string} taskKey
     * @param {number} minMessageLifetime
     * @param {string} taskId
     */
    parseCommand (parser, presenceDocsKey, taskKey, minMessageLifetime, taskId) {
      parser.pushKey(presenceDocsKey)
      parser.pushKey(taskKey)
      parser.push(minMessageLifetime.toString(), taskId)
    },
    transformReply (reply) { return reply }
  })
}

/**
 * A connection as the member of its document's zset. `id` names the connection among all servers
 * and has no colon.
 *
 * @param {string} userid
 * @param {string} id
 */
export const encodeConnection = (userid, id) => `${keys.uriEncode(userid)}:${id}`

/**
 * Add or renew the connections `add` of `docRef`, and remove the connections `remove`.
 *
 * @internal
 * @param {Stream} stream
 * @param {DocRef} docRef
 * @param {Array<string>} add
 * @param {Array<string>} remove
 */
export const writePresence = async (stream, docRef, add, remove) => {
  const enqueued = await stream.redis.writePresence(keys.encodePresenceKey(docRef, stream.prefix), keys.encodePresenceDocsKey(docRef.org, stream.prefix), keys.encodeTaskKey(docRef.org, stream.prefix), keys.encodeDocMember(docRef), add, remove)
  // like every write that created a task: the flush lists the org for the workers (global.js)
  enqueued === 1 && markOrgUpdated(stream, docRef.org, 0)
}

/**
 * The heartbeat of a server: renew its connections, with one call per document. While redis is
 * not ready nothing is sent, and the answer is null: node-redis would queue the round until
 * redis is back, and each round meanwhile would queue another - with connections that the
 * server closed since.
 *
 * @internal
 * @param {Stream} stream
 * @param {Array<{ docRef: DocRef, connection: string }>} connections
 * @return {Promise<unknown>|null}
 */
export const renewPresence = (stream, connections) => {
  if (!stream.redis.isReady) return null
  /**
   * @type {Map<string, { docRef: DocRef, add: Array<string> }>}
   */
  const docs = new Map()
  connections.forEach(({ docRef, connection }) => {
    map.setIfUndefined(docs, keys.encodePresenceKey(docRef, stream.prefix), () => ({ docRef, add: /** @type {Array<string>} */ ([]) })).add.push(connection)
  })
  return promise.all(array.from(docs.values()).map(({ docRef, add }) => writePresence(stream, docRef, add, [])))
}

/**
 * Check `docs` of `org`, in pipelines of `batchSize`.
 *
 * @param {Stream} stream
 * @param {string} org
 * @param {Array<Doc>} docs
 */
const cleanPresence = async (stream, org, docs) => {
  const presenceDocsKey = keys.encodePresenceDocsKey(org, stream.prefix)
  for (let i = 0; i < docs.length; i += batchSize) {
    await promise.all(docs.slice(i, i + batchSize).map(({ docid, branch }) => {
      const docRef = { org, docid, branch }
      return stream.redis.cleanPresence(keys.encodePresenceKey(docRef, stream.prefix), presenceDocsKey, keys.encodeDocMember(docRef))
    }))
  }
}

/**
 * A run of the presence task `taskId` of `org`: check every document that is listed as open,
 * then complete the task. Once it ran, no document holds a connection without a heartbeat for
 * twice `outdatedTimeout`, and `presence_docs` lists a document as open if and only if it has
 * connections.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 * @param {string} taskId
 */
export const checkPresence = async (stream, org, taskId) => {
  const presenceDocsKey = keys.encodePresenceDocsKey(org, stream.prefix)
  const open = await stream.redis.zRange(presenceDocsKey, '(0', '+inf', { BY: 'SCORE' })
  await cleanPresence(stream, org, open.map(keys.decodeDocMember))
  await stream.redis.completePresence(presenceDocsKey, keys.encodeTaskKey(org, stream.prefix), stream.minMessageLifetime, taskId)
}

/**
 * The connections of each of `docs`, and the redis time they were read at: one transaction per
 * `batchSize` documents.
 *
 * @param {Stream} stream
 * @param {string} org
 * @param {Array<Doc>} docs
 * @return {Promise<Array<{ connections: Connections, now: number }>>}
 */
const readConnections = async (stream, org, docs) => {
  /**
   * @type {Array<Promise<Array<any>>>}
   */
  const transactions = []
  for (let i = 0; i < docs.length; i += batchSize) {
    const multi = stream.redis.multi()
    docs.slice(i, i + batchSize).forEach(({ docid, branch }) => multi.zRangeWithScores(keys.encodePresenceKey({ org, docid, branch }, stream.prefix), 0, -1))
    transactions.push(multi.time().exec())
  }
  return (await promise.all(transactions)).flatMap(replies => {
    const now = timeReplyToMs(replies[replies.length - 1])
    return replies.slice(0, -1).map(connections => ({ connections, now }))
  })
}

/**
 * Who is present in each of `docs`, and send the cleanup of those that hold what expired: a
 * connection without a heartbeat for twice `outdatedTimeout`, or - if `listed`, which says that
 * `presence_docs` lists them as open - no connection at all. The answer does not wait for the
 * cleanup, and nothing depends on it: the worker does the same.
 *
 * @param {Stream} stream
 * @param {string} org
 * @param {Array<Doc>} docs
 * @param {Array<{ connections: Connections, now: number }>} reads
 * @param {boolean} listed
 * @return {Array<Doc & { userids: Array<string> }>}
 */
const present = (stream, org, docs, reads, listed) => {
  /**
   * @type {Array<Doc>}
   */
  const expired = []
  const res = docs.map((doc, i) => {
    const { connections, now } = reads[i]
    /**
     * @type {Set<string>}
     */
    const userids = new Set()
    connections.forEach(({ value, score }) => {
      score > now - outdatedTimeout && userids.add(keys.uriDecode(value.slice(0, value.indexOf(':'))))
    })
    if (connections.length === 0 ? listed : connections[0].score <= now - outdatedTimeout * 2) expired.push(doc)
    return { docid: doc.docid, branch: doc.branch, userids: array.from(userids) }
  })
  expired.length > 0 && cleanPresence(stream, org, expired).catch(err => log.error({ err, org }, 'error cleaning up presence'))
  return res
}

/**
 * The cursor of a read at `now`: the highest stamp of either sign, or the last stamp of the
 * millisecond before the read if that is later. Whatever changes afterwards is stamped above it.
 *
 * @param {Connections} top
 * @param {Connections} bottom
 * @param {number} now
 */
const cursor = (top, bottom, now) => math.max(math.max(top[0]?.score ?? 0, -(bottom[0]?.score ?? 0)), now * 1000 - 1)

/**
 * Every document of `org` in which somebody is present.
 *
 * @param {Stream} stream
 * @param {string} org
 */
const readAll = async (stream, org) => {
  const presenceDocsKey = keys.encodePresenceDocsKey(org, stream.prefix)
  const [open, top, bottom, time] = /** @type {[Array<string>, Connections, Connections, Array<string>]} */ (/** @type {unknown} */ (await stream.redis.multi()
    .zRange(presenceDocsKey, '(0', '+inf', { BY: 'SCORE' })
    .zRangeWithScores(presenceDocsKey, -1, -1)
    .zRangeWithScores(presenceDocsKey, 0, 0)
    .time()
    .exec()))
  const now = timeReplyToMs(time)
  const docs = open.map(keys.decodeDocMember)
  // one pipeline and no transaction, which would hold redis for the whole org. The time of the
  // read above decides: a heartbeat only moves forward, so a connection that is present at that
  // time, and still stored, is present
  const connections = await promise.all(docs.map(({ docid, branch }) => stream.redis.zRangeWithScores(keys.encodePresenceKey({ org, docid, branch }, stream.prefix), 0, -1)))
  return {
    docs: present(stream, org, docs, connections.map(connections => ({ connections, now })), true).filter(doc => doc.userids.length > 0),
    next: cursor(top, bottom, now).toString(),
    full: true
  }
}

/**
 * Who is present in documents of `org` (§6, §7).
 *
 * - With `docs`: in each of them, in that order.
 * - With `since`, the `next` of an earlier answer: in the documents whose presence changed after
 *   it. A document that emptied has no userids.
 * - With neither, or with a `since` that the changes cannot answer (`full`): in every document
 *   with somebody present. Whatever the reader held before is void.
 *
 * A document in an answer comes with everybody who is present in it.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 * @param {object} [opts]
 * @param {Array<Doc>} [opts.docs]
 * @param {string} [opts.since]
 * @return {Promise<{ docs: Array<Doc & { userids: Array<string> }>, next?: string, full?: boolean }>}
 */
export const readPresence = async (stream, org, { docs, since } = {}) => {
  if (docs != null) return { docs: present(stream, org, docs, await readConnections(stream, org, docs), false) }
  const from = Number(since)
  // without a cursor, or with one that this module did not hand out
  if (!(Number.isSafeInteger(from) && from > 0)) return readAll(stream, org)
  const presenceDocsKey = keys.encodePresenceDocsKey(org, stream.prefix)
  const [open, emptied, top, bottom, time] = /** @type {[Array<string>, Array<string>, Connections, Connections, Array<string>]} */ (/** @type {unknown} */ (await stream.redis.multi()
    .zRange(presenceDocsKey, `(${from}`, '+inf', { BY: 'SCORE' })
    .zRange(presenceDocsKey, '-inf', `(-${from}`, { BY: 'SCORE' })
    .zRangeWithScores(presenceDocsKey, -1, -1)
    .zRangeWithScores(presenceDocsKey, 0, 0)
    .time()
    .exec()))
  const now = timeReplyToMs(time)
  const next = cursor(top, bottom, now)
  // no presence_docs: nobody is connected, whatever the reader holds - the worker emptied it, or
  // redis lost it
  if (top.length === 0) return { docs: [], next: next.toString(), full: true }
  // presence_docs may have forgotten a document that emptied after a cursor this old. And a
  // cursor above every stamp comes from a redis whose clock was ahead
  if (from < (now - stream.minMessageLifetime) * 1000 || from > next) return readAll(stream, org)
  const changed = open.map(keys.decodeDocMember)
  return {
    docs: [
      ...present(stream, org, changed, await readConnections(stream, org, changed), true),
      ...emptied.map(member => ({ ...keys.decodeDocMember(member), userids: /** @type {Array<string>} */ ([]) }))
    ],
    next: next.toString(),
    full: false
  }
}
