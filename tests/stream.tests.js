import * as t from 'lib0/testing'
import * as promise from 'lib0/promise'
import * as utils from './utils.js'
import * as stream from '../src/stream.js'
import * as clock from '../src/redis/clock.js'
import { markOrgUpdated } from '../src/redis/global.js'
import * as keys from '../src/redis/keys.js'
import { EventEmitter } from 'node:events'
import { createPubSub } from '../src/redis/pubsub.js'
import { createManagedPubSub } from '../src/redis/pubsub-managed.js'
import { clientOptions } from '../src/redis/client.js'

/**
 * Older releases stamped `unsafePersistDoc` rows `${ms}-I`, which is not a valid redis stream id.
 *
 * @param {t.TestCase} _tc
 */
export const testSanitizeRedisClock = _tc => {
  t.compare(clock.sanitizeRedisClock('1700000000000-I'), '1700000000000-0')
  t.compare(clock.sanitizeRedisClock('1700000000000-5'), '1700000000000-5')
  t.compare(clock.sanitizeRedisClock('1700000000000'), '1700000000000')
  t.compare(clock.sanitizeRedisClock('0'), '0')
}

/**
 * @param {t.TestCase} _tc
 */
export const testIsSmallerRedisClockLegacySequence = _tc => {
  t.assert(clock.isSmallerRedisClock('5-I', '5-1'))
  t.assert(!clock.isSmallerRedisClock('5-1', '5-I'))
  t.assert(!clock.isSmallerRedisClock('5-I', '5-0') && !clock.isSmallerRedisClock('5-0', '5-I'), '-I compares equal to -0')
  t.assert(clock.isSmallerRedisClock('4-9', '5-I'))
  t.assert(clock.isSmallerRedisClock('5-I', '6-0'))
  t.compare(clock.maxRedisClock('5-I', '5-2'), '5-2')
  t.compare(clock.minRedisClock('5-2', '5-I'), '5-I')
}

/**
 * A legacy `-I` clock that reaches `trimMessages` as `minId` must not crash the trim script. `1` is
 * older than the lifetime window, which forces the script to increment the id.
 *
 * @param {t.TestCase} tc
 */
export const testTrimMessagesLegacyMinId = async tc => {
  const { yhub, defaultDocRef, defaultStream } = await utils.createTestCase(tc)
  const s = yhub.stream
  await s.addMessage(defaultDocRef, utils.nopMessage)
  const taskid = await utils.findTask(defaultDocRef)
  t.assert(taskid != null, 'seed produced a pending compact task')
  await s.trimMessages(defaultDocRef, '1-I', 100000, /** @type {string} */ (taskid))
  t.assert(await s.redis.xLen(defaultStream) === 1, 'young message survived the trim')
  await utils.waitTasksProcessed(yhub)
}

/**
 * A subscriber of the kind `Stream.subscribe` takes.
 *
 * @param {string} [lastReceivedClock]
 */
const createSubscriber = (lastReceivedClock = '0') => {
  const subscriber = {
    lastReceivedClock,
    awarenessClock: /** @type {number|null} */ (null),
    /**
     * The last batch it was handed.
     *
     * @type {Array<any>|null}
     */
    received: null,
    /**
     * @type {Array<number>}
     */
    closed: [],
    /**
     * @param {any} _docRef
     * @param {Array<any>} ms
     */
    onStreamMessage: (_docRef, ms) => { subscriber.received = ms },
    onAwareness: () => {},
    /**
     * @param {number} code
     */
    close: code => { subscriber.closed.push(code) },
    /**
     * @param {number} code
     */
    closeWithError: code => { subscriber.closed.push(code) }
  }
  return subscriber
}

/**
 * The transport for a single node (proposals/document-stream.md §6.2): it hears what is published
 * on its channels, and when its connection is replaced - here because redis closed it - it
 * subscribes again and reports since when notifications may be unheard.
 *
 * @param {t.TestCase} tc
 */
