/**
 * The global slot, tag `{orgs}`: the indexes over the orgs. Every function here is one call on
 * that slot.
 *
 * # The updated-orgs index (`org_updated`, `org_last_change`)
 *
 * `org_last_change` is the hash of every org's last-change clock: org → the ms of the stream id
 * of its last content message (the max over its documents' `doc_updated` scores). It is only
 * ever raised.
 *
 * `org_updated` is the zset of every org that ever changed a document, one member `{org}:{t}`
 * per org (`t` being the org's last-change clock), scored by when this index *learned* of that
 * change, its learn stamp: the redis TIME of the `updateOrgs` call that raised `t`, in ms, times
 * 1000 - or the latest stamp + 1 if that is higher. So every org has a stamp of its own, and
 * each is higher than every earlier one: within a call, in a burst of calls, and when redis's
 * clock steps back (a failover to a replica whose clock is behind, an NTP step). A stamp is
 * `ms × 1000 + seq`. More than 1000 stamps in one millisecond carry into the ms part.
 * And a stamp is never below `t` itself: after such a step a stream keeps its ids ahead of the
 * clock, and `GET /updated/v1/{org}` lists a change only once the clock passed it - a cursor
 * that moved past the org before then would never list it again (its `t` stays put while the
 * clock catches up). The stamps can thus run a few ms ahead of the clock in a burst, or as far
 * as a step went until the clock catches up. A stamp, written `<ms>-<seq>`, is the cursor of the
 * global updated listing (`GET /updated/v1`), the learn clock: each process writes its orgs in
 * batches (`markOrgUpdated`), so a change can reach the index well after its own clock - a
 * cursor over the change clocks would skip it, one over the learn clock cannot. One range read
 * returns org, `t` and stamp alike, and since no two orgs share a stamp, a page can end after
 * any org.
 *
 * `updateOrgs` swaps an org's member when its `t` goes up, finding the old one through the hash.
 * Neither key may therefore be edited by hand: a member the hash no longer names would be listed
 * forever. Neither carries a TTL, so `volatile-lru` (DEPLOYMENT.md) never evicts them.
 *
 * Written through `updateOrgs` only: by every process from its own `addMessage` calls, by the
 * worker right before it trims a stream (which repairs a batch lost in a crash), and by
 * `unsafePersistDoc`. It starts empty - an org enters with its first change after the
 * deployment, or when the worker compacts one of its documents, with that document's last change
 * (which can be older than the org's).
 *
 * # The task index (`next_task_id`, `cleanup`)
 *
 * `next_task_id` lists the orgs that have tasks (proposals/document-stream.md §5): org → the time
 * at which its oldest waiting task began to wait. Every score is a time on the clock of this
 * slot. An org is due when its score is at most TIME - taskDebounce - by then its oldest task
 * has idled for `taskDebounce`, which is when a visit can claim it - and workers visit the org
 * with the lowest score first. Score 0 means "visit now".
 *
 * An org is listed by the flush of the process that wrote to it (`updateOrgs`, which only
 * inserts), by a worker's second look, and by the cleanup. Its score is written by the pick and
 * by the worker after a visit. It is unlisted by the worker whose visit found no tasks. The index
 * may list an org that has no tasks, which costs one visit. After a crash it can miss an org that
 * has: `cleanup` holds the cursors of the scan that lists those (see `worker.js`).
 *
 * # The layout version (`layout`)
 *
 * `layout` holds the version of the layout that the keys under this prefix have
 * (`keys.layoutVersion`). The first process on an empty redis writes its own, a migration writes
 * the one it produced, and every process reads it when it starts (`createStream`). It lives in
 * this slot because every process needs the slot anyway, and it carries no TTL.
 */

import * as redis from 'redis'
import * as array from 'lib0/array'
import * as error from 'lib0/error'
import * as math from 'lib0/math'
import * as number from 'lib0/number'
import * as keys from './keys.js'
import { timeReplyToMs } from './clock.js'
import { logger } from '../logger.js'

const log = logger.child({ module: 'stream' })

/**
 * @typedef {import('../stream.js').Stream} Stream
 */

/**
 * The member of an org in `org_updated`. The `updateOrgs` script builds the same string.
 *
 * @param {string} org
 * @param {string|number} t
 */
export const encodeOrgUpdatedMember = (org, t) => `${org}:${t}`

/**
 * Splits at the last colon - `t` is digits, the org may contain colons.
 *
 * @param {string} member
 * @return {{ org: string, t: number }}
 */
