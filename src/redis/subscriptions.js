/**
 * `DocSubscriptions` (proposals/document-stream.md §6): what a server does to follow the
 * documents its connections have open.
 *
 * Every write to a document publishes a notification that names the clock it wrote. The server
 * subscribes to the channel of each open document, and pulls what a notification announces.
 * Pub/sub delivers at most once, so a server can fall behind without hearing of it. It does not
 * repair that in place: it closes the document's sockets with 1013, and the clients sync again
 * (§6.1).
 *
 * This module issues no redis call. It is handed a pub/sub transport (`pubsub.js`) and a `pull`.
 */

import * as array from 'lib0/array'
import * as map from 'lib0/map'
import * as math from 'lib0/math'
import * as time from 'lib0/time'
import * as t from '../types.js'
import { isSmallerRedisClock, maxRedisClock } from './clock.js'
import { logger } from '../logger.js'

const log = logger.child({ module: 'subscriptions' })

/**
 * A stream message with the id of its stream entry.
 *
 * @typedef {t.Message & { redisClock: string }} StreamMessage
 */

/**
 * A local subscriber of a document - a websocket connection. It carries its own cursors: it was
 * served every stream entry up to `lastReceivedClock`, and every awareness change up to
 * `awarenessClock`. `awarenessClock` is null for a subscriber that does not follow awareness.
 *
 * Subscribers at the same cursor are handed the same array, so that a batch is encoded once.
 *
 * @typedef {object} Subscriber
 * @property {string} Subscriber.lastReceivedClock
 * @property {number|null} Subscriber.awarenessClock
 * @property {(docRef: t.DocRef, messages: Array<StreamMessage>) => void} Subscriber.onStreamMessage
 * @property {(docRef: t.DocRef, entries: Array<import('./awareness.js').AwarenessEntry>) => void} Subscriber.onAwareness
 * @property {(code: number, message: string) => void} Subscriber.close
 * @property {(code: number, message: string) => void} Subscriber.closeWithError
 */

/**
 * What a pull read: the stream entries after a clock with the id of the last entry read (the
 * clock itself if there was none), and the awareness changes after a stamp with the head stamp.
 * A part that was not asked for is null.
 *
 * @typedef {object} Pulled
 * @property {{ messages: Array<StreamMessage>, lastClock: string } | null} Pulled.stream
 * @property {{ entries: Array<import('./awareness.js').AwarenessEntry>, head: number } | null} Pulled.awareness
 */

/**
 * @typedef {(docRef: t.DocRef, streamClock: string|null, awarenessClock: number|null) => Promise<Pulled>} Pull
 */

/**
 * A subscribed document.
 */
class Doc {
  /**
   * @param {t.DocRef} docRef
   * @param {string} channel
   */
  constructor (docRef, channel) {
    this.docRef = docRef
    this.channel = channel
    /**
     * @type {Set<Subscriber>}
     */
    this.subs = new Set()
    /**
     * Redis acknowledged the subscription to `channel`.
     */
    this.subscribed = false
    /**
     * `run` is at work on this document.
     */
    this.running = false
    /**
     * The known clock: the stream was pulled up to it. The expected clock: a clock that a pull
     * has to reach, '0' if there is none. A notification promises the clock it names, and a
     * promise past the known clock calls for a pull. The pull that reaches a promise drops it,
     * unless it ended on content (see `pull`).
     */
    this.streamKnown = '0'
    this.streamExpected = '0'
    this.pullStream = false
    /**
     * The last pull ended below a promised clock, and the document is being pulled again.
     */
    this.fellShort = false
    /**
     * The same for awareness stamps. `awarenessKnown` is null while no subscriber follows
     * awareness.
     *
     * @type {number|null}
     */
    this.awarenessKnown = null
    this.awarenessExpected = 0
    this.pullAwareness = false
    /**
     * Since when (unix ms) notifications of this document may be unheard. Null once a pull that
     * followed the new subscription has returned.
     *
     * @type {number|null}
     */
    this.silenceSince = null
  }
}