export const testPubSubRestoresAfterReconnect = async tc => {
  // a cluster and sentinels use the transport of `pubsub-managed.js`
  t.skip(utils.mode !== 'standalone')
  const { yhub } = await utils.createTestCase(tc)
  const channel = `${yhub.stream.prefix}:notify:{${tc.testName}}`
  /**
   * @type {Array<string>}
   */
  const messages = []
  /**
   * @type {Array<number>}
   */
  const restored = []
  const name = `yhub-${tc.testName}`
  const pubsub = createPubSub({ ...clientOptions(yhub.conf), name }, {
    message: (ch, message) => { ch === channel && messages.push(message) },
    trouble: () => {},
    restored: since => restored.push(since)
  }, 100)
  const start = Date.now()
  await pubsub.subscribe(channel)
  await yhub.stream.redis.sPublish(channel, 'one')
  await promise.until(5000, () => messages.length === 1)
  // let a ping be answered, then close the connection from the server side
  await promise.wait(250)
  const clients = /** @type {string} */ (await yhub.stream.redis.sendCommand(['CLIENT', 'LIST']))
  const id = /** @type {RegExpMatchArray} */ (clients.split('\n').find(line => line.includes(`name=${name} `))?.match(/id=(\d+)/))[1]
  const killedAt = Date.now()
  await yhub.stream.redis.sendCommand(['CLIENT', 'KILL', 'ID', id])
  await promise.until(5000, () => restored.length === 1)
  t.assert(restored[0] >= start && restored[0] <= killedAt, 'unheard since the last answered ping, which was sent before the connection closed')
  t.assert(killedAt - restored[0] < 1000, 'and at most a few intervals before it')
  await yhub.stream.redis.sPublish(channel, 'two')
  await promise.until(5000, () => messages.length === 2)
  t.compare(messages, ['one', 'two'], 'subscribed again')
  await pubsub.unsubscribe(channel)
  await yhub.stream.redis.sPublish(channel, 'three')
  await promise.wait(100)
  t.compare(messages.length, 2)
  pubsub.destroy()
}

/**
 * A connection that stays open but stops answering - what a failed host or a cut network looks
 * like - is dropped and opened again by the ping.
 *
 * @param {t.TestCase} tc
 */
export const testPubSubReplacesAnUnresponsiveConnection = async tc => {
  t.skip(utils.mode !== 'standalone')
  const { yhub } = await utils.createTestCase(tc)
  const channel = `${yhub.stream.prefix}:notify:{${tc.testName}}`
  /**
   * @type {Array<number>}
   */
  const restored = []
  const pubsub = createPubSub(clientOptions(yhub.conf), { message: () => {}, trouble: () => {}, restored: since => restored.push(since) }, 200)
  await pubsub.subscribe(channel)
  await promise.wait(500)
  const pausedAt = Date.now()
  const pauseMs = 1000
  await yhub.stream.redis.sendCommand(['CLIENT', 'PAUSE', String(pauseMs), 'ALL'])
  // the new connection is answered once the pause is over
  await promise.until(5000, () => restored.length > 0)
  t.assert(restored[0] <= pausedAt + 200, 'the silence began with the last ping that was answered')
  t.assert(Date.now() - pausedAt >= pauseMs - 50, 'restored only after redis answered again')
  pubsub.destroy()
  // the pause ends before the next test reads redis
  await promise.wait(pauseMs)
}

/**
 * The transport for a client that owns its subscriptions - a cluster client, a sentinel client -
 * here with a client that does what the test says. One of the client's events, or a round of
 * pings that is not answered, starts one silence at the last answered round. The first answered
 * round sent after the last sign ends it.
 *
 * @param {t.TestCase} _tc
 */
export const testManagedPubSubSilence = async _tc => {
  const interval = 50
  /**
   * @type {Array<string>}
   */
  const calls = []
  const client = Object.assign(new EventEmitter(), {
    sSubscribe: async (/** @type {string} */ channel) => { calls.push('subscribe ' + channel) },
    sUnsubscribe: async (/** @type {string} */ channel) => { calls.push('unsubscribe ' + channel) }
  })
  let ready = true
  /**
   * @type {Array<string>}
   */
  const reports = []
  /**
   * @type {Array<number>}
   */
  const since = []
  const pubsub = createManagedPubSub(client, ['reconnecting', 'ready'], () => ready ? promise.resolve() : null, {
    message: () => {},
    trouble: () => reports.push('trouble'),
    restored: s => { reports.push('restored'); since.push(s) }
  }, interval)
  await pubsub.subscribe('a')
  await pubsub.unsubscribe('a')
  t.compare(calls, ['subscribe a', 'unsubscribe a'])
  await promise.wait(interval * 3)
  t.compare(reports, [], 'answered rounds report nothing')
  // two signs: one silence
  const signedAt = Date.now()
  client.emit('reconnecting')
  client.emit('ready')
  t.compare(reports, ['trouble'])
  await promise.until(2000, () => reports.length === 2)
  t.compare(reports, ['trouble', 'restored'])
  t.assert(since[0] <= signedAt && since[0] >= signedAt - interval * 2, 'the silence began with the last answered round')
  // a connection that is not ready: its rounds are not answered
  const unreadyAt = Date.now()
  ready = false
  await promise.until(2000, () => reports.length === 3)
  await promise.wait(interval * 3)
  t.compare(reports, ['trouble', 'restored', 'trouble'], 'no end while no round is answered')
  ready = true
  await promise.until(2000, () => reports.length === 4)
  t.compare(reports, ['trouble', 'restored', 'trouble', 'restored'])
  t.assert(since[1] <= unreadyAt, 'the silence began with the last answered round')
  pubsub.destroy()
  t.assert(client.listenerCount('reconnecting') === 0 && client.listenerCount('ready') === 0)
}

