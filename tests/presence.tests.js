import * as t from 'lib0/testing'
import * as prng from 'lib0/prng'
import * as promise from 'lib0/promise'
import * as object from 'lib0/object'
import * as array from 'lib0/array'
import WebSocket from 'ws'
import { outdatedTimeout } from '@y/protocols/awareness'
import * as utils from './utils.js'
import * as keys from '../src/redis/keys.js'
import * as orgTasks from '../src/redis/org-tasks.js'
import { createAuthPlugin } from '../src/index.js'
import { heartbeat } from '../src/server.js'
import { runTask } from '../src/worker.js'
import { encodeConnection, writePresence, renewPresence } from '../src/redis/presence.js'

/**
 * Presence (proposals/presence-index.md). A connection is present while its last heartbeat is
 * newer than `T`, and is cleaned up once it is older than twice that. A document that emptied
 * stays in the index of its org for `R`. The tests do not wait for any of these: they move the
 * heartbeats and the stamps that redis holds into the past (`age`, `ageStamps`).
 */
const T = outdatedTimeout
const R = 60000
const org = utils.defaultOrg
const redis = utils.yhub.stream.redis
const wsPort = utils.testHubPort(16)

/**
 * @typedef {import('../src/index.js').YHub} YHub
 */

/**
 * @param {string} docid
 */
const docRefOf = docid => ({ org, docid, branch: 'main' })

/**
 * @param {YHub} hub
 * @param {string} docid
 */
const presenceKey = (hub, docid) => keys.encodePresenceKey(docRefOf(docid), hub.stream.prefix)

/**
 * @param {YHub} hub
 */
const docsKey = hub => keys.encodePresenceDocsKey(org, hub.stream.prefix)

/**
 * @param {YHub} hub
 */
const taskKey = hub => keys.encodeTaskKey(org, hub.stream.prefix)

/**
 * The stamp of a document in the index of its org.
 *
 * @param {YHub} hub
 * @param {string} docid
 */
const stampOf = (hub, docid) => redis.zScore(docsKey(hub), keys.encodeDocMember(docRefOf(docid)))

/**
 * Every key of the org under the prefix of `hub`.
 *
 * @param {YHub} hub
 */
const orgKeys = async hub => {
  /**
   * @type {Array<string>}
   */
  const found = []
  for await (const batch of redis.scanIterator({ MATCH: keys.orgKeyPattern(org, hub.stream.prefix), COUNT: 1000 })) found.push(...batch)
  return found
}

/**
 * A hub on a prefix of its own, without a server and without a worker: the tests write presence
 * as a server does, and run the presence task themselves. With a `taskDebounce` of 0 a visit
 * claims every task. Not a prefix that ends in the name of a key (`…:presence`): its keys would
 * match the patterns of the shared hub.
 *
 * It starts with a round that loads the scripts. From then on redis answers the calls of a hub
 * in the order they were sent, also the cleanup that a read sends without waiting for it.
 *
 * @param {string} prefix
 */
const createPresenceHub = async prefix => {
  await utils.deleteKeys(`${prefix}:*`)
  const hub = await utils.createTestHub({ redis: object.assign({}, utils.yhub.conf.redis, { prefix, minMessageLifetime: R }) })
  hub.stream.taskDebounce = 0
  const warmup = encodeConnection('warmup', 's0-0')
  await open(hub, 'warmup', warmup)
  await work(hub)
  await close(hub, 'warmup', warmup)
  await ageStamps(hub, R + 1000)
  await work(hub)
  // the visit that finds the queue empty deletes it
  await work(hub)
  t.assert((await orgKeys(hub)).length === 0, 'the round left nothing')
  return hub
}

/**
 * A server opens `connections` to a document, or renews them.
 *
 * @param {YHub} hub
 * @param {string} docid
 * @param {...string} connections
 */
const open = (hub, docid, ...connections) => writePresence(hub.stream, docRefOf(docid), connections, [])

/**
 * @param {YHub} hub
 * @param {string} docid
 * @param {...string} connections
 */
const close = (hub, docid, ...connections) => writePresence(hub.stream, docRefOf(docid), [], connections)

/**
 * A visit as a worker's, and a run of every task it claimed.
 *
 * @param {YHub} hub
 * @return {Promise<number>} the number of tasks that ran
 */
const work = async hub => {
  const visit = await orgTasks.visit(hub.stream, org, 100)
  for (const task of visit?.tasks ?? []) await runTask(hub, task)
  return visit?.tasks.length ?? 0
}

/**
 * Let `ms` pass for connections of a document: their server sent no heartbeat meanwhile.
 *
 * @param {YHub} hub
 * @param {string} docid
 * @param {number} ms
 * @param {Array<string>} [connections] default: all of them
 */
const age = async (hub, docid, ms, connections) => {
  const aged = (await redis.zRangeWithScores(presenceKey(hub, docid), 0, -1)).filter(({ value }) => connections == null || connections.includes(value))
  if (aged.length > 0) await redis.zAdd(presenceKey(hub, docid), aged.map(({ value, score }) => ({ value, score: score - ms })), { condition: 'XX' })
}

