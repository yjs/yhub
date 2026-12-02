import * as t from 'lib0/testing'
import * as promise from 'lib0/promise'
import { DocSubscriptions } from '../src/redis/subscriptions.js'
import { isSmallerRedisClock } from '../src/redis/clock.js'

/**
 * `DocSubscriptions` issues no redis call: it is handed a pub/sub transport and a pull. These
 * tests hand it fakes - a stream held in memory, a transport that loses what it is told to lose,
 * a pull that can be held back - so the rules for a server that fell behind
 * (proposals/document-stream.md §6.1) run without a redis that has to fail on cue.
 */

const docRef = { org: 'o', docid: 'd', branch: 'main' }

/**
 * @param {object} [opts]
 * @param {number} [opts.minMessageLifetime]
 */
const createFake = ({ minMessageLifetime = 60000 } = {}) => {
  /**
   * @type {import('../src/redis/pubsub.js').PubSubHandlers}
   */
  let handlers = /** @type {any} */ (null)
  const state = {
    /**
     * The calls the transport received, in order.
     *
     * @type {Array<string>}
     */
    calls: [],
    /**
     * The stream of the document.
     *
     * @type {Array<import('../src/redis/subscriptions.js').StreamMessage>}
     */
    entries: [],
    /**
     * The awareness of the document.
     *
     * @type {Array<import('../src/redis/awareness.js').AwarenessEntry>}
     */
    awareness: [],
    /**
     * The clocks each pull started from.
     *
     * @type {Array<{ stream: string|null, awareness: number|null }>}
     */
    pulls: [],
    /**
     * A pull waits for this.
     *
     * @type {Promise<any>}
     */
    gate: promise.resolve()
  }
  const ds = new DocSubscriptions({
    createPubSub: h => {
      handlers = h
      return {
        subscribe: async channel => { state.calls.push('subscribe ' + channel) },
        unsubscribe: async channel => { state.calls.push('unsubscribe ' + channel) },
        destroy: () => {}
      }
    },
    pull: async (_docRef, streamClock, awarenessClock) => {
      state.pulls.push({ stream: streamClock, awareness: awarenessClock })
      await state.gate
      const messages = streamClock === null ? [] : state.entries.filter(m => isSmallerRedisClock(streamClock, m.redisClock))
      const entries = awarenessClock === null ? [] : state.awareness.filter(e => e.stamp > awarenessClock)
      return {
        stream: streamClock === null ? null : { messages, lastClock: messages.length > 0 ? messages[messages.length - 1].redisClock : streamClock },
        awareness: awarenessClock === null ? null : { entries, head: state.awareness.reduce((head, e) => Math.max(head, e.stamp), 0) }
      }
    },
    channelOf: () => 'channel',
    minMessageLifetime
  })
  /**
   * @param {string} clock
   */
  const notify = clock => handlers.message('channel', JSON.stringify({ type: 'stream:v1', clock }))
  return {
    state,
    ds,
    notify,
    /**
     * Append an entry - an auth check - to the stream and, unless it is lost, announce it.
     *
     * @param {string} redisClock
     * @param {boolean} [announce]
     */
    write (redisClock, announce = true) {
      state.entries.push({ type: 'auth:check:v1', users: [], forceDisconnect: false, redisClock })
      announce && notify(redisClock)
    },
    /**
     * Append an update - content - to the stream and announce it.
     *
     * @param {string} redisClock
     */
    writeContent (redisClock) {
      state.entries.push({ type: 'ydoc:update:v1', update: new Uint8Array(), contentmap: new Uint8Array(), redisClock })
      notify(redisClock)
    },
    /**
     * @param {number} since
     */
    restored: since => handlers.restored(since),
    trouble: () => handlers.trouble()
  }
}

/**
 * @param {string} lastReceivedClock
 * @param {number|null} [awarenessClock]
 */
