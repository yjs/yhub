/**
 * `Stream`, the redis side of a hub, reachable as `yhub.stream` - and the document stream itself:
 * one redis stream per document that holds what must be replayable (updates, prunes, tombstones,
 * auth checks) until a worker has persisted it.
 *
 * This module is the composition root of `redis/`: it creates the redis instance with the scripts
 * of every module, and wires its pub/sub transport and the pull into `DocSubscriptions`. The design
 * is proposals/document-stream.md, and proposals/presence-index.md for presence; `redis/keys.js`
 * has the key layout.
 */

// eslint-disable-next-line
import * as t from './types.js'
import * as random from 'lib0/random'
import * as redis from 'redis'
import * as promise from 'lib0/promise'
import * as buffer from 'lib0/buffer'
import * as array from 'lib0/array'
import * as math from 'lib0/math'
import * as time from 'lib0/time'
import * as keys from './redis/keys.js'
import * as global from './redis/global.js'
import { createRedis } from './redis/client.js'
import { DocSubscriptions } from './redis/subscriptions.js'
import { scripts as awarenessScripts, readAwareness } from './redis/awareness.js'
import { scripts as presenceScripts } from './redis/presence.js'
import { group, luaEnqueue, luaDequeue, scripts as orgTaskScripts, size as queueSize } from './redis/org-tasks.js'
import { sanitizeRedisClock, isSmallerRedisClock, maxRedisClock, redisClockToMs, timeReplyToMs } from './redis/clock.js'
import { logger } from './logger.js'

const log = logger.child({ module: 'stream' })

/**
 * @typedef {import('./redis/subscriptions.js').Subscriber} StreamSubscriber
 */

/**
 * @typedef {import('./redis/subscriptions.js').StreamMessage} StreamMessage
 */

/**
 * The scripts of the document stream. Every key they touch arrives through KEYS, so each call
 * names its slot - the org's.
 */