/**
 * Let `ms` pass for the stamps of the org.
 *
 * @param {YHub} hub
 * @param {number} ms
 */
const ageStamps = async (hub, ms) => {
  const stamps = await redis.zRangeWithScores(docsKey(hub), 0, -1)
  if (stamps.length > 0) await redis.zAdd(docsKey(hub), stamps.map(({ value, score }) => ({ value, score: score > 0 ? score - ms * 1000 : score + ms * 1000 })), { condition: 'XX' })
}

/**
 * A reader with a cursor, as the example of `yhub.getPresence` follows an org.
 *
 * @param {YHub} hub
 */
const createFollower = hub => {
  /**
   * @type {Map<string, Array<string>>} docid → userids
   */
  const present = new Map()
  /**
   * @type {string|undefined}
   */
  let since
  return {
    present,
    /**
     * Let `ms` pass for the cursor.
     *
     * @param {number} ms
     */
    age: ms => { if (since != null) since = (Number(since) - ms * 1000).toString() },
    /**
     * Start over with a read of everything.
     */
    reset: () => { since = undefined },
    poll: async () => {
      const res = await hub.getPresence(org, { since })
      if (res.full) present.clear()
      res.docs.forEach(({ docid, userids }) => { userids.length > 0 ? present.set(docid, userids.sort()) : present.delete(docid) })
      since = res.next
      return { full: res.full, docs: res.docs.map(({ docid, userids }) => ({ docid, userids: userids.sort() })).sort((a, b) => a.docid < b.docid ? -1 : 1), next: /** @type {string} */ (res.next) }
    }
  }
}

/**
 * Who is present in `docids`, by a read of those documents.
 *
 * @param {YHub} hub
 * @param {...string} docids
 */
const presentIn = async (hub, ...docids) => (await hub.getPresence(org, { docs: docids.map(docid => ({ docid, branch: 'main' })) })).docs.map(({ userids }) => userids.sort())

/**
 * Who is present in the org, by a read of everything: docid → userids.
 *
 * @param {YHub} hub
 */
const presentInOrg = async hub => {
  const res = await hub.getPresence(org)
  t.assert(res.full === true && res.next != null)
  return /** @type {{ [docid: string]: Array<string> }} */ (Object.fromEntries(res.docs.map(({ docid, userids }) => [docid, userids.sort()])))
}

/**
 * Opens, heartbeats and closes: what a read answers, what a reader with a cursor is told, and
 * what redis holds.
 *
 * @param {t.TestCase} _tc
 */
export const testPresenceOpenAndClose = async _tc => {
  const hub = await createPresenceHub('yhub:testing:who-open')
  const [alice1, alice2, bob1, bob2] = [encodeConnection('alice', 's1-1'), encodeConnection('alice', 's1-2'), encodeConnection('bob', 's2-1'), encodeConnection('bob', 's2-2')]
  const follower = createFollower(hub)
  t.compare(await follower.poll().then(res => [res.full, res.docs]), [true, []], 'an org without a connection: everything, which is nothing')

  await open(hub, 'd1', alice1)
  t.compare(await hub.getPresence(org, { docs: [{ docid: 'd1', branch: 'main' }, { docid: 'nobody', branch: 'main' }] }), { docs: [{ docid: 'd1', branch: 'main', userids: ['alice'] }, { docid: 'nobody', branch: 'main', userids: [] }] }, 'one entry per document that was asked for, in that order')
  t.compare((await utils.presenceTasks(org, hub)).map(e => e.message), [{ presence: '' }], 'the write that created the index enqueued the presence task')
  const ttl = await redis.pTTL(presenceKey(hub, 'd1'))
  t.assert(ttl > T && ttl <= 2 * T, 'the connections of a document expire')
  t.assert(await redis.pTTL(docsKey(hub)) === -1, 'the index does not')
  t.compare(await follower.poll().then(res => [res.full, res.docs]), [false, [{ docid: 'd1', userids: ['alice'] }]])

  await open(hub, 'd1', alice1)
  t.compare((await follower.poll()).docs, [], 'a heartbeat is no change')
  await open(hub, 'd1', bob1)
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['alice', 'bob'] }], 'a second user')
  await open(hub, 'd1', alice2)
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['alice', 'bob'] }], 'a second tab is a change: the same answer again')
  await close(hub, 'd1', alice1)
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['alice', 'bob'] }], 'one of two tabs closed')
  t.assert(await redis.pTTL(presenceKey(hub, 'd1')) > T, 'a close leaves the ttl')
  await close(hub, 'd1', alice2)
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['bob'] }], 'a close is announced at once')

  await open(hub, 'd2', bob2)
  t.assert((await utils.presenceTasks(org, hub)).length === 1, 'a second document adds no task')
  t.compare((await follower.poll()).docs, [{ docid: 'd2', userids: ['bob'] }])

  await close(hub, 'd1', bob1)
  t.assert(/** @type {number} */ (await stampOf(hub, 'd1')) < 0, 'the last close turns the stamp negative')
  t.assert(await redis.exists(presenceKey(hub, 'd1')) === 0)
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: [] }], 'a document that emptied comes with nobody')
  t.compare(await presentInOrg(hub), { d2: ['bob'] }, 'a read of everything leaves it out')
  await open(hub, 'd1', bob1)
  t.assert(/** @type {number} */ (await stampOf(hub, 'd1')) > 0, 'an open turns it positive again')
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['bob'] }])
  t.compare(follower.present, new Map([['d1', ['bob']], ['d2', ['bob']]]))

  // more documents than one transaction holds
  const many = array.unfold(1100, i => ({ docid: i === 1099 ? 'd2' : (i === 0 ? 'd1' : `none${i}`), branch: 'main' }))
  const answer = await hub.getPresence(org, { docs: many })
  t.compare(answer.docs.map(doc => doc.docid), many.map(doc => doc.docid))
  t.compare(answer.docs.filter(doc => doc.userids.length > 0), [{ docid: 'd1', branch: 'main', userids: ['bob'] }, { docid: 'd2', branch: 'main', userids: ['bob'] }])
  t.assert(answer.next === undefined && answer.full === undefined)

  // a userid may hold what a key does not
  const odd = 'user:with {odd}/chars*'
  await open(hub, 'd3', encodeConnection(odd, 's1-9'))
  t.compare(await presentIn(hub, 'd3'), [[odd]])
  await hub.destroy()
  await utils.deleteKeys(`${hub.stream.prefix}:*`)
}