const createSubscriber = (lastReceivedClock, awarenessClock = null) => {
  const subscriber = {
    lastReceivedClock,
    awarenessClock,
    /**
     * The batches it was handed.
     *
     * @type {Array<Array<any>>}
     */
    batches: [],
    /**
     * @type {Array<Array<any>>}
     */
    awarenessBatches: [],
    /**
     * @type {Array<number>}
     */
    closed: [],
    /**
     * @param {any} _docRef
     * @param {Array<any>} ms
     */
    onStreamMessage: (_docRef, ms) => { subscriber.batches.push(ms) },
    /**
     * @param {any} _docRef
     * @param {Array<any>} entries
     */
    onAwareness: (_docRef, entries) => { subscriber.awarenessBatches.push(entries) },
    /**
     * @param {number} code
     */
    close: code => {
      subscriber.closed.push(code)
      subscriber.unsubscribe()
    },
    /**
     * @param {number} code
     */
    closeWithError: code => subscriber.close(code),
    unsubscribe: () => {},
    /**
     * The clocks it received, in order.
     */
    received: () => subscriber.batches.flat().map(m => m.redisClock)
  }
  return subscriber
}

/**
 * @param {ReturnType<typeof createFake>} fake
 * @param {ReturnType<typeof createSubscriber>} subscriber
 */
const join = (fake, subscriber) => {
  subscriber.unsubscribe = () => fake.ds.unsubscribe(docRef, subscriber)
  fake.ds.subscribe(docRef, subscriber)
}

/**
 * Let every pending promise callback run.
 */
const settle = () => promise.wait(5)

/**
 * A notification pulls the stream from the known clock, and subscribers at the same cursor are
 * handed the same array.
 *
 * @param {t.TestCase} _tc
 */
export const testNotificationPullsAndFansOut = async _tc => {
  const fake = createFake()
  const a = createSubscriber('0')
  const b = createSubscriber('0')
  join(fake, a)
  join(fake, b)
  await settle()
  t.compare(fake.state.calls, ['subscribe channel'], 'one subscription for the document')
  fake.write('1-0')
  await settle()
  t.compare(a.received(), ['1-0'])
  t.assert(a.batches[0] === b.batches[0], 'the same array instance')
  fake.write('2-0')
  fake.write('3-0')
  await settle()
  t.compare(b.received(), ['1-0', '2-0', '3-0'])
  t.assert(a.lastReceivedClock === '3-0')
  const pulls = fake.state.pulls.length
  fake.notify('2-0')
  await settle()
  t.assert(fake.state.pulls.length === pulls, 'a notification at or below the known clock pulls nothing')
}

/**
 * What was written before redis acknowledged the subscription was not announced to this server:
 * the acknowledgement pulls.
 *
 * @param {t.TestCase} _tc
 */
export const testSubscriptionPulls = async _tc => {
  const fake = createFake()
  fake.write('1-0', false)
  const a = createSubscriber('0')
  join(fake, a)
  await settle()
  t.compare(a.received(), ['1-0'])
}

/**
 * A further subscriber lowers the known clock to its cursor, and each subscriber is handed only
 * what it has not seen.
 *
 * @param {t.TestCase} _tc
 */
export const testJoinBelowTheKnownClock = async _tc => {
  const fake = createFake()
  fake.write('3-0', false)
  fake.write('4-0', false)
  const a = createSubscriber('5-0')
  join(fake, a)
  await settle()
  fake.write('6-0')
  await settle()
  t.compare(a.received(), ['6-0'])
  const b = createSubscriber('2-0')
  join(fake, b)
  await settle()
  t.compare(b.received(), ['3-0', '4-0', '6-0'], 'the late subscriber is served from its cursor')
  t.compare(a.received(), ['6-0'], 'and the other one nothing twice')
}

/**
 * An auth check is trimmed without a trace: the persisted document stays at its last content
 * clock, below the auth check. A subscriber that joins then starts below the known clock, and its
 * pull finds nothing up to it. Nothing is missing: the promise of the auth check ended with the
 * pull that read it.
 *
 * @param {t.TestCase} _tc
 */
export const testJoinBelowATrimmedAuthCheck = async _tc => {
  const fake = createFake()
  const a = createSubscriber('5-0')
  join(fake, a)
  await settle()
  fake.write('10-0')
  await settle()
  t.compare(a.received(), ['10-0'])
  // the worker trims the stream, and the persisted document stays at 5-0
  fake.state.entries = []
  const pulls = fake.state.pulls.length
  const b = createSubscriber('5-0')
  join(fake, b)
  await settle()
  t.compare(fake.state.pulls.slice(pulls), [{ stream: '5-0', awareness: null }], 'one pull from the late cursor, and no repeat')
  t.compare(a.closed, [])
  t.compare(b.closed, [])
  fake.write('11-0')
  await settle()
  t.compare(a.received(), ['10-0', '11-0'])
  t.compare(b.received(), ['11-0'])
}