const scripts = {
  /**
   * The content write (proposals/document-stream.md §4.1).
   */
  addMessage: redis.defineScript({
    NUMBER_OF_KEYS: 4,
    SCRIPT: `
      -- KEYS[1]  the document's stream
      -- KEYS[2]  the org's doc_updated
      -- KEYS[3]  the org's task queue
      -- KEYS[4]  the org's compaction_disabled
      -- ARGV[1]  the doc member
      -- ARGV[2]  "1" if the message changes the document (isContentMessage), "0" otherwise -
      --          the message itself is an opaque lib0 blob, so this travels separately
      -- ARGV[3]  the lib0-any encoded message
      -- ARGV[4]  the document's notify channel
      -- returns the stream id of the appended entry
      ${luaEnqueue}
      -- 1. the task: one per live stream with compaction enabled
      if redis.call("EXISTS", KEYS[1]) == 0 and redis.call("SISMEMBER", KEYS[4], ARGV[1]) == 0 then
        enqueue(KEYS[3], ARGV[1])
      end
      -- 2. the message
      local id = redis.call("XADD", KEYS[1], "*", "m", ARGV[3])
      if ARGV[2] == "1" then
        redis.call("ZADD", KEYS[2], "GT", string.match(id, "^(%d+)"), ARGV[1])
      end
      -- 3. the notification: the servers that follow the document pull up to this id
      redis.call("SPUBLISH", ARGV[4], cjson.encode({ type = "stream:v1", clock = id }))
      return id
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} docKey
     * @param {string} docUpdatedKey
     * @param {string} taskKey
     * @param {string} compactionDisabledKey
     * @param {string} member
     * @param {boolean} isContent
     * @param {Buffer} message
     * @param {string} channel
     */
    parseCommand (parser, docKey, docUpdatedKey, taskKey, compactionDisabledKey, member, isContent, message, channel) {
      log.debug({ key: docKey, messageSize: message.byteLength }, 'adding message')
      parser.pushKey(docKey)
      parser.pushKey(docUpdatedKey)
      parser.pushKey(taskKey)
      parser.pushKey(compactionDisabledKey)
      parser.push(member, isContent ? '1' : '0', message, channel)
    },
    transformReply (reply) { return reply }
  }),
  /**
   * The completion of a compact task: ack it, trim the stream, and either delete the emptied
   * stream or enqueue the successor task.
   */
  trimMessages: redis.defineScript({
    NUMBER_OF_KEYS: 3,
    SCRIPT: `
      -- KEYS[1]  the document's stream
      -- KEYS[2]  the org's doc_updated
      -- KEYS[3]  the org's task queue
      -- ARGV[1]  minId: the last stream id the worker processed (the persisted row covers every
      --          content entry up to it) - entries up to it may go
      -- ARGV[2]  maxAgeMs: entries younger than this stay regardless (minMessageLifetime)
      -- ARGV[3]  the compact task id to ack, or "" for none
      -- ARGV[4]  the doc member
      ${luaEnqueue}
      local function incStreamId(id)
        local ts, seq = string.match(id, "^(%d+)-?(%d*)$")
        if seq == "" then seq = "0" end
        return ts .. "-" .. (tonumber(seq) + 1)
      end
      local acked = redis.call("XACK", KEYS[3], "${group}", ARGV[3])
      redis.call("XDEL", KEYS[3], ARGV[3])
      -- acked == 0 means another worker reclaimed this task (long-running worker completing
      -- late) and its trimMessages already ran — that invocation owns the stream's lifecycle.
      -- A late worker must not touch the stream: trimming/DELeting it here could delete the
      -- key while the successor task is still pending, so the next write would enqueue a
      -- second compact task and spawn a concurrent task chain for the same document.
      if acked == 1 then
        local minidLifetime = (redis.call("TIME")[1] * 1000) - tonumber(ARGV[2])
        local minid = ARGV[1]
        local minidTs = tonumber(string.match(minid, "^(%d+)"))
        if minidTs < minidLifetime then
          minidLifetime = incStreamId(minid)
        else
          minidLifetime = tostring(minidLifetime)
        end
        redis.call("XTRIM", KEYS[1], "MINID", minidLifetime)
        if redis.call("XLEN", KEYS[1]) == 0 then
          redis.call("DEL", KEYS[1])
          redis.call("ZREM", KEYS[2], ARGV[4])
        else
          enqueue(KEYS[3], ARGV[4])
        end
      end
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} docKey
     * @param {string} docUpdatedKey
     * @param {string} taskKey
     * @param {string} minId
     * @param {number} maxAgeMs - in milliseconds
     * @param {string} taskId
     * @param {string} member
     */
    parseCommand (parser, docKey, docUpdatedKey, taskKey, minId, maxAgeMs, taskId, member) {
      parser.pushKey(docKey)
      parser.pushKey(docUpdatedKey)
      parser.pushKey(taskKey)
      parser.push(minId, maxAgeMs.toString(), taskId, member)
    },
    transformReply (reply) { return reply }
  }),
  disableCompaction: redis.defineScript({
    NUMBER_OF_KEYS: 2,
    SCRIPT: `
      -- KEYS[1]  the org's compaction_disabled
      -- KEYS[2]  the org's task queue
      -- ARGV[1]  the doc member
      ${luaDequeue}
      redis.call("SADD", KEYS[1], ARGV[1])
      dequeue(KEYS[2], ARGV[1])
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} compactionDisabledKey
     * @param {string} taskKey
     * @param {string} member
     */
    parseCommand (parser, compactionDisabledKey, taskKey, member) {
      parser.pushKey(compactionDisabledKey)
      parser.pushKey(taskKey)
      parser.push(member)
    },
    transformReply (reply) { return reply }
  }),
  enableCompaction: redis.defineScript({
    NUMBER_OF_KEYS: 3,
    SCRIPT: `
      -- KEYS[1]  the org's compaction_disabled
      -- KEYS[2]  the org's task queue
      -- KEYS[3]  the document's stream
      -- ARGV[1]  the doc member
      ${luaEnqueue}
      if redis.call("SREM", KEYS[1], ARGV[1]) == 1 and redis.call("EXISTS", KEYS[3]) == 1 then
        enqueue(KEYS[2], ARGV[1])
      end
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} compactionDisabledKey
     * @param {string} taskKey
     * @param {string} docKey
     * @param {string} member
     */
    parseCommand (parser, compactionDisabledKey, taskKey, docKey, member) {
      parser.pushKey(compactionDisabledKey)
      parser.pushKey(taskKey)
      parser.pushKey(docKey)
      parser.push(member)
    },
    transformReply (reply) { return reply }
  }),
  /**
   * The clock of the node that holds the key.
   */
  nodeTime: redis.defineScript({
    NUMBER_OF_KEYS: 1,
    SCRIPT: 'return redis.call("TIME")',
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} key
     */
    parseCommand (parser, key) {
      parser.pushKey(key)
    },
    /**
     * @param {any} reply
     * @return {Array<string>}
     */
    transformReply (reply) { return reply }
  })
}