/**
 * A worker that finds nothing stale announces nothing, and the task has one successor at a time.
 * A document that emptied leaves the index with the first run after `minMessageLifetime`.
 *
 * @param {t.TestCase} _tc
 */
export const testPresenceWorkerFindsNothingStale = async _tc => {
  const hub = await createPresenceHub('yhub:testing:who-idle')
  const [alice, bob] = [encodeConnection('alice', 's1-1'), encodeConnection('bob', 's1-2')]
  await open(hub, 'd1', alice)
  await open(hub, 'd2', bob)
  await close(hub, 'd2', bob)
  const follower = createFollower(hub)
  t.compare(await follower.poll().then(res => [res.full, res.docs]), [true, [{ docid: 'd1', userids: ['alice'] }]])
  const stamps = await redis.zRangeWithScores(docsKey(hub), 0, -1)
  /**
   * @type {Set<string>}
   */
  const taskIds = new Set()
  for (let i = 0; i < 4; i++) {
    t.assert(await work(hub) === 1, 'the task is run')
    const tasks = await utils.presenceTasks(org, hub)
    t.assert(tasks.length === 1, 'and has one successor')
    taskIds.add(tasks[0].id)
    t.compare(await follower.poll().then(res => [res.full, res.docs]), [false, []], 'a run that finds nothing stale announces nothing')
  }
  t.assert(taskIds.size === 4)
  t.compare(await redis.zRangeWithScores(docsKey(hub), 0, -1), stamps, 'and stamps nothing')
  t.assert(/** @type {number} */ (await stampOf(hub, 'd2')) < 0, 'a document that emptied stays for a while')
  await ageStamps(hub, R + 1000)
  await work(hub)
  t.assert(await stampOf(hub, 'd2') === null, 'and leaves the index with the first run after minMessageLifetime')
  t.assert(/** @type {number} */ (await stampOf(hub, 'd1')) > 0 && (await utils.presenceTasks(org, hub)).length === 1)
  await hub.destroy()
  await utils.deleteKeys(`${hub.stream.prefix}:*`)
}

/**
 * A server dies. A read of its documents leaves its users out after `outdatedTimeout`. A reader
 * with a cursor is told by the worker's first run after twice that - also of the document that
 * only the dead server held. A server that was only stalled gets its documents announced again
 * with its next heartbeat.
 *
 * @param {t.TestCase} _tc
 */