/**
 * A notification and a pull travel on two connections, so a notification can arrive after a pull
 * that read its entry. It promises nothing: the same join closes nothing.
 *
 * @param {t.TestCase} _tc
 */
export const testJoinBelowAnAuthCheckThatWasAnnouncedLate = async _tc => {
  const fake = createFake()
  const a = createSubscriber('5-0')
  join(fake, a)
  await settle()
  fake.write('10-0', false)
  fake.trouble()
  await settle()
  t.compare(a.received(), ['10-0'], 'read by the pull that the trouble started')
  fake.notify('10-0')
  await settle()
  fake.state.entries = []
  const pulls = fake.state.pulls.length
  const b = createSubscriber('5-0')
  join(fake, b)
  await settle()
  t.compare(fake.state.pulls.slice(pulls), [{ stream: '5-0', awareness: null }], 'one pull from the late cursor, and no repeat')
  t.compare(a.closed, [])
  t.compare(b.closed, [])
}

/**
 * Content is not trimmed without a trace: it is in the stream until the persisted document holds
 * it, and a subscriber then starts past it. So its promise outlasts the pull that read it. A
 * failover that lost the content is not seen by a pull from the known clock. It is seen once a
 * subscriber joins below the content and two pulls do not reach it: the sockets are closed, and
 * the clients that hold the content send it again when they sync.
 *
 * @param {t.TestCase} _tc
 */
export const testJoinBelowLostContentCloses = async _tc => {
  const fake = createFake()
  const a = createSubscriber('5-0')
  join(fake, a)
  await settle()
  fake.writeContent('10-0')
  await settle()
  t.compare(a.received(), ['10-0'])
  // a failover: the new primary never had the update
  fake.state.entries = []
  fake.restored(Date.now())
  await settle()
  t.compare(a.closed, [], 'a pull from the known clock ends at it')
  // a subscriber that read the document from the new primary
  const pulls = fake.state.pulls.length
  const b = createSubscriber('5-0')
  join(fake, b)
  await settle()
  t.compare(fake.state.pulls.slice(pulls), [{ stream: '5-0', awareness: null }, { stream: '5-0', awareness: null }], 'the pull that fell short and its repeat')
  t.compare(a.closed, [1013])
  t.compare(b.closed, [1013])
}

/**
 * A further subscriber at or above the known clock starts no pull: what it lacks is not pulled
 * yet, and the pull that a notification starts serves it from its cursor.
 *
 * @param {t.TestCase} _tc
 */
export const testJoinAtTheKnownClockPullsNothing = async _tc => {
  const fake = createFake()
  const a = createSubscriber('0', 0)
  join(fake, a)
  await settle()
  fake.write('1-0')
  await settle()
  const pulls = fake.state.pulls.length
  // written, read by `above` when it joined, and not announced to this server yet
  fake.write('2-0', false)
  const above = createSubscriber('2-0', 0)
  const at = createSubscriber('1-0', 0)
  join(fake, above)
  join(fake, at)
  await settle()
  t.assert(fake.state.pulls.length === pulls, 'no pull')
  fake.notify('2-0')
  await settle()
  t.compare(fake.state.pulls.slice(pulls), [{ stream: '1-0', awareness: null }], 'one pull from the known clock')
  t.compare(a.received(), ['1-0', '2-0'])
  t.compare(at.received(), ['2-0'])
  t.compare(above.received(), [], 'nothing twice')
  fake.write('3-0')
  await settle()
  t.compare(above.received(), ['3-0'])
}

/**
 * The same for awareness. While no subscriber follows awareness, its notifications start no pull,
 * so the first one that does is served by a pull of its own. A further one pulls only below the
 * known stamp.
 *
 * @param {t.TestCase} _tc
 */