/**
 * A redis that stays connected but stops answering must not hold `destroy`: the commands sent
 * before the call get `closeTimeout` to be answered, then the connections are dropped.
 *
 * @param {t.TestCase} tc
 */
export const testDestroyUnresponsiveRedis = async tc => {
  const { yhub, defaultDocRef } = await utils.createTestCase(tc)
  const st = await stream.createStream(yhub.conf)
  st.pingInterval = utils.pingInterval
  st.closeTimeout = 100
  st.subscribe(defaultDocRef, createSubscriber())
  await promise.until(5000, () => st.subscriptions.docs.values().next().value?.subscribed === true)
  // the flush has a write to make
  markOrgUpdated(st, defaultDocRef.org, 1)
  const pauseMs = 1500
  await utils.sendToEveryNode(['CLIENT', 'PAUSE', String(pauseMs), 'ALL'])
  const start = Date.now()
  await st.destroy()
  t.assert(Date.now() - start < pauseMs / 2, 'not held by the paused redis')
  t.assert(!st.redis.isOpen && st.subscriptions.destroyed, 'the connections are dropped')
  // the pause ends before the next test reads redis
  await promise.wait(pauseMs)
}

/**
 * Subscribers at the same clock are handed the same messages array, which is what lets `WSUser`
 * encode a batch once for all of them.
 *
 * @param {t.TestCase} tc
 */
export const testSubscribersShareBatch = async tc => {
  const { yhub, defaultDocRef } = await utils.createTestCase(tc)
  const s1 = createSubscriber()
  const s2 = createSubscriber()
  yhub.stream.subscribe(defaultDocRef, s1)
  yhub.stream.subscribe(defaultDocRef, s2)
  await yhub.stream.addMessage(defaultDocRef, utils.nopMessage)
  await promise.until(10000, () => s1.received != null && s2.received != null)
  t.assert(s1.received === s2.received, 'both subscribers received the same array instance')
  yhub.stream.unsubscribe(defaultDocRef, s1)
  yhub.stream.unsubscribe(defaultDocRef, s2)
  await utils.waitTasksProcessed(yhub)
}

/**
 * A write on one process reaches the subscribers of another one: the write publishes the clock it
 * wrote, and the other process pulls up to it.
 *
 * @param {t.TestCase} tc
 */
export const testNotificationReachesAnotherProcess = async tc => {
  const { yhub, defaultDocRef } = await utils.createTestCase(tc)
  const other = await stream.createStream(yhub.conf)
  other.pingInterval = utils.pingInterval
  const subscriber = createSubscriber()
  other.subscribe(defaultDocRef, subscriber)
  const clock = await yhub.stream.addMessage(defaultDocRef, utils.nopMessage)
  await promise.until(5000, () => subscriber.received != null)
  t.compare(subscriber.received?.map(m => m.redisClock), [clock])
  t.assert(subscriber.lastReceivedClock === clock)
  other.unsubscribe(defaultDocRef, subscriber)
  await other.destroy()
  await utils.waitTasksProcessed(yhub)
}

/**
 * A notification promises a clock that no pull reaches - the entries were trimmed before this
 * server read them, or a failover lost them: the document's subscribers are closed with 1013, the
 * transient code, and their clients sync again.
 *
 * @param {t.TestCase} tc
 */
export const testFellBehindCloses = async tc => {
  const { yhub, defaultDocRef } = await utils.createTestCase(tc)
  const subscriber = createSubscriber()
  yhub.stream.subscribe(defaultDocRef, subscriber)
  await promise.until(5000, () => yhub.stream.subscriptions.docs.get(keys.encodeNotifyChannel(defaultDocRef, yhub.stream.prefix))?.subscribed === true)
  await yhub.stream.redis.sPublish(keys.encodeNotifyChannel(defaultDocRef, yhub.stream.prefix), JSON.stringify({ type: 'stream:v1', clock: '9999999999999-0' }))
  await promise.until(5000, () => subscriber.closed.length > 0)
  t.compare(subscriber.closed, [1013])
  yhub.stream.unsubscribe(defaultDocRef, subscriber)
}