/**
 * Hand `items`, which are in ascending order, to each of `subs` from the first item it has not
 * seen. Subscribers that start at the same item get the same array.
 *
 * @template Item
 * @template Sub
 * @param {Array<Item>} items
 * @param {Array<Sub>} subs
 * @param {(sub: Sub, item: Item) => boolean} unseen whether `sub` has not seen `item`
 * @param {(sub: Sub, items: Array<Item>) => void} deliver
 */
const fanOut = (items, subs, unseen, deliver) => {
  /**
   * @type {Map<number, Array<Item>>}
   */
  const slices = new Map()
  subs.forEach(sub => {
    const start = items.findIndex(item => unseen(sub, item))
    if (start >= 0) deliver(sub, map.setIfUndefined(slices, start, () => start === 0 ? items : items.slice(start)))
  })
}

/**
 * Close every socket of `doc`: its server fell behind, and the clients sync again. 1013 is the
 * transient close code.
 *
 * @param {Doc} doc
 * @param {string} reason
 */
const closeDoc = (doc, reason) => {
  if (doc.subs.size === 0) return
  log.warn({ docRef: doc.docRef, subscriberCount: doc.subs.size, reason }, 'fell behind on a document, closing its connections')
  array.from(doc.subs).forEach(sub => sub.close(1013, reason))
}

/**
 * Pull what is new on `doc` and hand it to its subscribers.
 *
 * @param {DocSubscriptions} ds
 * @param {Doc} doc
 */
const pull = async (ds, doc) => {
  const streamFrom = doc.pullStream ? doc.streamKnown : null
  const awarenessFrom = doc.pullAwareness ? doc.awarenessKnown : null
  const promised = doc.streamExpected
  const silence = doc.silenceSince
  const restores = ds.restores
  doc.pullStream = doc.pullAwareness = false
  const pulled = await ds.pull(doc.docRef, streamFrom, awarenessFrom)
  if (ds.destroyed) return
  if (silence !== null) {
    // pub/sub was silent since `silence`, and this pull started after the new subscription. A
    // worker trims an entry only when it is older than minMessageLifetime, so a pull that returns
    // within that time of the silence's start read every entry the server did not hear of.
    // Later, entries may be gone unread.
    if (time.getUnixTime() - silence > ds.minMessageLifetime) return closeDoc(doc, 'pub/sub was silent for longer than minMessageLifetime')
    // unless the subscription was replaced again meanwhile - the pull that follows that decides
    if (ds.restores === restores) doc.silenceSince = null
  }
  const subs = array.from(doc.subs)
  if (pulled.stream !== null && streamFrom !== null) {
    const { messages, lastClock } = pulled.stream
    if (isSmallerRedisClock(lastClock, promised)) {
      // A clock was promised before this pull started, and the pull ends below it.
      // The entries may still be on their way to the node that was read: the document is pulled
      // again, once, and nothing of this pull is handed out. A second pull that ends below the
      // promise settles it: the entries were trimmed before this server read them, or a failover
      // lost them.
      if (doc.fellShort) return closeDoc(doc, 'stream entries are gone')
      doc.fellShort = true
      doc.pullStream = true
    } else {
      doc.fellShort = false
      // The promise is reached. It stays if the pull ended on content: content is readable until
      // the persisted document holds it, and a subscriber then starts past it. So a later pull
      // that starts below it and does not reach it has found a loss. Anything else is trimmed
      // without a trace, and nothing is expected anymore.
      if (messages.length > 0 && !t.isContentMessage(array.last(messages).type) && !isSmallerRedisClock(lastClock, doc.streamExpected)) doc.streamExpected = '0'
      // a subscriber that joined meanwhile below `streamFrom` lowered the known clock: this pull
      // skipped what it lacks, the next one serves it
      if (doc.streamKnown === streamFrom) doc.streamKnown = lastClock
      const served = subs.filter(sub => !isSmallerRedisClock(sub.lastReceivedClock, streamFrom))
      fanOut(messages, served, (sub, m) => isSmallerRedisClock(sub.lastReceivedClock, m.redisClock), (sub, ms) => {
        try {
          sub.onStreamMessage(doc.docRef, ms)
        } catch (err) {
          sub.closeWithError(1011, 'unexpected error when sending stream data')
        }
      })
      served.forEach(sub => { sub.lastReceivedClock = maxRedisClock(sub.lastReceivedClock, lastClock) })
      messages.length > 0 && log.debug({ docRef: doc.docRef, messageCount: messages.length, subscriberCount: served.length }, 'pulled messages and notified subscribers')
    }
  }
  if (pulled.awareness !== null && awarenessFrom !== null) {
    const { entries, head } = pulled.awareness
    // the head of an expired awareness is 0 - a cursor never goes back
    if (doc.awarenessKnown === awarenessFrom) doc.awarenessKnown = math.max(awarenessFrom, head)
    const served = /** @type {Array<Subscriber & { awarenessClock: number }>} */ (subs.filter(sub => sub.awarenessClock !== null && sub.awarenessClock >= awarenessFrom))
    fanOut(entries, served, (sub, entry) => sub.awarenessClock < entry.stamp, (sub, es) => {
      try {
        sub.onAwareness(doc.docRef, es)
      } catch (err) {
        sub.closeWithError(1011, 'unexpected error when sending awareness data')
      }
    })
    served.forEach(sub => { sub.awarenessClock = math.max(sub.awarenessClock, head) })
  }
}