/**
 * The clock of the last message in `messages` that changed the document (see `isContentMessage`),
 * or `base` when none did - never below `base`, which is the clock the persisted rows carry.
 *
 * @param {Array<t.Message & { redisClock: string }>} messages - in clock order
 * @param {string} base
 */
export const lastContentClock = (messages, base) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (t.isContentMessage(messages[i].type)) return maxRedisClock(base, messages[i].redisClock)
  }
  return base
}

/**
 * The arguments of the `addMessage` script. `encoded` is the message as it is stored, for a
 * caller that already holds it.
 *
 * @internal
 * @param {Stream} stream
 * @param {t.DocRef} docRef
 * @param {{ type: t.Message['type'] }} m
 * @param {Buffer} [encoded]
 * @return {[string, string, string, string, string, boolean, Buffer, string]}
 */
export const addMessageArgs = (stream, docRef, m, encoded = Buffer.from(buffer.encodeAny(m))) => [
  keys.encodeDocKey(docRef, stream.prefix),
  keys.encodeDocUpdatedKey(docRef.org, stream.prefix),
  keys.encodeTaskKey(docRef.org, stream.prefix),
  keys.encodeCompactionDisabledKey(docRef.org, stream.prefix),
  keys.encodeDocMember(docRef),
  t.isContentMessage(m.type),
  encoded,
  keys.encodeNotifyChannel(docRef, stream.prefix)
]

/**
 * Read the entries of `docRef`'s stream after `clock`: its messages, and the id of the last entry
 * read - `clock` itself if there was none.
 *
 * @internal
 * @param {Stream} stream
 * @param {t.DocRef} docRef
 * @param {string} clock
 * @return {Promise<{ messages: Array<StreamMessage>, lastClock: string }>}
 */
export const readMessages = async (stream, docRef, clock) => {
  const id = sanitizeRedisClock(clock || '0')
  const reads = /** @type {Array<{ messages: Array<{ id: Buffer, message: Record<string, Buffer> }> }> | null} */ (await stream.redis.withTypeMapping({
    [redis.RESP_TYPES.BLOB_STRING]: Buffer
  }).xRead({ key: keys.encodeDocKey(docRef, stream.prefix), id }))
  const entries = reads?.[0]?.messages ?? []
  return {
    lastClock: entries.length > 0 ? array.last(entries).id.toString() : id,
    // an entry without a message is the NOP that `quarantine` leaves behind
    messages: entries.filter(entry => entry.message.m != null).map(entry => {
      const m = buffer.decodeAny(/** @type {Uint8Array<ArrayBuffer>} */ (entry.message.m))
      m.redisClock = entry.id.toString()
      return m
    })
  }
}

export class Stream {
  /**
   * @param {import('./types.js').YHubConfig} config
   */
  constructor (config) {
    this.redisConfig = config.redis
    this.prefix = config.redis.prefix || 'yhub'
    this.consumername = random.uuidv4()
    /**
     * After this timeout, a worker will pick up a task and clean up a stream. Only the worker
     * reads it: `worker.taskDebounce`. (default: 120 seconds)
     */
    this.taskDebounce = config.worker?.taskDebounce ?? 120000
    /**
     * Minimum lifetime of y* update messages in redis streams. (default: 60 seconds)
     */
    this.minMessageLifetime = config.redis.minMessageLifetime ?? 60000
    /**
     * TTL for cached API responses in seconds. (default: 5 seconds)
     * Results are cached for `cacheTtl + computeTime * 2`.
     */
    this.cacheTtl = config.redis.cacheTtl ?? 5
    /**
     * Ms between flushes of the orgs this process wrote to (see `redis/global.js`). (default: 1000)
     */
    this.orgUpdatedFlushInterval = config.redis.orgUpdatedFlushInterval ?? 1000
    /**
     * Ms `destroy` waits for redis to answer the commands already sent, before it drops the
     * connections.
     */
    this.closeTimeout = 10000
    this.orgUpdatedKey = keys.encodeOrgUpdatedKey(this.prefix)
    this.orgLastChangeKey = keys.encodeOrgLastChangeKey(this.prefix)
    /**
     * org → ms of its last change (0: written to without a change), not yet flushed to the
     * global slot
     *
     * @type {Map<string, number>}
     */
    this._orgUpdates = new Map()
    /**
     * @type {ReturnType<typeof setTimeout>|null}
     */
    this._orgUpdatesTimeout = null
    this.nextTaskKey = keys.encodeNextTaskKey(this.prefix)
    this.cleanupKey = keys.encodeCleanupKey(this.prefix)
    this._destroyed = false
    /**
     * The redis of `redis.mode` (see `redis/client.js`): the client, its primaries and the
     * transport of its subscriptions.
     *
     * @internal
     */
    this.instance = createRedis(config, { ...scripts, ...global.scripts, ...orgTaskScripts, ...awarenessScripts, ...presenceScripts })
    this.redis = this.instance.client
    /**
     * Ms between the pings on the pub/sub connections (see `redis/pubsub.js`), read when the
     * first subscription opens them. A silence is measured from the last answered ping and can
     * end with the next one, so it lasts up to two intervals when nothing was lost. It is held
     * against `minMessageLifetime`, which a server therefore needs to be at least four
     * intervals, 20 seconds - with less, a reconnect counts as a silence that lasted too long,
     * and closes the server's sockets.
     */
    this.pingInterval = 5000
    /**
     * The documents this process follows for its connections.
     */
    this.subscriptions = new DocSubscriptions({
      createPubSub: handlers => this.instance.createPubSub(handlers, this.pingInterval),
      pull: async (docRef, streamClock, awarenessClock) => {
        const [stream, awareness] = await promise.all([
          streamClock === null ? null : readMessages(this, docRef, streamClock),
          awarenessClock === null ? null : readAwareness(this, docRef, awarenessClock)
        ])
        return { stream, awareness }
      },
      channelOf: docRef => keys.encodeNotifyChannel(docRef, this.prefix),
      minMessageLifetime: this.minMessageLifetime
    })
  }

