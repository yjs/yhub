import * as t from 'lib0/testing'
import * as array from 'lib0/array'
import * as promise from 'lib0/promise'
import * as object from 'lib0/object'
import * as utils from './utils.js'
import { cleanupBatch } from '../src/worker.js'

/**
 * yhub on a master that sentinels watch (`npm run test:sentinel`). The tests here have the
 * sentinels promote the replica, so they skip in the other modes.
 */

const { yhub } = utils
const otherPort = utils.testHubPort(15)

/**
 * The master as the hub's redis client knows it.
 *
 * @param {import('../src/index.js').YHub} hub
 * @return {string|undefined} its port
 */
const masterOf = hub => /** @type {any} */ (hub.stream.redis).getMasterNode()?.port.toString()

/**
 * Have the sentinels promote the replica, and wait until the old master follows the new one and
 * every hub talks to it.
 *
 * @param {Array<import('../src/index.js').YHub>} hubs
 * @return {Promise<string>} the port of the new master
 */
const failover = async hubs => {
  const before = (await utils.sendToSentinel(['SENTINEL', 'GET-MASTER-ADDR-BY-NAME', utils.sentinelName]))[1]
  await utils.sendToSentinel(['SENTINEL', 'FAILOVER', utils.sentinelName])
  let master = before
  await promise.untilAsync(async () => {
    master = (await utils.sendToSentinel(['SENTINEL', 'GET-MASTER-ADDR-BY-NAME', utils.sentinelName]))[1]
    if (master === before) return false
    const [replica] = await utils.sendToSentinel(['SENTINEL', 'REPLICAS', utils.sentinelName])
    return replica != null && replica.flags === 'slave' && replica['master-link-status'] === 'ok'
  }, 30000, 100)
  await promise.until(30000, () => hubs.every(hub => masterOf(hub) === master))
  return master
}

/**
 * `redis.url` may list several sentinels. The client asks them in the order given, so a hub
 * starts although the first one does not answer - here an address that nothing listens on. The
 * credentials of the redis nodes are those of the first url.
 *
 * @param {t.TestCase} _tc
 */
export const testSeedUrls = async _tc => {
  t.skip(utils.mode !== 'sentinel')
  const hub = await utils.createTestHub({ redis: object.assign({}, yhub.conf.redis, { url: [utils.redisUrlWithPort(1), utils.redisUrl] }) })
  t.assert(masterOf(hub) === masterOf(yhub))
  t.assert(await hub.stream.getTime('seed-urls') > 0)
  await hub.destroy()
}

/**
 * A failover under two clients on two servers: what was written before it is still there, and a
 * write after it crosses the servers through the new master.
 *
 * @param {t.TestCase} tc
 */
export const testFailover = async tc => {
  t.skip(utils.mode !== 'sentinel')
  const { createWsClient } = await utils.createTestCase(tc)
  const other = await utils.createTestHub({ server: { ...yhub.conf.server, port: otherPort } })
  const [a, b] = await promise.all([
    createWsClient({ waitForSync: true }),
    createWsClient({ waitForSync: true, wsUrl: utils.wsUrlFromPort(otherPort) })
  ])
  a.ydoc.get().setAttr('before', 1)
  await utils.waitDocsSynced(a.ydoc, b.ydoc)
  const before = masterOf(yhub)
  const master = await failover([yhub, other])
  t.info(`the master moved from ${before} to ${master}`)
  t.assert(before !== master)
  b.ydoc.get().setAttr('after', 1)
  await promise.until(30000, () => a.ydoc.get().getAttr('after') === 1)
  await utils.waitDocsSynced(a.ydoc, b.ydoc)
  t.assert(b.ydoc.get().getAttr('before') === 1)
  utils.cleanPreviousClients()
  await other.destroy()
}

/**
 * The cleanup scans the master the sentinels name: after a failover it finds the queues that no
 * flush listed on the new one, with the one cursor it keeps.
 *
 * @param {t.TestCase} _tc
 */
export const testFailoverCleanup = async _tc => {
  t.skip(utils.mode !== 'sentinel')
  const redis = yhub.stream.redis
  const prefix = 'yhub:testing:sentinel'
  const orgs = array.unfold(12, i => `sentinel-${i}`)
  await utils.deleteKeys(`${prefix}:*`)
  const hub = await utils.createTestHub({ redis: object.assign({}, yhub.conf.redis, { prefix, minMessageLifetime: 100 }) })
  // a queue per org that no flush listed
  await promise.all(orgs.map(org => utils.parkTask({ compact: 'garbage' }, org, hub)))
  // replication is asynchronous: a failover keeps what the replica has
  t.compare(await utils.sendToEveryNode(['WAIT', '1', '5000']), [1], 'the replica has the queues')
  await failover([yhub, hub])
  t.assert(await redis.zCard(hub.stream.nextTaskKey) === 0, 'no org is listed')
  // a batch scans about 1,000 keys, so a pass can take several turns
  for (let turn = 0; turn < 200 && await redis.zCard(hub.stream.nextTaskKey) < orgs.length; turn++) {
    await cleanupBatch(hub.stream, turn)
  }
  t.compare((await redis.zRange(hub.stream.nextTaskKey, 0, -1)).sort(), orgs.slice().sort(), 'every org is listed')
  t.compare(object.keys(await redis.hGetAll(hub.stream.cleanupKey)), ['node'], 'one cursor')
  await hub.destroy()
  await utils.deleteKeys(`${prefix}:*`)
}
