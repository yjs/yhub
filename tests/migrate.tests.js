import * as Y from '@y/y'
import * as t from 'lib0/testing'
import * as buffer from 'lib0/buffer'
import * as object from 'lib0/object'
import * as promise from 'lib0/promise'
import * as utils from './utils.js'
import * as keys from '../src/redis/keys.js'
import { migrate, pageSize } from '../src/redis/migrate.js'

/**
 * `bin/migrate-redis.js`: the keys of a 0.11 deployment - seeded here by hand, on a prefix of its
 * own - become the current layout, without their awareness entries, the org index gets the learn
 * stamps of this release, and a worker of this release compacts what was on the streams. A second
 * run changes nothing.
 *
 * The old layout has no hash tags, so its keys cannot be renamed on a cluster: the migration runs
 * on the single node the old release used.
 *
 * @param {t.TestCase} _tc
 */
export const testMigrateFromTheOldLayout = async _tc => {
  t.skip(utils.mode !== 'standalone')
  const prefix = 'yhub:testing:migrate'
  const redis = utils.yhub.stream.redis
  await utils.deleteKeys(`${prefix}:*`)
  const org = 'an org'
  /**
   * @param {string} docid
   */
  const ref = docid => ({ org, docid, branch: 'main' })
  /**
   * @param {string} docid
   */
  const room = docid => `${prefix}:room:${keys.uriEncode(org)}:${docid}:main`
  /**
   * @param {string} key
   * @param {any} m
   */
  const add = (key, m) => redis.xAdd(key, '*', { m: Buffer.from(buffer.encodeAny(m)) })
  const presence = { type: 'awareness:v1', update: new Uint8Array([1, 2, 3]) }
  const worker = `${prefix}:worker`
  await redis.xGroupCreate(worker, worker, '0', { MKSTREAM: true })
  /**
   * @param {string} docid
   */
  const enqueue = async docid => {
    await redis.xAdd(worker, '*', { compact: room(docid) })
    await redis.xReadGroup(worker, 'pending', { key: worker, id: '>' }, { COUNT: 1 })
  }
  // a document with content, presence and an auth check, over three pages of the migration's reads
  await enqueue('kept')
  await add(room('kept'), utils.createUpdateMessage('migrated'))
  for (let i = 0; i < 2 * pageSize; i++) await add(room('kept'), presence)
  await add(room('kept'), utils.nopMessage)
  // a document with presence only, over two pages
  await enqueue('presence')
  for (let i = 0; i <= pageSize; i++) await add(room('presence'), presence)
  // a document with compaction off: no task
  await add(room('off'), utils.createUpdateMessage('off'))
  await redis.sAdd(`${prefix}:compaction_disabled`, room('off'))
  // a quarantined stream
  const quarantined = `${prefix}:quarantine_room:${keys.uriEncode(org)}:kept:main:q1`
  await add(quarantined, utils.createUpdateMessage('quarantined'))
  for (let i = 0; i <= pageSize; i++) await add(quarantined, presence)
  await redis.set(`${prefix}:cache:${keys.uriEncode(org)}:kept:main:changeset:`, 'cached')
  // the org index: learn stamps in ms, and the orgs of one flush share one
  const learned = 1700000000000
  await redis.zAdd(keys.encodeOrgUpdatedKey(prefix), [{ value: 'a:1', score: learned }, { value: 'b:2', score: learned }, { value: 'c:3', score: learned + 1 }])

  t.compare(await migrate(redis, prefix), { streams: 2, emptied: 1, quarantines: 1, disabled: 1, tasks: 1, orgs: 3, cached: 1, conflicts: 0 })

  const redisConf = object.assign({}, utils.yhub.conf.redis, { prefix, minMessageLifetime: 100 })
  const hub = await utils.createTestHub({ redis: redisConf })
  /**
   * @type {Array<string>}
   */
  const left = []
  for await (const batch of redis.scanIterator({ MATCH: `${prefix}:*` })) left.push(...batch)
  t.compare(left.sort(), [
    keys.encodeCompactionDisabledKey(org, prefix),
    keys.encodeDocKey(ref('kept'), prefix),
    keys.encodeDocKey(ref('off'), prefix),
    keys.encodeNextTaskKey(prefix),
    keys.encodeOrgUpdatedKey(prefix),
    keys.encodeQuarantineKey(ref('kept'), prefix, 'q1'),
    keys.encodeTaskKey(org, prefix)
  ].sort(), 'only keys of the new layout are left')
  const [{ messages }] = await hub.stream.getMessages([{ docRef: ref('kept'), clock: '0' }])
  t.compare(messages.map(m => m.type), ['ydoc:update:v1', 'auth:check:v1'], 'the stream lost its awareness entries, and nothing else')
  t.compare((await utils.taskEntries(org, hub)).map(e => e.message), [{ compact: keys.encodeDocMember(ref('kept')) }], 'one task: for the stream with compaction on')
  t.compare((await utils.pendingTasks(org, hub)).map(p => p.consumer), ['pending'])
  t.compare(await redis.zRangeWithScores(keys.encodeNextTaskKey(prefix), 0, -1), [{ value: org, score: 0 }], 'the org is listed, to be visited now')
  t.compare(await hub.stream.getDisabledCompactionDocRefs(), [ref('off')])
  t.compare(await hub.stream.getQuarantineStreams(ref('kept')), ['q1'])
  t.assert((await utils.streamEntries(ref('kept'), hub)).length === 2 && await redis.xLen(keys.encodeQuarantineKey(ref('kept'), prefix, 'q1')) === 1)

  t.compare(await redis.zRangeWithScores(keys.encodeOrgUpdatedKey(prefix), 0, -1), [{ value: 'a:1', score: learned * 1000 }, { value: 'b:2', score: learned * 1000 + 1 }, { value: 'c:3', score: (learned + 1) * 1000 }], 'every org has a learn stamp of its own, in the old order')
  // a cursor that the old release handed out names the same point: what was learned after it
  t.compare(await hub.stream.getUpdatedOrgs({ since: `${learned}`, limit: 1, orgs: '*' }), { orgs: [{ org: 'b', t: 2 }], next: `${learned}-1` }, 'the orgs that shared its millisecond can be listed again, the later ones are not missed')

  t.compare(await migrate(redis, prefix), { streams: 0, emptied: 0, quarantines: 0, disabled: 0, tasks: 0, orgs: 0, cached: 0, conflicts: 0 }, 'a second run finds nothing to do')
  // a run that broke off left old stamps behind, here one that shared its millisecond with `c`
  await redis.zAdd(keys.encodeOrgUpdatedKey(prefix), { value: 'd:4', score: learned + 1 })
  t.assert((await migrate(redis, prefix)).orgs === 1)
  t.assert(await redis.zScore(keys.encodeOrgUpdatedKey(prefix), 'd:4') === (learned + 1) * 1000 + 1, 'stamped after what the earlier run wrote')

  // a worker of this release compacts what was migrated
  const workerHub = await utils.createTestHub({ redis: redisConf, worker: { taskConcurrency: 5, taskDebounce: 1000 } })
  await workerHub.stream.enableCompaction(ref('off'))
  await promise.untilAsync(async () => await workerHub.stream.getPendingTasksSize() === 0 && (await workerHub.stream.getActiveStreams()).length === 0, 30000, 100)
  for (const [docid, content] of [['kept', 'migrated'], ['off', 'off']]) {
    const { gcDoc } = await workerHub.getDoc(ref(docid), { gc: true })
    const ydoc = new Y.Doc()
    Y.applyUpdate(ydoc, gcDoc)
    t.compare(ydoc.get('text').toString(), content)
    await workerHub.deleteDoc(ref(docid), { hard: true })
  }
  await promise.untilAsync(async () => await workerHub.stream.getPendingTasksSize() === 0 && (await workerHub.stream.getActiveStreams()).length === 0, 30000, 100)
  await promise.all([hub.destroy(), workerHub.destroy()])
  await utils.deleteKeys(`${prefix}:*`)
}