  /**
   * The current unix time in milliseconds, read from the redis node that holds the keys of `org`,
   * so that timestamps minted on different servers are comparable regardless of their local clock
   * skew. Same clock domain as the stream ids of the org's documents, and therefore as
   * `yhub_ydoc_v1.created`.
   *
   * @param {string} org
   * @return {Promise<number>}
   */
  async getTime (org) {
    return timeReplyToMs(await this.redis.nodeTime(keys.encodeDocUpdatedKey(org, this.prefix)))
  }

  /**
   * The number of compact tasks of all orgs - a scan over every key, and a read of every queue.
   * The presence tasks do not count: an org has one for as long as a websocket is open.
   *
   * @return {Promise<number>}
   */
  async getPendingTasksSize () {
    let size = 0
    for await (const batch of this.redis.scanIterator({ MATCH: keys.taskKeyPattern(this.prefix), COUNT: 1000 })) {
      const sizes = await promise.all(batch.map(key => queueSize(this, keys.decodeTaskKey(key, this.prefix))))
      sizes.forEach(n => { size += n })
    }
    return size
  }

  /**
   * The keys of the document streams that exist - a scan over every key.
   *
   * @return {Promise<Array<string>>}
   */
  async getActiveStreams () {
    /**
     * @type {Array<string>}
     */
    const streams = []
    for await (const batch of this.redis.scanIterator({ MATCH: keys.docKeyPattern(this.prefix), COUNT: 1000 })) {
      streams.push(...batch)
    }
    return streams
  }

  /**
   * The documents of `org` with live stream content whose last change has a stream clock at or
   * after `from` (unix ms), oldest first - see `encodeDocUpdatedKey` - and `now`, the redis time
   * (ms) read in the same transaction right after the index: a change appended after the read is
   * at `now` or later. `to` (inclusive) bounds the read when a single millisecond is read whole.
   *
   * @param {string} org
   * @param {object} range
   * @param {number} range.from
   * @param {number} [range.to]
   * @param {number} [range.limit]
   * @return {Promise<{ docs: Array<{ docid: string, branch: string, t: number }>, now: number }>}
   */
  async getUpdatedDocs (org, { from, to, limit }) {
    const [members, time] = /** @type {[Array<{ value: string, score: number }>, Array<string>]} */ (/** @type {unknown} */ (await this.redis.multi().zRangeWithScores(keys.encodeDocUpdatedKey(org, this.prefix), from, to ?? '+inf', { BY: 'SCORE', ...(limit == null ? {} : { LIMIT: { offset: 0, count: limit } }) }).time().exec()))
    return { docs: members.map(({ value, score }) => ({ ...keys.decodeDocMember(value), t: score })), now: timeReplyToMs(time) }
  }