/**
 * Do what `doc` needs, one thing at a time, until nothing is left: unsubscribe when its last
 * subscriber left, subscribe when it has subscribers, pull when it is dirty. Only one run works
 * on a document, and it is the only caller of the transport - so a join, a leave and the
 * acknowledgements of redis cannot overtake each other, and a document is never pulled twice at
 * once. A document whose shard does not answer holds up no other document.
 *
 * A run that fails stops: a subscription that was refused, or a pull that failed. It is not
 * repeated by itself. The document is run again by its next notification, by `restored` and by
 * `pullAll`.
 *
 * @param {DocSubscriptions} ds
 * @param {Doc} doc
 */
const run = async (ds, doc) => {
  if (doc.running) return
  doc.running = true
  try {
    while (!ds.destroyed) {
      if (doc.subs.size === 0) {
        if (doc.subscribed) {
          doc.subscribed = false
          await ds.pubsub().unsubscribe(doc.channel)
        }
        // a subscriber may have joined meanwhile
        if (doc.subs.size > 0) continue
        ds.docs.get(doc.channel) === doc && ds.docs.delete(doc.channel)
        return
      }
      if (!doc.subscribed) {
        await ds.pubsub().subscribe(doc.channel)
        doc.subscribed = true
        // what was written before the acknowledgement was not announced to this server
        dirty(doc)
        continue
      }
      if (!doc.pullStream && !doc.pullAwareness) return
      await pull(ds, doc)
    }
  } catch (err) {
    ds.destroyed || log.error({ err, docRef: doc.docRef }, 'error following a document')
  } finally {
    doc.running = false
  }
}

/**
 * @param {Doc} doc
 */
const dirty = doc => {
  doc.pullStream = true
  doc.pullAwareness = doc.awarenessKnown !== null
}

export class DocSubscriptions {
  /**
   * @param {object} opts
   * @param {(handlers: import('./pubsub.js').PubSubHandlers) => import('./pubsub.js').PubSub} opts.createPubSub called at the first subscription
   * @param {Pull} opts.pull
   * @param {(docRef: t.DocRef) => string} opts.channelOf
   * @param {number} opts.minMessageLifetime ms a stream entry lives at least
   */
  constructor ({ createPubSub, pull, channelOf, minMessageLifetime }) {
    this.pull = pull
    this.channelOf = channelOf
    this.minMessageLifetime = minMessageLifetime
    /**
     * The subscribed documents, by channel.
     *
     * @type {Map<string, Doc>}
     */
    this.docs = new Map()
    /**
     * How often the transport restored its subscriptions.
     */
    this.restores = 0
    this.destroyed = false
    /**
     * @type {import('./pubsub.js').PubSub|null}
     */
    let pubsub = null
    this.pubsub = () => (pubsub ??= createPubSub({
      message: (channel, message) => this.notified(channel, message),
      trouble: () => this.pullAll(),
      restored: since => this.restored(since)
    }))
    this.destroyPubSub = () => pubsub?.destroy()
  }

