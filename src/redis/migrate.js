/**
 * The one-time migration of the redis keys of a 0.11 deployment to the layout of
 * `redis/keys.js` (proposals/document-stream.md §10). It runs while no server and no worker of
 * either release is running, in place, on the single node the old release used.
 *
 *   <p>:room:<org>:<docid>:<branch>             → <p>:doc:{<org>}:<docid>:<branch>
 *   <p>:quarantine_room:<org>:<docid>:<branch>:<qid>
 *                                               → <p>:quarantine:{<org>}:<docid>:<branch>:<qid>
 *   <p>:compaction_disabled, a set of room keys → <p>:compaction_disabled:{<org>}, sets of doc members
 *   <p>:worker, the queue of all orgs           → <p>:task:{<org>}, and the org listed in next_task_id
 *   <p>:cache:*                                 → dropped
 *
 * Awareness is no longer on the document stream: the `awareness:v1` entries of the streams and
 * the quarantines are deleted. A stream that held nothing else is deleted with them, and its
 * member leaves `doc_updated`. `doc_updated`, `org_updated` and `org_last_change` keep their
 * keys. The learn stamps of `org_updated` were ms, one per flush. They become stamps of this
 * release (`redis/global.js`), one per org, in the same order - so a cursor of `GET /updated/v1`
 * that an old release handed out still names the same point.
 *
 * The old layout stored no version. Its queue `<p>:worker` is what tells a process at start that
 * the migration is due (`keys.encodeTaskKey011`), so the queue is deleted last, and then the
 * version of this layout is written (`keys.layoutVersion`). Both wait for a run that migrated
 * every key.
 *
 * A second run finds nothing to do, and a run that broke off is finished by the next one. Apart
 * from that queue's name, this is the only code that knows the old layout.
 */

import * as redis from 'redis'
import * as buffer from 'lib0/buffer'
import * as math from 'lib0/math'
import * as keys from './keys.js'
import { luaEnqueue } from './org-tasks.js'
import { logger } from '../logger.js'

const log = logger.child({ module: 'migrate' })

/**
 * A client of a single node, whatever its scripts.
 *
 * @typedef {redis.RedisClientType<any, any, any, any, {}>} RedisClient
 */

/**
 * The docRef of a key of the old layout: `<p>:<kind>:<org>:<docid>:<branch>[:<qid>]`. Every
 * component is uri-encoded, so none contains a colon.
 *
 * @param {string} key
 * @param {string} prefix
 * @param {string} kind
 */
const decodeOldKey = (key, prefix, kind) => {
  const [org, docid, branch, qid] = key.slice(`${prefix}:${kind}:`.length).split(':').map(keys.uriDecode)
  return { docRef: { org, docid, branch }, qid }
}

/**
 * @param {RedisClient} client
 * @param {string} pattern
 */
const scan = async (client, pattern) => {
  /**
   * @type {Array<string>}
   */
  const found = []
  for await (const batch of client.scanIterator({ MATCH: pattern, COUNT: 1000 })) found.push(...batch)
  return found
}

/**
 * The entries that one read of a stream returns. A stream can hold gigabytes - a quarantine, a
 * document with compaction off - and the migration holds one page of it in memory at a time.
 *
 * @internal
 */
export const pageSize = 100

/**
 * Delete the awareness entries of the stream `key`, one page after the other.
 *
 * @param {RedisClient} client
 * @param {string} key
 * @return {Promise<number>} the number of entries that are left
 */
const stripAwareness = async (client, key) => {
  const reader = client.withTypeMapping({ [redis.RESP_TYPES.BLOB_STRING]: Buffer })
  let left = 0
  let start = '-'
  /**
   * @type {Array<{ id: Buffer, message: Record<string, Buffer> }>}
   */
  let entries
  do {
    entries = /** @type {any} */ (await reader.xRange(key, start, '+', { COUNT: pageSize })) ?? []
    const awareness = entries.filter(entry => entry.message.m != null && buffer.decodeAny(/** @type {Uint8Array<ArrayBuffer>} */ (entry.message.m)).type === 'awareness:v1').map(entry => entry.id.toString())
    if (awareness.length > 0) await client.xDel(key, awareness)
    left += entries.length - awareness.length
    if (entries.length > 0) start = `(${entries[entries.length - 1].id}`
  } while (entries.length === pageSize)
  return left
}

/**
 * Lua: move a stream to its new key. Unless compaction is off for the document, enqueue its
 * compact task and list its org, to be visited now - what the write script and the flush do for a
 * new stream. All in one step: a stream that was moved without its task would never get one. The
 * next run no longer finds it, and a write enqueues a task only for a stream that does not exist
 * yet.
 */
const moveStream = `
  -- KEYS[1]  the stream's old key
  -- KEYS[2]  its new key
  -- KEYS[3]  the org's task queue
  -- KEYS[4]  next_task_id
  -- ARGV[1]  the doc member, or "" if compaction is off for the document
  -- ARGV[2]  the org
  -- returns 0 if the new key exists - nothing is moved then - and 1 otherwise
  ${luaEnqueue}
  if redis.call("RENAMENX", KEYS[1], KEYS[2]) == 0 then return 0 end
  if ARGV[1] ~= "" then
    enqueue(KEYS[3], ARGV[1])
    redis.call("ZADD", KEYS[4], "NX", 0, ARGV[2])
  end
  return 1
`