export const decodeOrgUpdatedMember = member => {
  const i = member.lastIndexOf(':')
  return { org: member.slice(0, i), t: number.parseInt(member.slice(i + 1)) }
}

/**
 * A learn stamp as the cursor of the global updated listing: `<ms>-<seq>`.
 *
 * @param {number} stamp
 */
export const encodeLearnClock = stamp => `${math.floor(stamp / 1000)}-${stamp % 1000}`

/**
 * A plain `<ms>` is read as `<ms>-0`: the stamps of earlier releases were ms.
 *
 * @param {string} clock
 * @return {number} the stamp
 */
export const decodeLearnClock = clock => {
  const [ms, seq = '0'] = clock.split('-')
  return number.parseInt(ms) * 1000 + number.parseInt(seq)
}

export const scripts = {
  /**
   * Raise orgs' last-change clocks, and stamp every org whose clock went up with the time the
   * index learned of it - swapping its member for one with the new `t`. Both members are built
   * from the string the hash holds, so the old one is always found. A stamp is TIME in ms × 1000,
   * or the stamp before it + 1 if that is higher: every org gets its own, and stamps strictly
   * increase - and at least the org's `t`, a stream clock that can run ahead of TIME. An org
   * whose clock did not go up keeps its stamp: whatever it reports was already learned - stamped
   * after that change happened - so restamping would only list it again (the worker reports
   * every compacted document's clock).
   */
  updateOrgs: redis.defineScript({
    NUMBER_OF_KEYS: 3,
    SCRIPT: `
      -- KEYS[1]  org_updated
      -- KEYS[2]  org_last_change
      -- KEYS[3]  next_task_id
      -- ARGV     org, t pairs - t: unix ms of the org's last change, or 0 for an org that was
      --          written to without a change
      local time = redis.call("TIME")
      local clock = time[1] * 1000 + math.floor(time[2] / 1000)
      -- the next stamp
      local stamp = clock * 1000
      local latest = redis.call("ZRANGE", KEYS[1], -1, -1, "WITHSCORES")
      if latest[2] then stamp = math.max(stamp, tonumber(latest[2]) + 1) end
      for i = 1, #ARGV, 2 do
        local org, t = ARGV[i], tonumber(ARGV[i + 1])
        -- list the org. NX: the score of a listed org is not the flush's to move. t is a time
        -- on the org's node - capped, so that no score lies in the future of this one.
        redis.call("ZADD", KEYS[3], "NX", math.min(t, clock), org)
        local known = redis.call("HGET", KEYS[2], org)
        if t > 0 and (known == false or t > tonumber(known)) then
          if known then redis.call("ZREM", KEYS[1], org .. ":" .. known) end
          redis.call("HSET", KEYS[2], org, ARGV[i + 1])
          stamp = math.max(stamp, t * 1000)
          redis.call("ZADD", KEYS[1], stamp, org .. ":" .. ARGV[i + 1])
          stamp = stamp + 1
        end
      end
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} orgUpdatedKey
     * @param {string} orgLastChangeKey
     * @param {string} nextTaskKey
     * @param {Map<string, number>} orgs org → unix ms of its last change, or 0
     */
    parseCommand (parser, orgUpdatedKey, orgLastChangeKey, nextTaskKey, orgs) {
      parser.pushKey(orgUpdatedKey)
      parser.pushKey(orgLastChangeKey)
      parser.pushKey(nextTaskKey)
      orgs.forEach((t, org) => parser.push(org, t.toString()))
    },
    transformReply (reply) { return reply }
  }),
  /**
   * The pick (§5.4): hand a worker the due org with the lowest score. Its score is raised to
   * TIME - taskDebounce: the org stays due, but sorts behind every other due org, so the next
   * worker is handed the next one.
   */
  pickOrg: redis.defineScript({
    NUMBER_OF_KEYS: 1,
    SCRIPT: `
      -- KEYS[1]  next_task_id
      -- ARGV[1]  taskDebounce
      -- returns false if no org is due, else the org and TIME (ms)
      local time = redis.call("TIME")
      local now = time[1] * 1000 + math.floor(time[2] / 1000)
      local due = now - tonumber(ARGV[1])
      local first = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
      if first[1] == nil or tonumber(first[2]) > due then return false end
      redis.call("ZADD", KEYS[1], due, first[1])
      return { first[1], now }
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} nextTaskKey
     * @param {number} taskDebounce
     */
    parseCommand (parser, nextTaskKey, taskDebounce) {
      parser.pushKey(nextTaskKey)
      parser.push(taskDebounce.toString())
    },
    transformReply (reply) { return reply }
  }),
  /**
   * The commit of a cleanup batch (§5.6): list the orgs whose queue the scan found, and store the
   * scan's new cursor if the old one is still in place - another worker may have scanned the same
   * range and moved it.
   */
  commitCleanup: redis.defineScript({
    NUMBER_OF_KEYS: 2,
    SCRIPT: `
      -- KEYS[1]  next_task_id
      -- KEYS[2]  cleanup
      -- ARGV[1]  the id of the scanned primary
      -- ARGV[2]  the cursor the scan started at
      -- ARGV[3]  the cursor the scan returned
      -- ARGV[4+] the orgs whose queue it found
      for i = 4, #ARGV do
        redis.call("ZADD", KEYS[1], "NX", 0, ARGV[i])
      end
      if (redis.call("HGET", KEYS[2], ARGV[1]) or "0") == ARGV[2] then
        redis.call("HSET", KEYS[2], ARGV[1], ARGV[3])
      end
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} nextTaskKey
     * @param {string} cleanupKey
     * @param {string} primary
     * @param {string} from
     * @param {string} to
     * @param {Array<string>} orgs
     */
    parseCommand (parser, nextTaskKey, cleanupKey, primary, from, to, orgs) {
      parser.pushKey(nextTaskKey)
      parser.pushKey(cleanupKey)
      parser.push(primary, from, to, ...orgs)
    },
    transformReply (reply) { return reply }
  })
}

/**
 * Raise the last-change clock of each org, stamping the orgs whose clock went up as learned now
 * (see `updateOrgs`) - a lower clock than the stored one is ignored - and list each org in the
 * task index, unless it is listed.
 *
 * @internal
 * @param {Stream} stream
 * @param {Map<string, number>} orgs org → unix ms of its last change, or 0 for an org that was
 * written to without a change
 */
export const writeOrgsUpdated = async (stream, orgs) => {
  await stream.redis.updateOrgs(stream.orgUpdatedKey, stream.orgLastChangeKey, stream.nextTaskKey, orgs)
}

/**
 * Note that `org` was written to - with a change at `ms`, or without one (`ms` 0: an auth check,
 * a compaction that was enabled). Collected per process and written by the next
 * `flushOrgUpdates`, at most `orgUpdatedFlushInterval` later. After `destroy` the mark is dropped
 * - the change is on the stream, and the worker's write before trimming reports it. A task it
 * would have listed waits for the cleanup.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 * @param {number} ms
 */
export const markOrgUpdated = (stream, org, ms) => {
  if (stream._destroyed) return
  if ((stream._orgUpdates.get(org) ?? -1) < ms) stream._orgUpdates.set(org, ms)
  stream._orgUpdatesTimeout ??= setTimeout(() => {
    stream._orgUpdatesTimeout = null
    flushOrgUpdates(stream)
  }, stream.orgUpdatedFlushInterval)
}

/**
 * Write the orgs collected by `markOrgUpdated` in one request. A failed write is merged back and
 * retried with the next flush (dropped after `destroy`, like any mark). While redis is unreachable
 * the write is not sent at all and fails the same way: node-redis would queue it until redis is
 * back, and each flush meanwhile would queue another.
 *
 * @internal
 * @param {Stream} stream
 */
export const flushOrgUpdates = async stream => {
  const batch = stream._orgUpdates
  if (batch.size === 0) return
  stream._orgUpdates = new Map()
  try {
    if (!stream.redis.isReady) throw error.create('redis is not ready')
    await writeOrgsUpdated(stream, batch)
  } catch (err) {
    log.error({ err, orgCount: batch.size }, 'error flushing updated orgs')
    batch.forEach((ms, org) => markOrgUpdated(stream, org, ms))
  }
}

/**
 * One page of the orgs the index learned a change of after `since` - see `Stream.getUpdatedOrgs`.
 *
 * @internal
 * @param {Stream} stream
 * @param {object} page
 * @param {string} page.since a learn clock
 * @param {number} [page.limit]
 * @param {'*' | Array<string>} page.orgs
 * @return {Promise<{ orgs: Array<{ org: string, t: number }>, next: string }>}
 */
export const getUpdatedOrgs = async (stream, { since, limit, orgs }) => {
  const { redis, orgUpdatedKey, orgLastChangeKey } = stream
  const from = decodeLearnClock(since)
  /**
   * @type {Array<{ org: string, t: number, stamp: number }>}
   */
  let page
  let now
  if (orgs === '*') {
    const reply = /** @type {[Array<{ value: string, score: number }>, Array<string>]} */ (/** @type {unknown} */ (await redis.multi().zRangeWithScores(orgUpdatedKey, `(${from}`, '+inf', { BY: 'SCORE', ...(limit == null ? {} : { LIMIT: { offset: 0, count: limit } }) }).time().exec()))
    now = timeReplyToMs(reply[1])
    page = reply[0].map(({ value, score }) => ({ ...decodeOrgUpdatedMember(value), stamp: score }))
  } else {
    if (orgs.length === 0) return { orgs: [], next: encodeLearnClock(from) }
    const reply = /** @type {[Array<string|null>, Array<string>]} */ (/** @type {unknown} */ (await redis.multi().hmGet(orgLastChangeKey, orgs).time().exec()))
    now = timeReplyToMs(reply[1])
    const members = orgs.flatMap((org, i) => {
      const t = reply[0][i]
      return t == null ? [] : [encodeOrgUpdatedMember(org, t)]
    })
    // a member gone since the first read was restamped after it, above every stamp listed here - past `next`, so it is listed with its new stamp
    const stamps = members.length === 0 ? [] : await redis.zmScore(orgUpdatedKey, members)
    page = members.flatMap((member, i) => {
      const stamp = stamps[i]
      return stamp == null || stamp <= from ? [] : [{ ...decodeOrgUpdatedMember(member), stamp }]
    }).sort((a, b) => a.stamp - b.stamp).slice(0, limit)
  }
  // `next` ends with the last stamp of the millisecond before the read
  const next = page.length > 0 ? math.max(from, math.min(array.last(page).stamp, now * 1000 - 1)) : from
  return { orgs: page.map(({ org, t }) => ({ org, t })), next: encodeLearnClock(next) }
}

/**
 * The pick: the due org with the lowest score, and the time of this slot (unix ms). `null` if no
 * org is due. The picked org stays due.
 *
 * @internal
 * @param {Stream} stream
 * @return {Promise<{ org: string, time: number } | null>}
 */
export const pickOrg = async stream => {
  const reply = /** @type {[string, number] | null} */ (/** @type {unknown} */ (await stream.redis.pickOrg(stream.nextTaskKey, stream.taskDebounce)))
  return reply == null ? null : { org: reply[0], time: reply[1] }
}

/**
 * Write the score of `org` - if it is still listed. No compare: when two workers race, the last
 * write wins, and every score a worker writes is safe by itself (§5.4).
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 * @param {number} score the time at which the org's oldest waiting task began to wait
 */
export const scoreOrg = async (stream, org, score) => {
  await stream.redis.zAdd(stream.nextTaskKey, { score, value: org }, { condition: 'XX' })
}

/**
 * @internal
 * @param {Stream} stream
 * @param {string} org
 */
export const unlistOrg = async (stream, org) => {
  await stream.redis.zRem(stream.nextTaskKey, org)
}

/**
 * List `org` to be visited now, unless it is listed.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 */
export const listOrg = async (stream, org) => {
  await stream.redis.zAdd(stream.nextTaskKey, { score: 0, value: org }, { condition: 'NX' })
}

/**
 * Where the cleanup's scan of `primary` goes on. '0', the start, for a primary that is new.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} primary
 * @return {Promise<string>}
 */
export const readCleanupCursor = async (stream, primary) => (await stream.redis.hGet(stream.cleanupKey, primary) ?? '0').toString()

/**
 * List `orgs`, and move the scan cursor of `primary` from `from` to `to` if it is still at
 * `from`.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} primary
 * @param {string} from
 * @param {string} to
 * @param {Array<string>} orgs
 */
export const commitCleanup = async (stream, primary, from, to, orgs) => {
  await stream.redis.commitCleanup(stream.nextTaskKey, stream.cleanupKey, primary, from, to, orgs)
}

/**
 * The layout version of the keys under the prefix of `stream`. On a redis that holds none, this
 * writes the version of this release (`keys.layoutVersion`) and answers it.
 *
 * @internal
 * @param {Stream} stream
 * @return {Promise<string>}
 */
export const readLayout = async stream => (await stream.redis.set(keys.encodeLayoutKey(stream.prefix), keys.layoutVersion, { condition: 'NX', GET: true }) ?? keys.layoutVersion).toString()