export const testPresenceOfAServerThatDied = async _tc => {
  const hub = await createPresenceHub('yhub:testing:who-died')
  // s1 dies. It shares d1 with s2 and holds d2 alone
  const [alice1, alice2, bob, carol] = [encodeConnection('alice', 's1-1'), encodeConnection('alice', 's1-2'), encodeConnection('bob', 's2-1'), encodeConnection('carol', 's2-2')]
  await open(hub, 'd1', alice1)
  await open(hub, 'd1', bob)
  await open(hub, 'd2', alice2)
  const [follower, follower2] = [createFollower(hub), createFollower(hub)]
  await follower.poll()
  await follower2.poll()

  await age(hub, 'd1', T + 1000, [alice1])
  await age(hub, 'd2', T + 1000)
  t.compare(await presentIn(hub, 'd1', 'd2'), [['bob'], []], 'a read of the documents leaves the users of the dead server out')
  t.compare(await presentInOrg(hub), { d1: ['bob'] }, 'and so does a read of everything')
  t.assert(await work(hub) === 1)
  t.compare((await follower.poll()).docs, [], 'a run before twice outdatedTimeout finds nothing, and the reader with a cursor is not told')
  await open(hub, 'd1', bob)
  t.assert(await redis.zCard(presenceKey(hub, 'd1')) === 2, 'the heartbeat of another server trims nothing')
  t.compare((await follower.poll()).docs, [])

  // twice outdatedTimeout after the last heartbeat. The zset that only the dead server held expired
  await age(hub, 'd1', T, [alice1])
  await redis.del(presenceKey(hub, 'd2'))
  t.assert(await work(hub) === 1)
  t.assert(await redis.zCard(presenceKey(hub, 'd1')) === 1, 'the run removed the connection that the dead server left')
  t.assert(/** @type {number} */ (await stampOf(hub, 'd1')) > 0 && /** @type {number} */ (await stampOf(hub, 'd2')) < 0, 'and set the index right')
  const told = [{ docid: 'd1', userids: ['bob'] }, { docid: 'd2', userids: [] }]
  t.compare((await follower.poll()).docs, told, 'the reader with a cursor is told of both documents')
  t.compare((await follower2.poll()).docs, told, 'and so is every other one')
  t.assert(await work(hub) === 1)
  t.compare((await follower.poll()).docs, [], 'once')

  // the server was only stalled: it still holds its connections
  await renewPresence(hub.stream, [{ docRef: docRefOf('d1'), connection: alice1 }, { docRef: docRefOf('d2'), connection: alice2 }])
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['alice', 'bob'] }, { docid: 'd2', userids: ['alice'] }], 'its heartbeat announces both again')

  // a stall of less than twice outdatedTimeout: nothing was removed. A reader that read the
  // document meanwhile left the user out, so the heartbeat that brings the user back is a change
  await age(hub, 'd1', T + 1000, [alice1])
  await open(hub, 'd1', carol)
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['bob', 'carol'] }])
  await open(hub, 'd1', alice1)
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['alice', 'bob', 'carol'] }], 'a heartbeat that brings a connection back is announced')
  await open(hub, 'd1', alice1)
  t.compare((await follower.poll()).docs, [], 'the next one is not')
  await hub.destroy()
  await utils.deleteKeys(`${hub.stream.prefix}:*`)
}

/**
 * A read cleans up what it finds expired, with the worker's script and after it answered. That
 * tells the readers with a cursor before any worker ran. A read that finds nothing expired
 * writes nothing.
 *
 * @param {t.TestCase} _tc
 */
export const testPresenceReadCleansUp = async _tc => {
  const hub = await createPresenceHub('yhub:testing:who-read')
  const [alice1, alice2, alice3, bob1, bob3] = [encodeConnection('alice', 's1-1'), encodeConnection('alice', 's1-2'), encodeConnection('alice', 's1-3'), encodeConnection('bob', 's2-1'), encodeConnection('bob', 's2-3')]
  await open(hub, 'd1', alice1, bob1)
  await open(hub, 'd2', alice2)
  await open(hub, 'd3', alice3, bob3)
  const follower = createFollower(hub)
  await follower.poll()
  // s1 died long ago, and no worker runs
  await age(hub, 'd1', 2 * T + 1000, [alice1])
  await age(hub, 'd3', 2 * T + 1000, [alice3])
  await redis.del(presenceKey(hub, 'd2'))
  const stamps = () => redis.zRangeWithScores(docsKey(hub), 0, -1)
  const before = await stamps()
  t.compare((await follower.poll()).docs, [], 'a reader with a cursor reads no document, so it cleans up nothing')
  t.compare(await stamps(), before)

  // a read of documents does not read the index: it finds the connection that is too old
  t.compare(await presentIn(hub, 'd3', 'd2'), [['bob'], []])
  t.compare((await follower.poll()).docs, [{ docid: 'd3', userids: ['bob'] }], 'the cleanup of a read of documents is announced')
  t.assert(await redis.zCard(presenceKey(hub, 'd3')) === 1)
  t.assert(/** @type {number} */ (await stampOf(hub, 'd2')) > 0, 'a document that expired is only found by a read that knows it was listed')

  // a read of everything also finds the document that is listed as open and gone
  t.compare(await presentInOrg(hub), { d1: ['bob'], d3: ['bob'] })
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['bob'] }, { docid: 'd2', userids: [] }], 'the cleanup of a read of everything is announced')
  t.assert(await redis.zCard(presenceKey(hub, 'd1')) === 1 && /** @type {number} */ (await stampOf(hub, 'd2')) < 0)
  t.assert((await utils.presenceTasks(org, hub)).length === 1 && (await utils.pendingTasks(org, hub)).length === 0, 'no worker took part')

  const after = await stamps()
  await presentInOrg(hub)
  await presentIn(hub, 'd1', 'd2', 'd3')
  t.compare((await follower.poll()).docs, [])
  t.compare(await stamps(), after, 'a read that finds nothing expired writes nothing')
  await hub.destroy()
  await utils.deleteKeys(`${hub.stream.prefix}:*`)
}

/**
 * A worker that claims the task and does not run it - as one of a release that does not know
 * the type - holds it for `taskDebounce`. Then another worker runs it.
 *
 * @param {t.TestCase} _tc
 */