  /**
   * One page of the orgs the index learned a change of after `since`, oldest first, each with its
   * last-change clock `t`, and the cursor `next` of the following page. `since` and `next` are
   * learn clocks (see `redis/global.js`): `<ms>-<seq>`, or a plain `<ms>`, which is read as
   * `<ms>-0`. `since` is exclusive. Every org has a learn clock of its own, so the page holds at
   * most `limit` orgs. Without `limit` it holds every org learned after `since`.
   *
   * Stamps strictly increase (`updateOrgs`), so whatever is stamped after a read is past its
   * `next`. And `next` never names the millisecond the page was read in (redis TIME, read in the
   * same transaction right after the index): the orgs learned in it are listed again on the next
   * page, so the change of a listed org that a consumer looks up within that millisecond is not
   * missed (`GET /updated/v1/{org}` ends before the current millisecond). A page that lists orgs
   * can therefore return the `since` it was asked with as `next`.
   *
   * `orgs` restricts the page to the listed orgs - only their entries are read, so the cost follows
   * the list, not the number of orgs in the index. An empty list lists no org. `'*'` reads the index
   * by score. The list must hold unique entries, in any order - the caller filters duplicates (the
   * normalized global `orgs` facet already has): an org named twice would be listed twice.
   *
   * @param {object} page
   * @param {string} page.since
   * @param {number} [page.limit]
   * @param {'*' | Array<string>} page.orgs
   * @return {Promise<{ orgs: Array<{ org: string, t: number }>, next: string }>}
   */
  getUpdatedOrgs (page) {
    return global.getUpdatedOrgs(this, page)
  }

  /**
   * The entries of each document's stream after its clock. A document without such entries is
   * left out of the result.
   *
   * @param {Array<{ docRef: t.DocRef, clock: string }>} docRefs docRef-clock pairs
   * @return {Promise<Array<{ docRef: t.DocRef, messages: Array<StreamMessage>, lastClock: string }>>}
   */
  async getMessages (docRefs) {
    const reads = await promise.all(docRefs.map(({ docRef, clock }) => readMessages(this, docRef, clock)))
    return reads.flatMap((read, i) => isSmallerRedisClock(docRefs[i].clock || '0', read.lastClock) ? [{ docRef: docRefs[i].docRef, ...read }] : [])
  }

  /**
   * @param {t.DocRef} docRef
   * @param {t.Message} m
   */
  async addMessage (docRef, m) {
    const id = await this.redis.addMessage(...addMessageArgs(this, docRef, m))
    // every write marks its org: the flush lists the org for the workers (redis/global.js)
    global.markOrgUpdated(this, docRef.org, t.isContentMessage(m.type) ? redisClockToMs(id) : 0)
    return id
  }

  /**
   * Move the live stream for `docRef` into a quarantine key with a fresh qid.
   *
   * Atomically renames the live stream and inserts a NOP entry into the (now empty) live
   * key. The NOP uses field `nop` (not `m`), so every read path — which filters on
   * `.message.m != null` — ignores it. The reason to leave a NOP behind is that any compact
   * task enqueued before the quarantine is still pending in the worker queue; a fresh write
   * after quarantine would otherwise see `EXISTS(live) == 0` and enqueue a second compact
   * task, causing two workers to persist the same `lastClock` concurrently (duplicate PK).
   *
   * RENAMENX, not RENAME: with sentinels the client sends a transaction again when its
   * connection drops before the answer. The second run finds the quarantine key and leaves it
   * (it only adds a second NOP), where RENAME would move the NOP over the quarantined stream.
   *
   * @param {t.DocRef} docRef
   * @returns {Promise<string | null>} the qid of the created quarantine, or null if nothing to quarantine
   */
  async quarantine (docRef) {
    const live = keys.encodeDocKey(docRef, this.prefix)
    const qid = random.uuidv4()
    const quar = keys.encodeQuarantineKey(docRef, this.prefix, qid)
    try {
      // the index entry goes too: the live key survives (the NOP), but the changes it indexed moved
      // away, and a listing that kept it would have pollers refetch a document whose fetch answers
      // the pre-quarantine state until compaction deletes the key
      await this.redis.multi()
        .renameNX(live, quar)
        .xAdd(live, '*', { nop: '1' })
        .zRem(keys.encodeDocUpdatedKey(docRef.org, this.prefix), keys.encodeDocMember(docRef))
        .exec()
    } catch (e) {
      const err = /** @type {any} */ (e)
      // MULTI runs every queued command; if RENAMENX fails with "no such key" the XADD still
      // ran and left an orphan NOP in the live stream. Clean it up and report the no-op.
      const renameErr = err.replies?.[0]
      if (renameErr instanceof Error && renameErr.message?.includes('no such key')) {
        await this.redis.del(live)
        return null
      }
      throw e
    }
    log.warn({ docRef, qid }, 'quarantined stream')
    return qid
  }