  /**
   * Follow `docRef` for `subscriber`, from the subscriber's cursors on.
   *
   * @param {t.DocRef} docRef
   * @param {Subscriber} subscriber
   */
  subscribe (docRef, subscriber) {
    const channel = this.channelOf(docRef)
    const doc = map.setIfUndefined(this.docs, channel, () => new Doc(docRef, channel))
    log.debug({ docRef, channel }, 'subscribing')
    const { lastReceivedClock, awarenessClock } = subscriber
    // The first subscriber sets the known clocks. A further one calls for a pull only when it
    // lowers one: the server then handed out what this subscriber lacks. Above the known clock,
    // what it lacks is not pulled yet, and the pull that a notification starts serves it.
    if (doc.subs.size === 0) {
      doc.streamKnown = lastReceivedClock
      doc.awarenessKnown = null
      doc.pullStream = true
      doc.fellShort = false
      // a silence concerned the subscribers that left: this one read the document just now
      doc.silenceSince = null
    } else if (isSmallerRedisClock(lastReceivedClock, doc.streamKnown)) {
      doc.streamKnown = lastReceivedClock
      doc.pullStream = true
    }
    // while no subscriber followed awareness, its notifications started no pull
    if (awarenessClock !== null && (doc.awarenessKnown === null || awarenessClock < doc.awarenessKnown)) {
      doc.awarenessKnown = awarenessClock
      doc.pullAwareness = true
    }
    doc.subs.add(subscriber)
    run(this, doc)
  }

  /**
   * @param {t.DocRef} docRef
   * @param {Subscriber} subscriber
   */
  unsubscribe (docRef, subscriber) {
    const doc = this.docs.get(this.channelOf(docRef))
    if (doc === undefined || !doc.subs.delete(subscriber)) return
    if (!array.from(doc.subs).some(sub => sub.awarenessClock !== null)) doc.awarenessKnown = null
    if (doc.subs.size === 0) run(this, doc)
  }

  /**
   * A notification: it promises the clock it names. A clock past the known one calls for a pull.
   * A stream clock at or below the known one was read already - the notification and the pull
   * travel on two connections - and promises nothing.
   *
   * @param {string} channel
   * @param {string} message
   */
  notified (channel, message) {
    const doc = this.docs.get(channel)
    if (doc === undefined) return
    const notification = JSON.parse(message)
    if (!t.$notification.check(notification)) return log.error({ channel, message }, 'unexpected notification')
    if (notification.type === 'stream:v1') {
      if (isSmallerRedisClock(doc.streamKnown, notification.clock)) {
        doc.streamExpected = maxRedisClock(doc.streamExpected, notification.clock)
        doc.pullStream = true
      }
    } else {
      doc.awarenessExpected = math.max(doc.awarenessExpected, Number(notification.clock))
      if (doc.awarenessKnown !== null && doc.awarenessKnown < doc.awarenessExpected) doc.pullAwareness = true
    }
    run(this, doc)
  }

  /**
   * Pull every subscribed document: something may have been announced that this server did not
   * hear.
   */
  pullAll () {
    this.docs.forEach(doc => {
      dirty(doc)
      run(this, doc)
    })
  }

  /**
   * The transport has its subscriptions in place again, after a silence that began at `since`
   * (§6.1). Within `minMessageLifetime` of it, every document is pulled, and a pull that returns
   * within that time has missed nothing. Past it the limit has passed for every document: all are
   * closed, and nothing is pulled.
   *
   * @param {number} since unix ms
   */
  restored (since) {
    this.restores++
    const late = time.getUnixTime() - since > this.minMessageLifetime
    log.warn({ silentForMs: time.getUnixTime() - since, documentCount: this.docs.size, late }, 'pub/sub subscriptions restored')
    this.docs.forEach(doc => {
      if (late) return closeDoc(doc, 'pub/sub was silent for longer than minMessageLifetime')
      // if a silence is still running for the document, its earlier start stays
      doc.silenceSince ??= since
      dirty(doc)
      run(this, doc)
    })
  }

  destroy () {
    this.destroyed = true
    this.destroyPubSub()
  }
}