export const testJoinBelowTheKnownAwarenessStamp = async _tc => {
  const fake = createFake()
  join(fake, createSubscriber('0'))
  await settle()
  fake.state.awareness.push({ clientid: 1, clock: 1, state: '{}', stamp: 10 })
  fake.ds.notified('channel', JSON.stringify({ type: 'awareness:v1', clock: '10' }))
  await settle()
  const pulls = fake.state.pulls.length
  const first = createSubscriber('0', 5)
  join(fake, first)
  await settle()
  t.compare(first.awarenessBatches.flat().map(e => e.stamp), [10])
  const at = createSubscriber('0', 10)
  join(fake, at)
  await settle()
  const below = createSubscriber('0', 7)
  join(fake, below)
  await settle()
  t.compare(fake.state.pulls.slice(pulls), [{ stream: null, awareness: 5 }, { stream: null, awareness: 7 }], 'awareness alone, and not for the one at the known stamp')
  t.compare(below.awarenessBatches.flat().map(e => e.stamp), [10])
  t.compare(at.awarenessBatches, [])
  t.compare(first.awarenessBatches.length, 1, 'nothing twice')
}

/**
 * A subscriber that joins below the clock a pull started at is not served by that pull, which
 * skipped what it lacks. The next pull serves it.
 *
 * @param {t.TestCase} _tc
 */
export const testJoinDuringAPull = async _tc => {
  const fake = createFake()
  fake.write('3-0', false)
  const a = createSubscriber('5-0')
  join(fake, a)
  await settle()
  /**
   * @type {() => void}
   */
  let release = () => {}
  fake.state.gate = promise.create(resolve => { release = () => resolve(undefined) })
  fake.write('6-0')
  await settle()
  const b = createSubscriber('2-0')
  join(fake, b)
  await settle()
  t.compare(fake.state.pulls[fake.state.pulls.length - 1].stream, '5-0', 'a pull from the known clock is on its way')
  release()
  await settle()
  t.compare(a.received(), ['6-0'])
  t.compare(b.received(), ['3-0', '6-0'], 'served by a pull from its own cursor')
  t.compare(fake.state.pulls[fake.state.pulls.length - 1].stream, '2-0')
  t.assert(a.lastReceivedClock === '6-0' && b.lastReceivedClock === '6-0')
}

/**
 * Every document is followed by a run of its own. A document whose shard does not answer - its
 * pull never returns - holds up no other document, and is not pulled a second time meanwhile.
 *
 * @param {t.TestCase} _tc
 */
export const testHangingPullHoldsUpNoOtherDocument = async _tc => {
  /**
   * @type {import('../src/redis/pubsub.js').PubSubHandlers}
   */
  let handlers = /** @type {any} */ (null)
  const clocks = ['5-0']
  /**
   * The documents that were pulled, in order.
   *
   * @type {Array<string>}
   */
  const pulls = []
  const ds = new DocSubscriptions({
    createPubSub: h => {
      handlers = h
      return { subscribe: async () => {}, unsubscribe: async () => {}, destroy: () => {} }
    },
    pull: async (ref, streamClock) => {
      pulls.push(ref.docid)
      // the shard of this document does not answer
      if (ref.docid === 'hanging') await promise.create(() => {})
      const messages = clocks.filter(clock => isSmallerRedisClock(/** @type {string} */ (streamClock), clock)).map(redisClock => ({ type: /** @type {const} */ ('auth:check:v1'), users: [], forceDisconnect: false, redisClock }))
      return { stream: { messages, lastClock: clocks[clocks.length - 1] }, awareness: null }
    },
    channelOf: ref => ref.docid,
    minMessageLifetime: 60000
  })
  const hanging = createSubscriber('0')
  const answering = createSubscriber('0')
  ds.subscribe({ ...docRef, docid: 'hanging' }, hanging)
  ds.subscribe({ ...docRef, docid: 'answering' }, answering)
  await settle()
  t.compare(answering.received(), ['5-0'], 'pulled, while the pull of the other document is on its way')
  clocks.push('6-0')
  for (const channel of ['hanging', 'answering']) handlers.message(channel, JSON.stringify({ type: 'stream:v1', clock: '6-0' }))
  await settle()
  t.compare(answering.received(), ['5-0', '6-0'])
  t.compare(hanging.received(), [])
  t.compare(pulls, ['hanging', 'answering', 'answering'], 'one pull of the hanging document at a time')
  ds.destroy()
}

/**
 * A pull that ends below a clock a notification promised is repeated once. Two pulls that end
 * below it: the entries were trimmed before this server read them, or a failover lost them. The
 * document's sockets are closed with 1013.
 *
 * @param {t.TestCase} _tc
 */