  /**
   * List the qids of all quarantine streams for `docRef`.
   *
   * @param {t.DocRef} docRef
   * @returns {Promise<string[]>}
   */
  async getQuarantineStreams (docRef) {
    // safe to match on directly: `uriEncode` escapes every redis glob metacharacter, so no
    // org/docid/branch can widen this pattern beyond its own document
    const pattern = `${keys.encodeQuarantineKey(docRef, this.prefix, '')}*`
    /**
     * @type {Array<string>}
     */
    const qids = []
    for await (const batch of this.redis.scanIterator({ MATCH: pattern, COUNT: 1000 })) {
      batch.forEach(k => qids.push(k.slice(k.lastIndexOf(':') + 1)))
    }
    return qids
  }

  /**
   * List every quarantine stream across all documents.
   *
   * @returns {Promise<Array<{ docRef: t.DocRef, qid: string }>>}
   */
  async getAllQuarantineStreams () {
    /**
     * @type {Array<{ docRef: t.DocRef, qid: string }>}
     */
    const res = []
    for await (const batch of this.redis.scanIterator({ MATCH: keys.quarantineKeyPattern(this.prefix), COUNT: 1000 })) {
      batch.forEach(k => res.push(keys.decodeQuarantineKey(k, this.prefix)))
    }
    return res
  }

  /**
   * Re-inject a quarantined stream back into the live stream for `docRef`, then delete the
   * quarantine key. Each stored message is re-XADD'd to the live stream (with a fresh redis
   * clock), which re-enqueues the compact worker task if the live stream was empty.
   *
   * @param {t.DocRef} docRef
   * @param {string} qid
   * @returns {Promise<number>} number of messages re-injected
   */
  async unquarantine (docRef, qid) {
    const quar = keys.encodeQuarantineKey(docRef, this.prefix, qid)
    // Quarantined streams are expected to be read-only after quarantine() — nothing in the
    // system writes to `quarantine:*` keys. We rely on that here: we XRANGE the full
    // contents, then DEL the key in a follow-up write. If a concurrent writer could add to
    // the quarantine stream between these calls, the DEL would silently drop those messages.
    const entries = (await this.redis.withTypeMapping({
      [redis.RESP_TYPES.BLOB_STRING]: Buffer
    }).xRange(quar, '-', '+')) ?? []
    const multi = this.redis.multi()
    // the reply index of the last re-injected content message - its id is the org's last change
    let lastContent = -1
    let queued = 0
    for (const entry of entries) {
      const m = entry.message.m
      if (m == null) continue
      const type = buffer.decodeAny(/** @type {Uint8Array<ArrayBuffer>} */ (m)).type
      // auth:check directives are transient (their intent was fulfilled while they were live) and
      // not replay-idempotent - re-injected with a fresh clock they would kick matching
      // connections again, so they are dropped instead
      if (type !== 'auth:check:v1') {
        if (t.isContentMessage(type)) lastContent = queued
        multi.addMessage(...addMessageArgs(this, docRef, { type }, /** @type {Buffer} */ (m)))
        queued++
      }
    }
    multi.del(quar)
    const replies = await multi.exec()
    // like every write: the flush lists the org for the workers
    if (queued > 0) global.markOrgUpdated(this, docRef.org, lastContent >= 0 ? redisClockToMs(/** @type {any} */ (replies[lastContent])) : 0)
    log.info({ docRef, qid, count: entries.length }, 'unquarantined stream')
    return entries.length
  }

  /**
   * Drop every message from `docRef`'s stream, without removing the key.
   *
   * XTRIM, not DEL. DEL resets the stream's `last_id`, so the next entry can be assigned an id
   * that sorts *below* the clock a subscriber already advanced past within the same millisecond
   * - the connections a deletion most needs to reach are exactly the ones that were writing
   * just now, and they would silently never see it. DEL would also flip `EXISTS` to 0, letting
   * the next write enqueue a second compact task alongside the one already pending, which is
   * the same invariant `quarantine` protects with its NOP entry. Redis keeps a stream key alive
   * with zero entries, which is why `trimMessages` has to DEL explicitly.
   *
   * @param {t.DocRef} docRef
   */
  async clearMessages (docRef) {
    await this.redis.xTrim(keys.encodeDocKey(docRef, this.prefix), 'MAXLEN', 0)
    log.info({ docRef }, 'cleared stream')
  }