export const testPresenceTaskThatAWorkerLeft = async _tc => {
  const hub = await createPresenceHub('yhub:testing:who-left')
  const taskDebounce = 400
  await open(hub, 'd1', encodeConnection('alice', 's1-1'))
  const [task] = await utils.presenceTasks(org, hub)
  const claimed = await orgTasks.visit(hub.stream, org, 100)
  t.compare(claimed?.tasks, [{ type: 'presence', org, redisClock: task.id }], 'a visit hands out the presence task of the org')
  hub.stream.taskDebounce = taskDebounce
  t.compare((await orgTasks.visit(hub.stream, org, 100))?.tasks, [], 'nobody claims it for taskDebounce')
  t.compare((await utils.presenceTasks(org, hub)).map(e => e.id), [task.id])
  await promise.wait(taskDebounce + 50)
  t.assert(await work(hub) === 1, 'then a worker runs it')
  t.assert((await utils.presenceTasks(org, hub)).every(e => e.id !== task.id))
  await hub.destroy()
  await utils.deleteKeys(`${hub.stream.prefix}:*`)
}

/**
 * Redis loses the index, with and without the queue. And the cursors that the changes cannot
 * answer.
 *
 * @param {t.TestCase} _tc
 */
export const testPresenceIndexLostAndCursors = async _tc => {
  const hub = await createPresenceHub('yhub:testing:who-lost')
  const [alice, bob] = [encodeConnection('alice', 's1-1'), encodeConnection('bob', 's1-2')]
  const beat = () => renewPresence(hub.stream, [{ docRef: docRefOf('d1'), connection: alice }, { docRef: docRefOf('d2'), connection: bob }])
  await beat()
  const follower = createFollower(hub)
  const everything = [{ docid: 'd1', userids: ['alice'] }, { docid: 'd2', userids: ['bob'] }]
  t.compare(await follower.poll().then(res => [res.full, res.docs]), [true, everything])

  // a failover to a node that has neither the index nor the queue
  await redis.del([docsKey(hub), taskKey(hub)])
  t.compare(await follower.poll().then(res => [res.full, res.docs]), [true, []], 'without an index a reader with a cursor gets everything, which is nothing')
  await beat()
  t.assert(/** @type {number} */ (await stampOf(hub, 'd1')) > 0 && /** @type {number} */ (await stampOf(hub, 'd2')) > 0, 'the heartbeats list their documents again')
  t.assert((await utils.presenceTasks(org, hub)).length === 1, 'with the task')
  const { full, docs, next } = await follower.poll()
  t.compare([full, docs], [false, everything], 'and the reader gets them as changes')

  // cursors that the changes cannot answer
  const stale = (Number(next) - (R + 1000) * 1000).toString()
  const ahead = (Number(next) + 3600 * 1000 * 1000).toString()
  for (const since of [stale, ahead, 'abc', '', '0', '-5', '1.5']) {
    const res = await hub.getPresence(org, { since })
    t.assert(res.full === true && res.docs.length === 2, `the cursor "${since}" is answered with everything`)
  }
  t.compare(await hub.getPresence(org, { since: next }).then(res => [res.full, res.docs]), [false, []], 'the cursor of the last read is answered with the changes: none')

  // the index is deleted by hand, and the task stays: the next heartbeat enqueues a second one
  await redis.del(docsKey(hub))
  await beat()
  t.assert((await utils.presenceTasks(org, hub)).length === 2)
  t.assert(await work(hub) === 2 && (await utils.presenceTasks(org, hub)).length === 2, 'both recur while the index exists')
  await close(hub, 'd1', alice)
  await close(hub, 'd2', bob)
  await ageStamps(hub, R + 1000)
  t.assert(await work(hub) === 2)
  t.compare(await orgKeys(hub), [taskKey(hub)], 'and both end with the index')
  t.assert((await utils.presenceTasks(org, hub)).length === 0)
  await hub.destroy()
  await utils.deleteKeys(`${hub.stream.prefix}:*`)
}

/**
 * Once everybody left, nothing of presence stays in redis - whether a connection was closed or
 * its server died, and whether or not anybody reads.
 *
 * @param {t.TestCase} _tc
 */
