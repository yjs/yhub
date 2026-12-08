import * as Y from '@y/y'
import * as t from 'lib0/testing'
import * as array from 'lib0/array'
import * as object from 'lib0/object'
import * as promise from 'lib0/promise'
import * as utils from './utils.js'
import * as keys from '../src/redis/keys.js'
import { cleanupBatch } from '../src/worker.js'

/**
 * yhub across the shards of a redis cluster (`npm run test:cluster`).
 *
 * The documents of the other suites live in one org, so by themselves they touch two slots: the
 * org's and the global one. The tests here spread a dozen orgs over every primary. On a single
 * node they run the same way, and show less.
 */

const { yhub } = utils
const redis = yhub.stream.redis
const orgs = array.unfold(12, i => `shard-${i}`)

const otherPort = utils.testHubPort(14)

// a second server: what it hears of a write comes through the shard of the document
await utils.createTestHub({ worker: null, server: { ...utils.yhub.conf.server, port: otherPort } })

/**
 * @param {number} port
 * @param {string} org
 */
const wsUrl = (port, org) => `ws://localhost:${port}/api/ws/v1/${org}`

/**
 * The id of the primary that holds the keys of `org` - on a single node, that node.
 *
 * @param {string} org
 */
const primaryOf = async org => {
  const nodes = await yhub.stream.instance.primaries()
  if (utils.mode !== 'cluster') return nodes[0].id
  const slot = /** @type {number} */ (await nodes[0].client.sendCommand(['CLUSTER', 'KEYSLOT', keys.encodeTaskKey(org, yhub.stream.prefix)]))
  return /** @type {string} */ (/** @type {any} */ (redis).slots[slot].master.id)
}

/**
 * The orgs of this module have keys on every primary - otherwise the tests below would say
 * nothing about a cluster.
 *
 * @param {t.TestCase} _tc
 */
export const testOrgsCoverEveryPrimary = async _tc => {
  const used = new Set(await promise.all(orgs.map(primaryOf)))
  const nodes = await yhub.stream.instance.primaries()
  t.info(`${orgs.length} orgs on ${used.size} of ${nodes.length} primaries`)
  t.compare(array.from(used).sort(), nodes.map(node => node.id).sort())
}

/**
 * `redis.url` may list several nodes of the cluster. The client asks them one after the other, so
 * a hub starts although some of them do not answer - here two addresses that nothing listens on.
 * The credentials are those of the first url.
 *
 * @param {t.TestCase} _tc
 */
export const testSeedUrls = async _tc => {
  t.skip(utils.mode !== 'cluster')
  const hub = await utils.createTestHub({ redis: object.assign({}, yhub.conf.redis, { url: [utils.redisUrlWithPort(1), utils.redisUrlWithPort(2), utils.redisUrl] }) })
  t.assert((await hub.stream.instance.primaries()).length === (await yhub.stream.instance.primaries()).length)
  t.assert(await hub.stream.getTime(orgs[0]) > 0)
  await hub.destroy()
}

/**
 * A document per org, each on its shard: a write on one server reaches a client of another one,
 * presence included, a worker finds every org through the global index and compacts its document,
 * the orgs are unlisted again, and the updated listing knows every org.
 *
 * @param {t.TestCase} tc
 */
export const testDocumentsOnEveryShard = async tc => {
  const { createWsClient } = await utils.createTestCase(tc)
  const since = `${await yhub.stream.getTime('orgs') - 1}`
  const docs = await promise.all(orgs.map(async org => {
    const [a, b] = await promise.all([
      createWsClient({ waitForSync: true, wsUrl: wsUrl(utils.testHubPort(0), org) }),
      createWsClient({ waitForSync: true, wsUrl: wsUrl(otherPort, org) })
    ])
    return { org, a, b }
  }))
  docs.forEach(({ org, a }) => {
    a.ydoc.get().setAttr('org', org)
    a.provider.awareness.setLocalStateField('user', { name: org })
  })
  await promise.all(docs.map(async ({ org, a, b }) => {
    await utils.waitDocsSynced(a.ydoc, b.ydoc)
    t.assert(b.ydoc.get().getAttr('org') === org, 'the update crossed servers')
    await promise.until(10000, () => array.from(b.provider.awareness.getStates().values()).some(state => state?.user?.name === org && state.userid === 'user1'))
  }))
  t.info('every write reached the other server, with its presence')
  utils.cleanPreviousClients()
  await utils.waitTasksProcessed(yhub)
  for (const org of orgs) {
    const { gcDoc } = await yhub.getDoc({ org, docid: tc.testName + '-index', branch: 'main' }, { gc: true })
    const ydoc = new Y.Doc()
    Y.applyUpdate(ydoc, gcDoc)
    t.assert(ydoc.get().getAttr('org') === org, 'compacted and persisted')
  }
  // a drained org stays listed until its next visit, taskDebounce later
  await promise.untilAsync(async () => (await redis.zmScore(yhub.stream.nextTaskKey, orgs)).every(score => score == null), 30000, 100)
  t.info('every org was visited and unlisted')
  const listed = (await yhub.stream.getUpdatedOrgs({ since, orgs })).orgs.map(entry => entry.org)
  t.compare(listed.sort(), orgs.slice().sort(), 'every org is in the updated-orgs index')
  await promise.all(orgs.map(org => yhub.deleteDoc({ org, docid: tc.testName + '-index', branch: 'main' }, { hard: true })))
}

/**
 * The cleanup lists the orgs that have a queue and are not listed - what a crash leaves behind.
 * It scans one primary per batch, from the cursor it keeps for that primary, so a turn over the
 * primaries finds the queues of all of them.
 *
 * @param {t.TestCase} _tc
 */
export const testCleanupListsEveryPrimary = async _tc => {
  const prefix = 'yhub:testing:cleanup'
  await utils.deleteKeys(`${prefix}:*`)
  const redisConf = object.assign({}, utils.yhub.conf.redis, { prefix, minMessageLifetime: 100 })
  const hub = await utils.createTestHub({ redis: redisConf })
  // a queue per org that no flush listed
  await promise.all(orgs.map(org => utils.parkTask({ compact: 'garbage' }, org, hub)))
  t.assert(await redis.zCard(hub.stream.nextTaskKey) === 0, 'no org is listed')
  const nodes = await yhub.stream.instance.primaries()
  // a batch scans about 1,000 keys of one primary, so a pass can take several turns
  for (let turn = 0; turn < nodes.length * 200 && await redis.zCard(hub.stream.nextTaskKey) < orgs.length; turn++) {
    await cleanupBatch(hub.stream, turn)
  }
  t.compare((await redis.zRangeWithScores(hub.stream.nextTaskKey, 0, -1)).map(({ value, score }) => [value, score]).sort(), orgs.map(org => [org, 0]).sort(), 'every org is listed, to be visited now')
  t.compare(object.keys(await redis.hGetAll(hub.stream.cleanupKey)).sort(), nodes.map(node => node.id).sort(), 'one cursor per primary')
  // a worker visits them: the task that does not decode is discarded, the empty queue deleted
  // and the org unlisted
  const worker = await utils.createTestHub({ redis: redisConf, worker: { taskConcurrency: 5, taskDebounce: 1000 } })
  await promise.untilAsync(async () => await redis.zCard(hub.stream.nextTaskKey) === 0 && await worker.stream.getPendingTasksSize() === 0, 30000, 100)
  for (const org of orgs) t.assert(await redis.exists(keys.encodeTaskKey(org, prefix)) === 0)
  await promise.all([hub.destroy(), worker.destroy()])
  await utils.deleteKeys(`${prefix}:*`)
}