  /**
   * Delete every quarantined backlog of `docRef`. Nothing else ever removes these keys - they are
   * not trimmed and not listed by `getActiveStreams` - so a purge that skipped them would leave
   * the document's content sitting in redis indefinitely.
   *
   * @param {t.DocRef} docRef
   * @return {Promise<number>} the number of deleted quarantine streams
   */
  async deleteQuarantineStreams (docRef) {
    const qids = await this.getQuarantineStreams(docRef)
    if (qids.length > 0) {
      await this.redis.del(qids.map(qid => keys.encodeQuarantineKey(docRef, this.prefix, qid)))
      log.info({ docRef, count: qids.length }, 'deleted quarantine streams')
    }
    return qids.length
  }

  /**
   * Stop workers from compacting `docRef`. Atomically removes the pending compact task from the
   * worker queue and adds the docRef to the disabled set. While disabled, no new compact task is
   * enqueued for the document (addMessage checks the set), so its stream is neither persisted nor
   * trimmed until compaction is enabled again.
   *
   * @param {t.DocRef} docRef
   */
  async disableCompaction (docRef) {
    await this.redis.disableCompaction(keys.encodeCompactionDisabledKey(docRef.org, this.prefix), keys.encodeTaskKey(docRef.org, this.prefix), keys.encodeDocMember(docRef))
    log.warn({ docRef }, 'disabled compaction')
  }

  /**
   * Re-enable compaction for `docRef`. Removes the docRef from the disabled set and re-enqueues a
   * compact task if its stream exists. No-op if the document wasn't disabled.
   *
   * @param {t.DocRef} docRef
   */
  async enableCompaction (docRef) {
    await this.redis.enableCompaction(keys.encodeCompactionDisabledKey(docRef.org, this.prefix), keys.encodeTaskKey(docRef.org, this.prefix), keys.encodeDocKey(docRef, this.prefix), keys.encodeDocMember(docRef))
    global.markOrgUpdated(this, docRef.org, 0)
    log.info({ docRef }, 'enabled compaction')
  }

  /**
   * List all docRefs with disabled compaction.
   *
   * @return {Promise<Array<t.DocRef>>}
   */
  async getDisabledCompactionDocRefs () {
    /**
     * @type {Array<t.DocRef>}
     */
    const docRefs = []
    for await (const batch of this.redis.scanIterator({ MATCH: keys.compactionDisabledKeyPattern(this.prefix), COUNT: 1000 })) {
      await promise.all(batch.map(async key => {
        const org = keys.decodeCompactionDisabledKey(key, this.prefix)
        ;(await this.redis.sMembers(key)).forEach(member => docRefs.push({ org, ...keys.decodeDocMember(member) }))
      }))
    }
    return docRefs
  }

  /**
   * Close the redis connections. The commands sent before the call get up to `closeTimeout` to be
   * answered, so the messages the closing connections just added still reach redis. Then whatever
   * is still unanswered is rejected and the connections are dropped: neither an unresponsive nor
   * an unreachable redis can hold `destroy`.
   */
  async destroy () {
    /** @type {any} */
    let timeout
    await promise.race([(async () => {
      // a node's replies arrive in order, so once every node answered a ping, every write sent
      // before it has been answered - and a timer later their org marks (a few promise hops behind
      // each reply) have run, in time for the flush below. Sent while redis is reconnecting too:
      // the writes queued meanwhile get their chance. A failed ping, a write that had to retry
      // (NOSCRIPT) or one sent after this leaves its mark to the cleanup and the worker's repair.
      await this.instance.primaries().then(nodes => promise.all(nodes.map(node => node.client.ping()))).catch(() => {})
      await promise.wait(0)
      this._destroyed = true
      // the orgs changed since the last flush
      if (this._orgUpdatesTimeout != null) clearTimeout(this._orgUpdatesTimeout)
      this._orgUpdatesTimeout = null
      await global.flushOrgUpdates(this)
    })(), promise.create(resolve => { timeout = setTimeout(resolve, this.closeTimeout) })])
    clearTimeout(timeout)
    this._destroyed = true
    // `close()` would wait for every queued reply, and can't be aborted once called. `destroy()`
    // rejects the pending commands, which also ends the drain above if it ran out of time
    this.subscriptions.destroy()
    this.instance.destroy()
  }

  /**
   * Follow `docRef` for `subscriber`, from its cursors on (see `redis/subscriptions.js`).
   *
   * @param {t.DocRef} docRef
   * @param {StreamSubscriber} subscriber
   */
  subscribe (docRef, subscriber) {
    this.subscriptions.subscribe(docRef, subscriber)
  }