export const testPromiseNotReachedCloses = async _tc => {
  const fake = createFake()
  const a = createSubscriber('0')
  const b = createSubscriber('0')
  join(fake, a)
  join(fake, b)
  await settle()
  fake.notify('7-0')
  await settle()
  t.compare(fake.state.pulls, [{ stream: '0', awareness: null }, { stream: '0', awareness: null }, { stream: '0', awareness: null }], 'the join, the pull that fell short and its repeat')
  t.compare(a.closed, [1013])
  t.compare(b.closed, [1013])
  t.compare(fake.state.calls, ['subscribe channel', 'unsubscribe channel'])
  t.assert(fake.ds.docs.size === 0)
}

/**
 * The entry a notification promised reaches the node that is read after the first pull: the
 * repeat finds it. Nothing is closed, and the entry is handed out once. A later promise gets a
 * repeat of its own.
 *
 * @param {t.TestCase} _tc
 */
export const testPromiseReachedByTheRepeat = async _tc => {
  const fake = createFake()
  const a = createSubscriber('0')
  join(fake, a)
  await settle()
  /**
   * @type {Array<function():void>}
   */
  const release = []
  const gate = () => { fake.state.gate = promise.create(resolve => { release.push(() => resolve(undefined)) }) }
  gate()
  fake.notify('7-0')
  await settle()
  // the repeat waits for a gate of its own
  gate()
  release[0]()
  await settle()
  t.compare(fake.state.pulls.slice(1), [{ stream: '0', awareness: null }, { stream: '0', awareness: null }], 'the pull that fell short and its repeat')
  t.compare(a.batches, [])
  fake.write('7-0', false)
  release[1]()
  await settle()
  t.compare(a.closed, [])
  t.compare(a.batches.map(ms => ms.map(m => m.redisClock)), [['7-0']])
  t.assert(a.lastReceivedClock === '7-0')
  // the next promise that no pull reaches: two more pulls, then the close
  fake.notify('9-0')
  await settle()
  t.compare(fake.state.pulls.slice(3), [{ stream: '7-0', awareness: null }, { stream: '7-0', awareness: null }])
  t.compare(a.closed, [1013])
}

/**
 * The transport restored its subscriptions within `minMessageLifetime`: every document is
 * pulled, and what was announced meanwhile arrives.
 *
 * @param {t.TestCase} _tc
 */
export const testRestoredInTimePulls = async _tc => {
  const fake = createFake()
  const a = createSubscriber('0')
  join(fake, a)
  await settle()
  fake.write('1-0', false)
  await settle()
  t.compare(a.received(), [], 'the notification was lost')
  fake.restored(Date.now() - 1000)
  await settle()
  t.compare(a.received(), ['1-0'])
  t.compare(a.closed, [])
  t.assert(fake.ds.docs.get('channel')?.silenceSince === null, 'the silence ended with the pull')
}

/**
 * Restored after more than `minMessageLifetime`: the worker may have trimmed entries that this
 * server never heard of. Every document is closed, and nothing is pulled.
 *
 * @param {t.TestCase} _tc
 */
export const testRestoredLateClosesWithoutAPull = async _tc => {
  const fake = createFake({ minMessageLifetime: 1000 })
  const a = createSubscriber('0')
  join(fake, a)
  await settle()
  const pulls = fake.state.pulls.length
  fake.restored(Date.now() - 1001)
  await settle()
  t.compare(a.closed, [1013])
  t.assert(fake.state.pulls.length === pulls, 'no pull')
}

/**
 * Restored in time, but the pull returns after the limit: its document is closed. A silence that
 * is replaced by another keeps its earlier start.
 *
 * @param {t.TestCase} _tc
 */
export const testLatePullCloses = async _tc => {
  const fake = createFake({ minMessageLifetime: 200 })
  const a = createSubscriber('0')
  join(fake, a)
  await settle()
  /**
   * @type {() => void}
   */
  let release = () => {}
  fake.state.gate = promise.create(resolve => { release = () => resolve(undefined) })
  const since = Date.now() - 100
  fake.restored(since)
  fake.restored(Date.now())
  t.assert(fake.ds.docs.get('channel')?.silenceSince === since, 'the earlier start stays')
  await promise.wait(150)
  release()
  await settle()
  t.compare(a.closed, [1013])
}

/**
 * A silence concerns the subscribers that were there when it began. The late pull that closes
 * them does not end it. A subscriber that joins before the channel is unsubscribed starts
 * without it: it read the document just now.
 *
 * @param {t.TestCase} _tc
 */