/**
 * A learn stamp below this is one of the old layout, in ms. As a stamp of this release
 * (ms × 1000) it would name a time before 1973.
 */
const oldStampEnd = 1e14

/**
 * @param {RedisClient} client
 * @param {string} prefix
 */
export const migrate = async (client, prefix) => {
  const layoutKey = keys.encodeLayoutKey(prefix)
  const layout = await client.get(layoutKey)
  if (layout != null && layout !== keys.layoutVersion) throw new Error(`the redis keys under the prefix "${prefix}" have layout ${layout}: they are not the keys of 0.11, and this migration writes layout ${keys.layoutVersion}`)
  const stats = { streams: 0, emptied: 0, quarantines: 0, disabled: 0, tasks: 0, orgs: 0, cached: 0, conflicts: 0 }
  // the documents with compaction off: their streams get no task
  const disabledKey = `${prefix}:compaction_disabled`
  /**
   * @type {Set<string>}
   */
  const disabled = new Set()
  for (const roomKey of await client.sMembers(disabledKey)) {
    const { docRef } = decodeOldKey(roomKey, prefix, 'room')
    await client.sAdd(keys.encodeCompactionDisabledKey(docRef.org, prefix), keys.encodeDocMember(docRef))
    disabled.add(keys.encodeDocKey(docRef, prefix))
    stats.disabled++
  }
  await client.del(disabledKey)
  // the new release may have written already: its documents with compaction off count too
  for (const key of await scan(client, keys.compactionDisabledKeyPattern(prefix))) {
    const org = keys.decodeCompactionDisabledKey(key, prefix)
    ;(await client.sMembers(key)).forEach(member => disabled.add(keys.encodeDocKey({ org, ...keys.decodeDocMember(member) }, prefix)))
  }
  for (const roomKey of await scan(client, `${prefix}:room:*`)) {
    const { docRef } = decodeOldKey(roomKey, prefix, 'room')
    const docKey = keys.encodeDocKey(docRef, prefix)
    if (await stripAwareness(client, roomKey) === 0) {
      // presence only: such a stream no longer exists, and has nothing to compact. The old
      // release kept its member in `doc_updated` for as long as presence kept the stream alive,
      // and only the trim of a stream removes a member. The member goes first: a run that breaks
      // off here finds the stream again.
      await client.zRem(keys.encodeDocUpdatedKey(docRef.org, prefix), keys.encodeDocMember(docRef))
      await client.del(roomKey)
      stats.emptied++
      continue
    }
    // one compact task per live stream with compaction enabled
    const member = disabled.has(docKey) ? '' : keys.encodeDocMember(docRef)
    if (!await client.eval(moveStream, { keys: [roomKey, docKey, keys.encodeTaskKey(docRef.org, prefix), keys.encodeNextTaskKey(prefix)], arguments: [member, docRef.org] })) {
      log.error({ from: roomKey, to: docKey }, 'not migrated: the new key exists. Was the new release started before the migration?')
      stats.conflicts++
      continue
    }
    stats.streams++
    if (member !== '') stats.tasks++
  }
  for (const oldKey of await scan(client, `${prefix}:quarantine_room:*`)) {
    const { docRef, qid } = decodeOldKey(oldKey, prefix, 'quarantine_room')
    await stripAwareness(client, oldKey)
    if (await client.renameNX(oldKey, keys.encodeQuarantineKey(docRef, prefix, qid))) {
      stats.quarantines++
    } else {
      log.error({ from: oldKey }, 'not migrated: the new key exists')
      stats.conflicts++
    }
  }
  // the learn stamps, oldest first: ms × 1000, and the orgs of one flush, which shared a stamp,
  // one after the other. A run that goes on where an earlier one broke off stamps after what
  // that one wrote.
  const orgUpdatedKey = keys.encodeOrgUpdatedKey(prefix)
  const [latest] = await client.zRangeWithScores(orgUpdatedKey, -1, -1)
  let stamp = latest != null && latest.score >= oldStampEnd ? latest.score : 0
  const stamped = (await client.zRangeWithScores(orgUpdatedKey, 0, `(${oldStampEnd}`, { BY: 'SCORE' })).map(({ value, score }) => {
    stamp = math.max(score * 1000, stamp + 1)
    return { value, score: stamp }
  })
  for (let i = 0; i < stamped.length; i += 1000) await client.zAdd(orgUpdatedKey, stamped.slice(i, i + 1000))
  stats.orgs = stamped.length
  // the cache keys carry no hash tag in the old layout, and the new one holds nothing yet
  for (const key of await scan(client, `${prefix}:cache:*`)) {
    await client.del(key)
    stats.cached++
  }
  // last, and only once every key is migrated: the old queue (every stream got its task above),
  // which keeps the processes of this release from starting, and then the version
  if (stats.conflicts === 0) {
    await client.del(keys.encodeTaskKey011(prefix))
    await client.set(layoutKey, keys.layoutVersion)
  }
  return stats
}