  /**
   * @param {t.DocRef} docRef
   * @param {StreamSubscriber} subscriber
   */
  unsubscribe (docRef, subscriber) {
    this.subscriptions.unsubscribe(docRef, subscriber)
  }

  /**
   * Trim messages with minId. Also ensure that we only trim messages that are older than maxAgeMs.
   *
   * @param {t.DocRef} docRef
   * @param {string} minId
   * @param {number} maxAgeMs
   * @param {string?} taskid
   */
  async trimMessages (docRef, minId, maxAgeMs, taskid) {
    await this.redis.trimMessages(keys.encodeDocKey(docRef, this.prefix), keys.encodeDocUpdatedKey(docRef.org, this.prefix), keys.encodeTaskKey(docRef.org, this.prefix), sanitizeRedisClock(minId), maxAgeMs, taskid || '', keys.encodeDocMember(docRef))
  }

  /**
   * Drop every cached response of `docRef`. A cache hit never reaches `getDoc`, so without this a
   * response cached just before a deletion would keep being served until it expired.
   *
   * @param {t.DocRef} docRef
   * @return {Promise<number>} the number of dropped entries
   */
  async deleteCachedResponses (docRef) {
    /**
     * @type {Array<string>}
     */
    const cached = []
    for await (const batch of this.redis.scanIterator({ MATCH: `${keys.encodeCacheKeyPrefix(docRef, this.prefix)}*`, COUNT: 1000 })) {
      cached.push(...batch)
    }
    if (cached.length > 0) {
      await this.redis.del(cached)
      log.info({ docRef, count: cached.length }, 'dropped cached responses')
    }
    return cached.length
  }

  /**
   * Cache results for `cacheTtl + computeTime * 2`.
   *
   * The docRef leads the key so that `deleteCachedResponses` can drop everything cached for a
   * document with an exact prefix match. Every component is `uriEncode`d: they are user-controlled, and a
   * raw join would let org='a:b',docid='c' collide with org='a',docid='b:c'.
   *
   * @param {t.DocRef} docRef
   * @param {string} endpoint
   * @param {Array<string>} args
   * @param {() => Promise<Uint8Array>} computeResult
   * @return {Promise<Uint8Array | Buffer>}
   */
  async cachedGet (docRef, endpoint, args, computeResult) {
    const key = `${keys.encodeCacheKeyPrefix(docRef, this.prefix)}${keys.uriEncode(endpoint)}:${args.map(keys.uriEncode).join(':')}`
    const cached = await /** @type {Promise<Buffer | null>} */ (this.redis.withTypeMapping({
      [redis.RESP_TYPES.BLOB_STRING]: Buffer
    }).get(key))
    if (cached != null) {
      log.debug({ endpoint, size: cached.byteLength }, 'cache hit')
      return cached
    }
    log.debug({ endpoint }, 'cache miss')
    const startTime = time.getUnixTime()
    const result = await computeResult()
    const computeTime = math.floor((time.getUnixTime() - startTime) / 1000)
    if (result.byteLength < 100 * 1000 * 1000) {
      // only cache if content is smaller than 100mb
      this.redis.set(key, Buffer.from(result), { EX: this.cacheTtl + computeTime * 2 }).catch(err => log.error({ err }, 'error caching result'))
    }
    return result
  }
}

/**
 * A process starts only on keys of its own layout (`keys.layoutVersion`). On those of another
 * release it would not find what was written, and nothing would show it.
 *
 * @param {Stream} stream
 */
const checkLayout = async stream => {
  // 0.11 stored no version: its task queue tells that its keys are still there
  if (await stream.redis.exists(keys.encodeTaskKey011(stream.prefix)) > 0) {
    throw new Error(`redis holds the keys of yhub 0.11 under the prefix "${stream.prefix}". Stop every server and worker of 0.11 and run bin/migrate-redis.js before this release starts (DEPLOYMENT.md, "Upgrading from 0.11").`)
  }
  const layout = await global.readLayout(stream)
  if (layout !== keys.layoutVersion) {
    throw new Error(`the redis keys under the prefix "${stream.prefix}" have layout ${layout}, and this release of yhub reads and writes layout ${keys.layoutVersion}. It does not start on the keys of another release.`)
  }
}

/**
 * @param {import('./types.js').YHubConfig} config
 */
export const createStream = async config => {
  const ystream = new Stream(config)
  await ystream.redis.connect()
  await checkLayout(ystream).catch(async err => {
    await ystream.destroy()
    throw err
  })
  return ystream
}
