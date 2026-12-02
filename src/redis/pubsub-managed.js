/**
 * The pub/sub transport for a client that owns its subscriptions: node-redis's cluster client
 * (proposals/document-stream.md §6.3) and its sentinel client (§6.4). See `pubsub.js` for what a
 * transport is.
 *
 * Such a client holds the pub/sub connections itself and moves a subscription when its node
 * changes: a slot moves, a node becomes a replica, a sentinel names a new master. yhub cannot
 * replace one of those connections, and it does not track which channel sits on which node. This
 * transport treats the server as a whole instead: a sign of trouble on any node starts one
 * silence for every channel.
 *
 * This is a stopgap for what node-redis does not do or report (§11.3). Once it does, this file
 * may be able to go. `client.js` says per mode which events are signs, what a round pings, and
 * what stays unseen.
 */

import * as time from 'lib0/time'
import { logger } from '../logger.js'

const log = logger.child({ module: 'pubsub' })

/**
 * - **A round** pings what the subscriptions depend on, once per `pingInterval`. It is answered
 *   when `ping` resolved; while a connection is not ready there is nothing to ping, and the round
 *   counts as unanswered.
 * - **A sign of trouble** is a round that was not answered when the next one is due, or one of
 *   the client's events `signs`. If no silence is running, a sign starts one, at the time the
 *   last answered round was sent, and calls `trouble`. A sign during a silence only moves its
 *   end.
 * - **The silence ends** with the first answered round that was sent after the last sign:
 *   `restored` is called with its start. On a cluster a ping travels behind everything node-redis
 *   sent on its connection before it, the SSUBSCRIBE for a moved channel included - so once every
 *   connection has answered, those subscriptions are in place. `node-ready` alone does not say
 *   that: node-redis subscribes a moved channel after it.
 *
 * An unanswered ping drops nothing: the connections are node-redis's.
 *
 * @param {{ on: (event: string, f: () => void) => any, off: (event: string, f: () => void) => any, sSubscribe: (channel: string, listener: (message: string, channel: string) => void) => Promise<any>, sUnsubscribe: (channel: string, listener: (message: string, channel: string) => void) => Promise<any> }} client
 * @param {Array<string>} events the events of `client` that are a sign of trouble
 * @param {() => Promise<any>|null} ping null while a connection is not ready
 * @param {import('./pubsub.js').PubSubHandlers} handlers
 * @param {number} pingInterval ms
 * @return {import('./pubsub.js').PubSub}
 */
export const createManagedPubSub = (client, events, ping, handlers, pingInterval) => {
  /**
   * @param {string} message
   * @param {string} channel
   */
  const listener = (message, channel) => handlers.message(channel, message)
  // when the last answered round was sent
  let answered = time.getUnixTime()
  /**
   * The start of the running silence.
   *
   * @type {number|null}
   */
  let silence = null
  // counts the signs: a round ends the silence if none came after it was sent
  let signs = 0
  /**
   * The round that is on its way.
   *
   * @type {{ answered: boolean }|null}
   */
  let round = null
  const sign = () => {
    signs++
    if (silence === null) {
      silence = answered
      handlers.trouble()
    }
  }
  events.forEach(event => client.on(event, sign))
  const interval = setInterval(() => {
    if (round !== null && !round.answered) {
      log.warn('redis did not answer the pub/sub ping')
      sign()
    }
    const current = { answered: false }
    round = current
    const sent = time.getUnixTime()
    const sentAfter = signs
    ping()?.then(() => {
      // answered after the next round was due: that one counted it as a sign
      if (round !== current) return
      current.answered = true
      answered = sent
      if (silence !== null && signs === sentAfter) {
        const since = silence
        silence = null
        handlers.restored(since)
      }
    }, () => { /* unanswered: the next tick counts it as a sign */ })
  }, pingInterval)
  return {
    subscribe: channel => client.sSubscribe(channel, listener),
    unsubscribe: channel => client.sUnsubscribe(channel, listener),
    destroy: () => {
      clearInterval(interval)
      events.forEach(event => client.off(event, sign))
    }
  }
}
