/**
 * Sharded pub/sub that says when it may have lost something (proposals/document-stream.md §6.2).
 *
 * Pub/sub delivers at most once: what is published while a connection is down is gone. A
 * transport therefore reports when notifications may have gone unheard, and since when. This file
 * holds the transport for a single node; `pubsub-managed.js` holds the one for a cluster and for
 * sentinels. With `client.js`, which picks one, they are the only code that touches a pub/sub
 * connection.
 */

import * as redis from 'redis'
import * as time from 'lib0/time'
import { logger } from '../logger.js'

const log = logger.child({ module: 'pubsub' })

/**
 * What a transport tells its user.
 *
 * @typedef {object} PubSubHandlers
 * @property {(channel: string, message: string) => void} PubSubHandlers.message a notification
 * @property {() => void} PubSubHandlers.trouble something may be unheard or unread right now -
 * notifications are being lost, or the command connection was replaced: read everything. If a
 * silence began with it, `restored` follows.
 * @property {(since: number) => void} PubSubHandlers.restored the subscriptions are in place
 * again. Whatever was published since `since` (unix ms on this process's clock) may be unheard.
 */

/**
 * @typedef {object} PubSub
 * @property {(channel: string) => Promise<void>} PubSub.subscribe resolves once redis
 * acknowledged the subscription: everything published from then on is heard, or reported lost
 * @property {(channel: string) => Promise<void>} PubSub.unsubscribe
 * @property {() => void} PubSub.destroy
 */

/**
 * The transport for a single node: one connection of its own, kept alive by one timer.
 *
 * Every `pingInterval` it looks at the previous ping. Unanswered: the connection is dropped and
 * opened again - a host or a network that fails closes nothing, so node-redis would wait on it.
 * Answered: it notes when that ping was sent, and pings again.
 *
 * Whenever the connection is replaced - by that rule, or by node-redis after an error -
 * node-redis subscribes the channels again and then reports `ready`: `restored` is called with
 * the send time of the last answered ping. Redis sends a connection its notifications and its
 * answers in order, so every notification that was published before redis handled that ping
 * arrived before its answer. Only what was published later can be unheard. The time is up to one
 * interval before the actual loss, which errs toward reading more.
 *
 * @param {redis.RedisClientOptions} options
 * @param {PubSubHandlers} handlers
 * @param {number} pingInterval ms
 * @return {PubSub}
 */
export const createPubSub = (options, handlers, pingInterval) => {
  const client = redis.createClient(options)
  /**
   * @param {string} message
   * @param {string} channel
   */
  const listener = (message, channel) => handlers.message(channel, message)
  let answered = time.getUnixTime()
  // a ping is on its way
  let pinging = false
  let opened = false
  client.on('error', /** @param {Error} err */ err => log.error({ err }, 'Redis pub/sub client error'))
  client.on('ready', () => {
    pinging = false
    // the first `ready` opens the connection, every later one follows a replacement
    opened ? handlers.restored(answered) : (opened = true)
  })
  const connected = client.connect()
  connected.catch(/** @param {Error} err */ err => log.error({ err }, 'error connecting the pub/sub client'))
  const interval = setInterval(() => {
    // not ready: node-redis is opening the connection, `ready` follows
    if (!client.isReady) return
    if (pinging) {
      log.warn('redis did not answer the pub/sub ping, replacing the connection')
      client.destroy()
      client.connect().catch(/** @param {Error} err */ err => log.error({ err }, 'error connecting the pub/sub client'))
      return
    }
    const sent = time.getUnixTime()
    pinging = true
    client.ping().then(() => {
      answered = sent
      pinging = false
    }, () => { /* unanswered: the next tick replaces the connection */ })
  }, pingInterval)
  return {
    subscribe: async channel => {
      await connected
      await client.sSubscribe(channel, listener)
    },
    unsubscribe: channel => client.sUnsubscribe(channel),
    destroy: () => {
      clearInterval(interval)
      client.isOpen && client.destroy()
    }
  }
}