export const testPresenceLeavesNothingBehind = async _tc => {
  const hub = await createPresenceHub('yhub:testing:who-gone')
  const docids = array.unfold(50, i => `d${i}`)
  // s1 holds 50 documents and dies. s2 shares one of them and holds one more
  await promise.all(docids.map((docid, i) => open(hub, docid, encodeConnection('alice', `s1-${i}`))))
  const [bob0, bob1] = [encodeConnection('bob', 's2-0'), encodeConnection('bob', 's2-1')]
  await open(hub, 'd0', bob0)
  await open(hub, 'live', bob1)
  t.assert(await redis.zCard(docsKey(hub)) === 51)
  await age(hub, 'd0', 2 * T + 1000, [encodeConnection('alice', 's1-0')])
  await redis.del(docids.slice(1).map(docid => presenceKey(hub, docid)))
  t.assert(await work(hub) === 1)
  t.assert(await redis.zCount(docsKey(hub), '-inf', '(0') === 49 && await redis.zCount(docsKey(hub), '(0', '+inf') === 2, 'a run closes the documents of the dead server, and nobody has to read them')
  await ageStamps(hub, R + 1000)
  t.assert(await work(hub) === 1)
  t.compare((await redis.zRange(docsKey(hub), 0, -1)).sort(), [keys.encodeDocMember(docRefOf('d0')), keys.encodeDocMember(docRefOf('live'))], 'and the next run after minMessageLifetime forgets them')
  t.assert((await utils.presenceTasks(org, hub)).length === 1)

  // the last connections close
  const follower = createFollower(hub)
  await follower.poll()
  await close(hub, 'd0', bob0)
  await close(hub, 'live', bob1)
  t.compare((await orgKeys(hub)).sort(), [docsKey(hub), taskKey(hub)].sort(), 'no document holds a connection')
  t.assert(await work(hub) === 1 && await redis.zCard(docsKey(hub)) === 2, 'the documents that emptied stay for minMessageLifetime')
  t.compare((await follower.poll()).docs, [{ docid: 'd0', userids: [] }, { docid: 'live', userids: [] }])
  await ageStamps(hub, R + 1000)
  follower.age(R + 1000)
  t.assert(await work(hub) === 1)
  t.assert(await redis.exists(docsKey(hub)) === 0, 'then the index is gone')
  t.assert(await redis.xLen(taskKey(hub)) === 0, 'the task was completed without a successor')
  t.assert(await orgTasks.visit(hub.stream, org, 100) === null, 'and the next visit deletes the queue')
  t.compare(await orgKeys(hub), [], 'redis holds nothing of the org')
  t.compare(await follower.poll().then(res => [res.full, res.docs]), [true, []])
  await hub.destroy()
  await utils.deleteKeys(`${hub.stream.prefix}:*`)
}

/**
 * A random walk: servers open, renew and close connections, die and come back, time passes,
 * redis loses the index or a document, a worker runs. After every step
 * - a read of documents answers exactly who is present,
 * - a read of everything too,
 * - a reader with a cursor holds everybody who is present, and after a run of the worker nobody
 *   whose connection is gone,
 * - the org has a presence task if and only if it has an index,
 * - and every document's connections expire.
 *
 * Every walk ends with everybody gone. Then redis holds nothing of the org.
 *
 * @param {t.TestCase} tc
 */