export const testJoinAfterALatePullClosed = async _tc => {
  const fake = createFake({ minMessageLifetime: 200 })
  const a = createSubscriber('0')
  const b = createSubscriber('0')
  join(fake, a)
  await settle()
  // b joins at the moment a is closed
  const leave = a.unsubscribe
  a.unsubscribe = () => {
    leave()
    join(fake, b)
  }
  /**
   * @type {() => void}
   */
  let release = () => {}
  fake.state.gate = promise.create(resolve => { release = () => resolve(undefined) })
  fake.restored(Date.now() - 100)
  await promise.wait(150)
  release()
  await settle()
  t.compare(a.closed, [1013])
  t.compare(b.closed, [])
  t.compare(fake.state.calls, ['subscribe channel'], 'the channel stayed subscribed')
  fake.write('1-0')
  await settle()
  t.compare(b.received(), ['1-0'])
}

/**
 * A pull that was on its way when the subscriptions were restored does not end the silence: it
 * started before the new subscription. The pull that follows does.
 *
 * @param {t.TestCase} _tc
 */
export const testPullBeforeRestoreDoesNotEndTheSilence = async _tc => {
  const fake = createFake()
  const a = createSubscriber('0')
  join(fake, a)
  await settle()
  /**
   * @type {() => void}
   */
  let release = () => {}
  fake.state.gate = promise.create(resolve => { release = () => resolve(undefined) })
  fake.write('1-0')
  await settle()
  const pulls = fake.state.pulls.length
  fake.restored(Date.now() - 10)
  release()
  await settle()
  t.assert(fake.state.pulls.length === pulls + 1, 'the document is pulled again after the restore')
  t.assert(fake.ds.docs.get('channel')?.silenceSince === null)
  t.compare(a.received(), ['1-0'])
}

/**
 * A sign of trouble pulls every document.
 *
 * @param {t.TestCase} _tc
 */
export const testTroublePulls = async _tc => {
  const fake = createFake()
  const a = createSubscriber('0')
  join(fake, a)
  await settle()
  fake.write('1-0', false)
  fake.trouble()
  await settle()
  t.compare(a.received(), ['1-0'])
}

/**
 * The last subscriber leaves: the channel is unsubscribed. A subscriber that joins while that is
 * on its way gets a subscription again - the transport sees one call at a time.
 *
 * @param {t.TestCase} _tc
 */
export const testLeaveAndRejoin = async _tc => {
  const fake = createFake()
  const a = createSubscriber('0')
  join(fake, a)
  await settle()
  a.unsubscribe()
  const b = createSubscriber('0')
  join(fake, b)
  await settle()
  t.compare(fake.state.calls, ['subscribe channel', 'unsubscribe channel', 'subscribe channel'])
  fake.write('1-0')
  await settle()
  t.compare(b.received(), ['1-0'])
  t.compare(a.received(), [])
  b.unsubscribe()
  await settle()
  t.assert(fake.ds.docs.size === 0)
}

/**
 * Awareness changes go to the subscribers that follow awareness, from each one's stamp.
 *
 * @param {t.TestCase} _tc
 */
export const testAwarenessFanOut = async _tc => {
  const fake = createFake()
  const follower = createSubscriber('0', 0)
  const other = createSubscriber('0')
  join(fake, follower)
  join(fake, other)
  await settle()
  fake.state.awareness.push({ clientid: 1, clock: 1, state: '{}', stamp: 10 })
  fake.ds.notified('channel', JSON.stringify({ type: 'awareness:v1', clock: '10' }))
  await settle()
  t.compare(follower.awarenessBatches.flat().map(e => e.stamp), [10])
  t.assert(follower.awarenessClock === 10)
  t.compare(other.awarenessBatches, [], 'a subscriber that does not follow awareness gets none')
  const late = createSubscriber('0', 10)
  join(fake, late)
  fake.state.awareness.push({ clientid: 2, clock: 1, state: 'null', stamp: 11 })
  fake.ds.notified('channel', JSON.stringify({ type: 'awareness:v1', clock: '11' }))
  await settle()
  t.compare(late.awarenessBatches.flat().map(e => e.stamp), [11], 'only what changed after its stamp')
  t.compare(follower.awarenessBatches.flat().map(e => e.stamp), [10, 11])
}