export const testPresenceRandomWalk = async tc => {
  const gen = tc.prng
  const hub = await createPresenceHub('yhub:testing:who-walk')
  const docids = ['d0', 'd1', 'd2', 'd3']
  const users = ['u0', 'u1', 'u2']
  for (let walk = 0; walk < 30; walk++) {
    /**
     * What every server holds. `age`: the time since the last heartbeat of a connection whose
     * server is not live. `stored`: false once redis lost it.
     *
     * @type {Map<string, { server: string, docid: string, user: string, age: number, stored: boolean }>}
     */
    const conns = new Map()
    /**
     * The servers that send heartbeats.
     *
     * @type {Set<string>}
     */
    const live = new Set(['s0', 's1'])
    /**
     * The documents that the index lost while no live server held them. A read of everything
     * does not find them, until a server writes to them or their connections expired.
     *
     * @type {Set<string>}
     */
    const unlisted = new Set()
    const follower = createFollower(hub)
    let nextId = 0
    /**
     * @param {(conn: { server: string, docid: string, user: string, age: number, stored: boolean }) => boolean} f
     */
    const connsWhere = f => array.from(conns.entries()).filter(([, conn]) => f(conn))
    /**
     * The users whose connection to `docid` had a heartbeat within `maxAge`.
     *
     * @param {string} docid
     * @param {number} maxAge
     */
    const usersOf = (docid, maxAge) => array.unique(connsWhere(conn => conn.docid === docid && conn.stored && (live.has(conn.server) || conn.age < maxAge)).map(([, conn]) => conn.user)).sort()
    /**
     * @param {Array<string>} servers
     */
    const beat = async servers => {
      const renewed = connsWhere(conn => servers.includes(conn.server))
      await renewPresence(hub.stream, renewed.map(([connection, conn]) => ({ docRef: docRefOf(conn.docid), connection })))
      renewed.forEach(([, conn]) => { conn.age = 0; conn.stored = true; unlisted.delete(conn.docid) })
    }
    /**
     * Let `ms` pass: for the connections of the servers that are not live, for the stamps, for
     * the cursor - and for the ttl of the documents that only such servers hold.
     *
     * @param {number} ms
     */
    const elapse = async ms => {
      for (const docid of docids) {
        const dead = connsWhere(conn => conn.docid === docid && !live.has(conn.server))
        dead.forEach(([, conn]) => { conn.age += ms })
        await age(hub, docid, ms, dead.map(([connection]) => connection))
        const [newest] = await redis.zRangeWithScores(presenceKey(hub, docid), -1, -1)
        if (newest != null && newest.score <= await hub.stream.getTime(org) - 2 * T) await redis.del(presenceKey(hub, docid))
      }
      await ageStamps(hub, ms)
      follower.age(ms)
    }
    /**
     * @type {Array<() => Promise<any>>}
     */
    const steps = [
      async () => { // a websocket opens
        const [server, docid, user] = [prng.oneOf(gen, array.from(live)), prng.oneOf(gen, docids), prng.oneOf(gen, users)]
        if (server == null) return
        const connection = encodeConnection(user, `${server}-${nextId++}`)
        await open(hub, docid, connection)
        conns.set(connection, { server, docid, user, age: 0, stored: true })
        unlisted.delete(docid)
      },
      async () => { // a websocket closes
        const closing = connsWhere(conn => live.has(conn.server))
        if (closing.length === 0) return
        const [connection, conn] = prng.oneOf(gen, closing)
        await close(hub, conn.docid, connection)
        conns.delete(connection)
        unlisted.delete(conn.docid)
      },
      () => beat(array.from(live)), // a round of heartbeats
      async () => { // a server dies, right after a heartbeat
        if (live.size === 0) return
        const server = prng.oneOf(gen, array.from(live))
        await beat([server])
        live.delete(server)
      },
      async () => { // a server that seemed dead was only stalled, or a new one starts
        const server = prng.oneOf(gen, ['s0', 's1', 's2'].filter(server => !live.has(server)))
        if (server == null) return
        live.add(server)
        await beat([server])
      },
      () => elapse(prng.oneOf(gen, [11000, 22000, 44000])),
      async () => { // a worker runs. Then a reader with a cursor holds nobody whose connection is gone
        await work(hub)
        await follower.poll()
        docids.forEach(docid => {
          const loose = usersOf(docid, 2 * T)
          t.assert((follower.present.get(docid) ?? []).every(user => loose.includes(user)), `after a run a reader with a cursor holds nobody who is gone (${docid})`)
        })
      },
      async () => { // a failover loses the index and the queue. The next heartbeats list what is held
        await redis.del([docsKey(hub), taskKey(hub)])
        docids.forEach(docid => { connsWhere(conn => conn.docid === docid && conn.stored).length > 0 && unlisted.add(docid) })
        await beat(array.from(live))
        // nobody announces the documents that only a dead server held as emptied
        follower.reset()
      },
      async () => { // redis evicts the connections of a document. The next heartbeats write them again
        const docid = prng.oneOf(gen, docids)
        await redis.del(presenceKey(hub, docid))
        connsWhere(conn => conn.docid === docid).forEach(([, conn]) => { conn.stored = false })
        unlisted.delete(docid)
        await beat(array.from(live))
      }
    ]
    const check = async () => {
      t.compare(await presentIn(hub, ...docids), docids.map(docid => usersOf(docid, T)), 'a read of documents answers who is present')
      const everything = await presentInOrg(hub)
      docids.forEach(docid => {
        const strict = usersOf(docid, T)
        const read = everything[docid] ?? []
        unlisted.has(docid) ? t.assert(read.every(user => strict.includes(user))) : t.compare(read, strict, `a read of everything answers who is present (${docid})`)
      })
      if (prng.bool(gen)) {
        await follower.poll()
        docids.forEach(docid => {
          const held = follower.present.get(docid) ?? []
          unlisted.has(docid) || t.assert(usersOf(docid, T).every(user => held.includes(user)), `a reader with a cursor holds everybody who is present (${docid})`)
        })
      }
      t.assert((await utils.presenceTasks(org, hub)).length === await redis.exists(docsKey(hub)), 'a presence task if and only if the org has an index')
      for (const docid of docids) t.assert(await redis.pTTL(presenceKey(hub, docid)) !== -1, 'the connections of a document expire')
    }
    for (let i = 0; i < 40; i++) {
      await prng.oneOf(gen, steps)()
      await check()
    }
    // everybody leaves: a connection is closed, or its server dies
    for (const [connection, conn] of connsWhere(conn => live.has(conn.server))) {
      if (prng.bool(gen)) {
        await close(hub, conn.docid, connection)
        conns.delete(connection)
      }
    }
    live.clear()
    await elapse(2 * T + 1000)
    await check()
    await work(hub)
    await elapse(R + 1000)
    await work(hub)
    t.assert(await redis.exists(docsKey(hub)) === 0, 'the index is gone')
    t.assert(await orgTasks.visit(hub.stream, org, 100) === null, 'and so is the queue')
    t.compare(await orgKeys(hub), [], 'redis holds nothing of the org')
    t.compare(await follower.poll().then(res => [res.full, res.docs]), [true, []])
  }
  await hub.destroy()
  await utils.deleteKeys(`${hub.stream.prefix}:*`)
}

/**
 * A websocket, and the `Origin`-less client that the suite is.
 *
 * @param {string} docid
 * @param {{ [param: string]: string }} [params]
 * @return {Promise<WebSocket>}
 */
const connect = (docid, params = {}) => promise.create((resolve, reject) => {
  const ws = new WebSocket(`ws://localhost:${wsPort}/api/ws/v1/${org}/${docid}?${new URLSearchParams(params)}`)
  ws.once('open', () => resolve(ws))
  ws.once('error', reject)
})

/**
 * Presence follows the websocket: a server lists a connection from `open` to `close`, renews
 * it, and its worker leaves nothing behind once everybody is gone. A server that shuts down
 * removes its connections.
 *
 * @param {t.TestCase} _tc
 */
export const testPresenceFollowsTheWebsocket = async _tc => {
  const prefix = 'yhub:testing:who-ws'
  await utils.deleteKeys(`${prefix}:*`)
  /**
   * @type {import('../src/permissions.js').DocumentPermissionsV1}
   */
  const anonymousGrant = { type: 'permissions:document:v1', ydoc: '-r--', awareness: '-r--', endpoint: { ws: '-r--' } }
  /**
   * @type {import('../src/permissions.js').DocumentPermissionsV1}
   */
  const userGrant = { type: 'permissions:document:v1', ydoc: 'crud', awareness: 'crud', endpoint: { '*': 'crud' } }
  const hub = await utils.createTestHub({
    redis: object.assign({}, utils.yhub.conf.redis, { prefix }),
    auth: createAuthPlugin({
      authenticate: async (_yhub, req) => {
        const userid = req.getQuery('user')
        return userid ? { userid } : null
      },
      getDocumentPermissions: async (_yhub, docRefs, authInfo) => docRefs.map(resource => ({ resource, permissions: authInfo == null ? anonymousGrant : userGrant }))
    }),
    server: { port: wsPort },
    worker: { taskConcurrency: 5, taskDebounce: 300 }
  })
  const present = () => presentIn(hub, 'd1').then(([userids]) => userids)
  /**
   * @param {() => Promise<boolean>} check
   */
  const until = check => promise.untilAsync(check, 10000, 20)
  const follower = createFollower(hub)
  t.compare(await follower.poll().then(res => [res.full, res.docs]), [true, []])

  const alice = await connect('d1', { user: 'alice' })
  await until(async () => (await present()).join() === 'alice')
  t.assert((await utils.presenceTasks(org, hub)).length === 1)
  await until(async () => await redis.zScore(hub.stream.nextTaskKey, org) !== null)
  t.info('the flush listed the org for the workers')

  const bob = await connect('d1', { user: 'bob' })
  const alice2 = await connect('d1', { user: 'alice' })
  // a connection that stays out, and one without a userid
  const carol = await connect('d1', { user: 'carol', presence: 'false' })
  const anonymous = await connect('d1')
  await until(async () => await redis.zCard(presenceKey(hub, 'd1')) === 3)
  // every websocket is open, and the server wrote what it writes for them
  await promise.wait(200)
  t.compare(await present(), ['alice', 'bob'], 'neither a connection with presence=false nor an anonymous one is listed')
  t.assert(await redis.zCard(presenceKey(hub, 'd1')) === 3, 'a connection of its own for every tab')
  t.compare((await follower.poll()).docs, [{ docid: 'd1', userids: ['alice', 'bob'] }])

  // the heartbeat of the server renews its connections
  await age(hub, 'd1', T + 1000)
  t.compare(await present(), [])
  const server = /** @type {import('../src/server.js').YHubServer} */ (/** @type {unknown} */ (hub.server))
  // not while redis is not ready: node-redis would queue the round, and every round after it
  Object.defineProperty(hub.stream.redis, 'isReady', { value: false, configurable: true })
  try {
    t.assert(heartbeat(server) === null, 'a heartbeat that redis is not ready for is not sent')
  } finally {
    delete /** @type {any} */ (hub.stream.redis).isReady
  }
  t.compare(await present(), [], 'and renews nothing')
  await heartbeat(server)
  t.compare(await present(), ['alice', 'bob'])
  const [oldest] = await redis.zRangeWithScores(presenceKey(hub, 'd1'), 0, 0)
  t.assert(oldest.score > await hub.stream.getTime(org) - 5000)

  // a connection that a server left behind when it died, in a document of its own
  await open(hub, 'd2', encodeConnection('dave', 'dead-1'))
  await age(hub, 'd2', 2 * T + 1000)
  await until(async () => /** @type {number} */ (await stampOf(hub, 'd2')) < 0)
  t.info('the worker closed the document of the dead server')

  alice.close()
  await until(async () => (await present()).join() === 'alice,bob' && await redis.zCard(presenceKey(hub, 'd1')) === 2)
  alice2.close()
  await until(async () => (await present()).join() === 'bob')
  carol.close()
  anonymous.close()
  bob.close()
  await until(async () => await redis.exists(presenceKey(hub, 'd1')) === 0)
  await until(async () => { await follower.poll(); return follower.present.size === 0 })

  // minMessageLifetime and a few visits later
  await until(async () => (await orgKeys(hub)).length === 0 && await redis.zScore(hub.stream.nextTaskKey, org) === null)
  t.info('once everybody left, the worker emptied the index, deleted the queue and unlisted the org')
  t.compare(await hub.getPresence(org).then(res => [res.full, res.docs]), [true, []])

  // a server that shuts down closes its sockets, which removes their connections
  const erin = await connect('d3', { user: 'erin' })
  const closed = promise.create(resolve => erin.once('close', resolve))
  await until(async () => await redis.zCard(presenceKey(hub, 'd3')) === 1)
  await hub.destroy()
  await closed
  t.assert(await redis.exists(presenceKey(hub, 'd3')) === 0, 'the shutdown removed the connection')
  t.assert(/** @type {number} */ (await stampOf(hub, 'd3')) < 0, 'and closed the document')
  await utils.deleteKeys(`${prefix}:*`)
}
