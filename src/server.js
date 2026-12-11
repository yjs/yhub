import * as uws from 'uws'
import * as error from 'lib0/error'
import * as decoding from 'lib0/decoding'
import * as f from 'lib0/function'
import * as object from 'lib0/object'
import * as promise from 'lib0/promise'
import * as random from 'lib0/random'
import * as array from 'lib0/array'
import * as Y from '@y/y'
import * as s from 'lib0/schema'
import * as protocol from './protocol.js'
import * as math from 'lib0/math'
import * as time from 'lib0/time'
import { createContentMap, mergeUpdates } from './y-utils.js'
import { registerApi, resolveApiPrefix, resolvePermissions, apiError, isApiError, statusLine } from './api.js'
import { originAllowed, resolveCors } from './cors.js'
import { parseCustomAttributionsParam } from './builtin-api.js'
import { endpointPermission } from './permissions.js'
import { isComputeQueueFull } from './compute.js'
import { outdatedTimeout } from '@y/protocols/awareness'
import { writeAwareness, removeAwareness, encodeAwarenessUpdate } from './redis/awareness.js'
import { encodeConnection, writePresence, renewPresence } from './redis/presence.js'
import { logger } from './logger.js'

const log = logger.child({ module: 'ws' })

/**
 * @param {uws.HttpRequest} req
 */
const reqToDocRef = req => {
  const org = /** @type {string} */ (req.getParameter(0))
  const docid = /** @type {string} */ (req.getParameter(1))
  // uws yields '' for a present-but-empty `?branch=` - it would address a branch that is not
  // `main` and silently split the document away from it. An absent key is undefined → `main`.
  const branch = req.getQuery('branch') ?? 'main'
  if (branch === '') throw apiError(400, 'invalid branch')
  return { org, docid, branch }
}

/**
 * Close code sent when a connection is disconnected because its permissions changed (see
 * `YHub.recheckAuth`). 4000-4999 is the websocket application range.
 *
 * Close codes encode retry semantics (see the Errors section in API.md): 4400-4499 are
 * permanent yhub errors - don't reconnect until the app acts - and 4500-4599 are reserved for
 * transient yhub errors. Where a standard code fits, it is preferred: 1011 internal error and
 * 1013 try again later, both transient.
 */
export const wsCloseAuthRevoked = 4401

/**
 * Close code sent when the document was deleted (see `YHub.deleteDoc`). Permanent (4400-4499):
 * the document is not coming back and a reconnect is refused at sync time anyway, so a client
 * should stop reconnecting and drop its local copy.
 */
export const wsCloseDocDeleted = 4404

/**
 * Close code sent to every connection when the server shuts down (see `YHub.destroy`).
 * Transient (4500-4599): the document is fine, only this server is going away - a client should
 * reconnect, and lands on another instance behind the load balancer.
 */
export const wsCloseDraining = 4503

/**
 * Resolves once `check` holds, or after `timeout` ms - whichever comes first. Never rejects.
 *
 * @param {number} timeout
 * @param {() => boolean} check
 * @return {Promise<void>}
 */
export const waitUntil = (timeout, check) => timeout > 0 && !check() ? promise.until(timeout, check).catch(f.nop) : promise.resolve()

/**
 * Matcher semantics of `YHub.recheckAuth`: a string matcher matches connections with that
 * `userid`; a plain-object matcher matches when each of its top-level properties deep-equals
 * the corresponding authInfo property (the authInfo may have additional properties). Anonymous
 * connections (`authInfo === null`) are matched only by the empty object matcher.
 *
 * @param {string|Object<string,any>} matcher
 * @param {{ userid: string }|null} authInfo
 */
export const matchesAuthInfo = (matcher, authInfo) => s.$primitive.check(matcher)
  ? authInfo?.userid === matcher
  : object.every(matcher, (v, k) => f.equalityDeep(v, /** @type {any} */ (authInfo)?.[k]))

export class YHubServer {
  /**
   * @param {import('./index.js').YHub} yhub
   * @param {import('./types.js').YHubConfig} conf
   * @param {uws.TemplatedApp} app
   */
  constructor (yhub, conf, app) {
    this.yhub = yhub
    this.conf = conf
    this.uwsApp = app
    /**
     * @type {uws.us_listen_socket|null}
     */
    this.listenSocket = null
    /**
     * The open websocket connections - from the uws `open` event until its `close` event.
     *
     * @type {Set<WSUser>}
     */
    this.users = new Set()
    /**
     * The timer of the next heartbeat of presence (see `scheduleHeartbeat`), from the moment the
     * server listens until it is destroyed.
     *
     * @type {ReturnType<typeof setTimeout>|null}
     */
    this.heartbeatTimeout = null
    this.isDestroyed = false
  }

  /**
   * Stop accepting connections, close every websocket with `wsCloseDraining` and wait up to
   * `drainMs` for the clients to acknowledge, then terminate whatever is left without a close
   * frame. Idempotent.
   *
   * @param {object} [opts]
   * @param {number} [opts.drainMs] (default: 0)
   */
  async destroy ({ drainMs = 0 } = {}) {
    if (this.isDestroyed) return
    this.isDestroyed = true
    this.heartbeatTimeout !== null && clearTimeout(this.heartbeatTimeout)
    this.listenSocket !== null && uws.us_listen_socket_close(this.listenSocket)
    this.users.forEach(user => user.close(wsCloseDraining, 'server shutting down'))
    await waitUntil(drainMs, () => this.users.size === 0)
    this.uwsApp.close()
  }
}

/**
 * The heartbeat of presence (see `redis/presence.js`): renew the connections of `server` that
 * presence lists, with one call per document. Null while redis is not ready: the round is not
 * sent then. One that fails is logged, and nothing is retried: the next round sends the same
 * again.
 *
 * @internal
 * @param {YHubServer} server
 * @return {Promise<unknown>|null}
 */
export const heartbeat = server => renewPresence(
  server.yhub.stream,
  array.from(server.users).flatMap(user => user.presence === null ? [] : [{ docRef: user.docRef, connection: user.presence }])
)?.catch(err => log.error({ err }, 'error renewing presence')) ?? null

/**
 * The one timer of presence: a heartbeat after `delay` ms, which arms the timer again - with
 * `outdatedTimeout` / 2, or with a third of that after a round that was not sent, so that the
 * connections of `server` are back that soon after redis is.
 *
 * @param {YHubServer} server
 * @param {number} delay
 */
const scheduleHeartbeat = (server, delay) => {
  server.heartbeatTimeout = setTimeout(() => scheduleHeartbeat(server, heartbeat(server) === null ? outdatedTimeout / 6 : outdatedTimeout / 2), delay)
}

/**
 * @param {import('./index.js').YHub} yhub
 * @param {import('./types.js').YHubConfig} conf
 */
export const createYHubServer = async (yhub, conf) => {
  const app = uws.App({})
  const yhubServer = new YHubServer(yhub, conf, app)
  yhub.server = yhubServer
  // resolve once, before any route registration - an invalid prefix or cors config fails fast
  const prefix = resolveApiPrefix(yhub)
  const cors = resolveCors(conf.server?.cors, undefined)
  if (cors?.originAll === true) {
    log.warn('cors.origin is "*" - the api and websockets are open to every origin: any site can act in a logged-in visitor\'s session if the auth plugin reads ambient credentials (cookies). Use an allowlist in production.')
  }
  registerWebsocketServer(yhubServer, prefix, cors)

  // built-in + custom rest endpoints - served under `/{apiPrefix}/{name}/{version}/...`
  registerApi(yhub, app)

  await promise.create((resolve, reject) => {
    const port = conf.server?.port || 4400
    app.listen(port, (token) => {
      if (token) {
        yhubServer.listenSocket = token
        log.info({ port }, 'listening')
        resolve()
      } else {
        const err = error.create('[y-redis] Failed to lisen to port ' + port)
        reject(err)
        throw err
      }
    })
  })
  scheduleHeartbeat(yhubServer, outdatedTimeout / 2)
  return yhubServer
}

let _idCnt = 0

/**
 * Names this process among the servers: with `WSUser.id` it is the id of a connection in
 * presence. Short, because a connection is a member of a zset that redis keeps compact only
 * while its members are short.
 */
const processId = random.uint32().toString(36)

/**
 * @typedef {import('./stream.js').StreamSubscriber} SSubscriber
 */

/**
 * The frame a batch encodes to - of stream messages or of awareness entries - shared by every
 * connection it is fanned out to (subscribers at the same cursor are handed the same array), so
 * the merge runs once per batch. `null` = the batch has nothing to send. Weak: an entry lives
 * exactly as long as its batch.
 *
 * @type {WeakMap<Array<any>, Uint8Array<ArrayBuffer>|null>}
 */
const batchFrames = new WeakMap()

/**
 * @template Item
 * @param {Array<Item>} batch
 * @param {(batch: Array<Item>) => Uint8Array<ArrayBuffer>|null} encode
 */
const batchFrame = (batch, encode) => {
  let frame = batchFrames.get(batch)
  if (frame === undefined) batchFrames.set(batch, frame = encode(batch))
  return frame
}

/**
 * @implements SSubscriber
 */
export class WSUser {
  /**
   * `syncStep`: no sync step received - every message but the client's sync step 1 is ignored.
   */
  static syncStepNone = /** @type {const} */ (0)
  /**
   * `syncStep`: the client's sync step 1 was received and started `initialSync`.
   */
  static syncStep1Received = /** @type {const} */ (1)
  /**
   * `syncStep`: `initialSync` passed its checks and sent our sync step 1. A connection that may not
   * write is sent none and stays at `syncStep1Received`.
   */
  static syncStep1Sent = /** @type {const} */ (2)
  /**
   * `syncStep`: the client's sync step 2 answered our sync step 1 - only from now on are its
   * updates accepted.
   */
  static syncStep2Received = /** @type {const} */ (3)

  /**
   * @param {import('./index.js').YHub} yhub
   * @param {uws.WebSocket<{ user: WSUser }>|null} ws
   * @param {import('./types.js').DocRef} docRef
   * @param {import('./permissions.js').DocumentPermissionsV1Normalized} permissions
   * @param {{ userid: string }|null} authInfo - null for an anonymous connection
   * @param {boolean} gc
   * @param {Array<{ k: string, v: string }>} customAttributions
   * @param {boolean} listed - false for a connection that asked to stay out of presence
   */
  constructor (yhub, ws, docRef, permissions, authInfo, gc, customAttributions, listed) {
    this.yhub = yhub
    /**
     * @type {uws.WebSocket<{ user: WSUser }>|null}
     */
    this.ws = ws
    this.docRef = docRef
    /**
     * The normalized permissions this connection was authorized with. Frozen for the lifetime
     * of the connection except through `recheckAuth`, which replaces the whole object.
     */
    this.permissions = permissions
    this.gc = gc
    /**
     * @type {string}
     */
    this.initialRedisSubId = '0'
    this.subs = new Set()
    /**
     * This is just an identifier to keep track of the user for logging purposes.
     */
    this.id = _idCnt++
    this.authInfo = authInfo
    /**
     * Identifies the User globally - null for an anonymous connection, which never holds ydoc
     * `u` (attributions carry the userid; see the upgrade handler).
     * Note that several clients can have the same userid (e.g. if a user opened several browser
     * windows)
     */
    this.userid = authInfo?.userid ?? null
    this.customAttributions = customAttributions
    /**
     * The awareness client id of this connection, removed when it closes.
     *
     * @type {number|null}
     */
    this.awarenessId = null
    /**
     * Whether presence lists this connection: it has a userid, and did not connect with
     * `presence=false`.
     */
    this.listed = listed && this.userid !== null
    /**
     * This connection as presence holds it (see `redis/presence.js`), from the `open` of its
     * websocket until `destroy` - null before, after, and for a connection that is not listed.
     *
     * @type {string|null}
     */
    this.presence = null
    this.isClosed = false
    this.isDestroyed = false
    /**
     * The cursors of this subscriber (see `redis/subscriptions.js`), set by the initial sync.
     * `awarenessClock` stays null for a connection that may not read awareness.
     */
    this.lastReceivedClock = '0'
    /**
     * @type {number|null}
     */
    this.awarenessClock = null
    /**
     * How far the sync handshake got - one of the `WSUser.syncStep*` constants.
     *
     * @type {0|1|2|3}
     */
    this.syncStep = WSUser.syncStepNone
    /**
     * The encoded content ids the server had accepted when it sent this connection its sync step
     * 1, held until the client's sync step 2 answers it - only their deletes are used, see
     * `initialSync`. Kept as the binary `getDoc` returns: decoding waits for the answer.
     *
     * @type {Uint8Array<ArrayBuffer>|null}
     */
    this.syncContentIds = null
    /**
     * Unix ms the websocket was created at - a late initial sync re-checks the permissions, see
     * `initialSync`.
     */
    this.createdAt = time.getUnixTime()
    /**
     * Unix ms of the last message sent to the client - see `keepAlive`.
     */
    this.lastSentAt = 0
    /**
     * @type {ReturnType<typeof setTimeout>|null}
     */
    this.keepAliveTimeout = null
    this.log = log.child({ clientId: this.id, userid: this.userid, gc, ydoc: permissions.ydoc, awareness: permissions.awareness, ws: endpointPermission(permissions, 'ws'), docRef })
  }

  /**
   * @param {import('./types.js').DocRef} _docRef
   * @param {Array<import('./types.js').Message>} ms
   */
  onStreamMessage (_docRef, ms) {
    if (ms.length > 0) {
      ms.forEach(message => {
        switch (message.type) {
          case 'ydoc:update:v1':
          case 'prune:v1': {
            // updates are encoded once per batch below; prune is a history-pruning directive that
            // affects persisted history only, nothing to relay to clients
            break
          }
          case 'ydoc:tombstone:v1': {
            this.log.info('document deleted, disconnecting')
            this.closeDocDeleted()
            break
          }
          case 'auth:check:v1': {
            if (message.users == null || message.users.some(u => matchesAuthInfo(u, this.authInfo))) {
              if (message.forceDisconnect) {
                this.log.info('force disconnect requested')
                this.close(wsCloseAuthRevoked, 'permission revoked')
              } else {
                this.recheckAuth()
              }
            }
            break
          }
          default: {
            this.log.error('unexpected message type on stream: ' + /** @type {any} */ (message).type)
          }
        }
      })
      // ydoc fan-out needs no gate: ydoc read is an upgrade invariant, maintained by recheckAuth
      const frame = batchFrame(ms, ms => {
        const ydocUpdates = ms.flatMap(m => m.type === 'ydoc:update:v1' ? [m.update] : [])
        return ydocUpdates.length > 0 ? protocol.encodeSyncUpdate(mergeUpdates(false, ydocUpdates, undefined, this.yhub.conf.useYNative)) : null
      })
      frame !== null && this.sendData(frame)
    }
  }

  /**
   * Presence is relayed only to a connection that may receive it: only such a connection follows
   * awareness (see `initialSync`).
   *
   * @param {import('./types.js').DocRef} _docRef
   * @param {Array<import('./redis/awareness.js').AwarenessEntry>} entries
   */
  onAwareness (_docRef, entries) {
    if (this.permissions.awareness[1] !== 'r') return
    const frame = batchFrame(entries, entries => protocol.encodeAwarenessMessage(encodeAwarenessUpdate(entries)))
    frame !== null && this.sendData(frame)
  }

  /**
   * Whether the document updates of this connection are accepted: ydoc `u` together with
   * endpoint `ws` `u`.
   */
  get mayUpdate () {
    return this.permissions.ydoc[2] === 'u' && endpointPermission(this.permissions, 'ws')[2] === 'u'
  }

  /**
   * @param {Uint8Array<ArrayBuffer>} m
   */
  sendData (m) {
    if (this.isClosed) return
    if (this.ws == null) {
      return this.log.warn('tried to send a message to client, but it is not connected yet')
    }
    this.log.debug({ size: m.byteLength, firstByte: m[0] }, 'sending data to client')
    const sendResult = this.ws.send(m, true, false)
    this.lastSentAt = time.getUnixTime()
    if (sendResult === 2) {
      this.log.error({ socketBackpressure: this.ws?.getBufferedAmount(), maxDocSize: this.yhub.conf.server?.maxDocSize }, 'message dropped because of backpressure limit')
      this.closeWithError(1013, 'closing because of backpressure limit')
    }
  }

  /**
   * Send an empty awareness message whenever nothing was sent for `server.wsKeepAliveInterval` ms
   * (see the option). Armed after the initial sync; re-arms itself until `destroy`.
   */
  keepAlive () {
    const interval = this.yhub.conf.server?.wsKeepAliveInterval
    // a backpressure close in `sendData` destroys this user from within the timer callback
    if (interval == null || this.isDestroyed) return
    this.keepAliveTimeout = setTimeout(() => {
      if (time.getUnixTime() - this.lastSentAt >= interval) this.sendData(protocol.awarenessKeepAliveMessage)
      this.keepAlive()
    }, this.lastSentAt + interval - time.getUnixTime())
  }

  /**
   * Re-evaluate this connection's permissions via the auth plugin (see `YHub.recheckAuth`) and
   * compare the leaves the socket consumes: the `ydoc` mask, the `awareness` mask, the effective
   * `ws` endpoint mask, and - for `gc=false` connections - whether full history is still granted
   * (the nongc doc *is* the full history). Any difference disconnects, downgrades and upgrades
   * alike - the client reconnects, re-authenticates, and resyncs at its new access level
   * (updating the gates in place would silently drop a downgraded client's updates and diverge
   * it from the server). REST-only facets (`delete`, `history.rollback`/`prune`/`version`/`publish`, the other
   * `endpoint` entries) never bounce a live connection. Fails closed: an auth plugin error also
   * disconnects, but with the transient code 1013 instead of 4401 - the client keeps
   * reconnecting and is re-checked at upgrade, so it recovers once the auth backend does. So does
   * an answer that takes longer than the plugin's timeout (see `createAuthPlugin`).
   */
  async recheckAuth () {
    try {
      const [{ permissions: p }] = await this.yhub.auth.getDocumentPermissions([this.docRef], this.authInfo)
      if (this.isDestroyed) return
      const cur = this.permissions
      if (p === null || p.ydoc !== cur.ydoc || p.awareness !== cur.awareness || endpointPermission(p, 'ws') !== endpointPermission(cur, 'ws') || (!this.gc && !(p.history !== false && p.history.from === 0))) {
        this.log.info({ ydoc: p?.ydoc, awareness: p?.awareness, ws: p && endpointPermission(p, 'ws') }, 'permissions changed, disconnecting')
        this.close(wsCloseAuthRevoked, 'permission revoked')
      } else {
        this.permissions = p
      }
    } catch (err) {
      this.log.warn({ err }, 'auth recheck failed, disconnecting')
      this.close(1013, 'auth recheck failed')
    }
  }

  /**
   * @param {number} code
   * @param {string} message
   */
  close (code, message) {
    if (!this.isClosed) {
      this.ws?.end(code, message)
      this.isClosed = true
    }
    this.destroy()
  }

  /**
   * Disconnect because the document was deleted. Drops `awarenessId` first: `destroy` would
   * otherwise announce this client's awareness departure, to a document whose connections are all
   * closed like this one.
   */
  closeDocDeleted () {
    this.awarenessId = null
    this.close(wsCloseDocDeleted, 'document deleted')
  }

  /**
   * @param {number} code
   * @param {string} message
   */
  closeWithError (code, message) {
    this.log.error({ code, message }, 'closing connection with error')
    this.close(code, message)
  }

  destroy () {
    if (!this.isDestroyed) {
      this.isDestroyed = true
      this.keepAliveTimeout !== null && clearTimeout(this.keepAliveTimeout)
      this.yhub.stream.unsubscribe(this.docRef, this)
      this.awarenessId !== null && removeAwareness(this.yhub.stream, this.docRef, this.awarenessId).catch(err => {
        this.log.error({ err }, 'error removing awareness from redis')
      })
      if (this.presence !== null) {
        // what a failed call leaves behind expires, or is the worker's
        writePresence(this.yhub.stream, this.docRef, [], [this.presence]).catch(err => {
          this.log.error({ err }, 'error removing presence from redis')
        })
        this.presence = null
      }
      if (!this.isClosed) {
        this.ws?.close()
      }
    }
  }
}

/**
 * Answer the client's sync step 1 (its state vector `clientSv`): send a connection that may
 * write our own sync step 1, then the part of the document the client lacks as sync step 2 and
 * the clients that are present, then follow the document from the clocks that were read.
 *
 * Step 1 goes first, so the client answers it before it applied our step 2: a client without
 * state answers with an empty update. A client that already holds the document still re-sends
 * every delete it knows - a state vector can't describe deletes - so the deletes we had
 * already accepted are kept in `syncContentIds` until that answer arrives and are not appended
 * again (see the sync message handler). The client's updates are accepted only from that answer
 * on (`WSUser.syncStep2Received`): our step 1 is sent once the checks below passed.
 *
 * @param {WSUser} user
 * @param {Uint8Array<ArrayBuffer>} clientSv
 */
const initialSync = async (user, clientSv) => {
  try {
    const mayUpdate = user.mayUpdate
    const doctable = await user.yhub.getDoc(user.docRef, { gc: user.gc, nongc: !user.gc, awareness: user.permissions.awareness[1] === 'r', contentids: mayUpdate }, { gcOnMerge: false })
    // also the upgrade-time check: a reconnecting client is refused here, and so is one whose
    // document was deleted between the upgrade and this initial sync - a window the stream
    // cannot cover, because `lastReceivedClock` is only set below
    if (doctable.tombstone != null) {
      user.log.info('document deleted, refusing to sync')
      user.closeDocDeleted()
      return
    }
    const ydoc = doctable.gcDoc || doctable.nongcDoc || Y.encodeStateAsUpdate(new Y.Doc())
    const { diff, sv } = await user.yhub.computePool.computeSyncSteps(ydoc, clientSv, mayUpdate, { docRef: user.docRef })
    // the initial `lastReceivedClock` (below) is past any pending auth:check entry, so a
    // check added between the upgrade's auth check and the stream read above would be
    // silently consumed - re-check once here instead. `forceDisconnect` entries are
    // deliberately replayed as a plain re-check: kicking on replay would loop a
    // legitimately re-authorized user until the entry ages out of the stream.
    // The stream keeps those entries only for `redis.minMessageLifetime`, so a late initial
    // sync - a client that sent its sync step 1 late, or a slow document load - re-checks
    // unconditionally: the entries it missed may be trimmed already. Late is a third of it after
    // the websocket was created; the margin covers a check issued while the upgrade was still
    // being authorized.
    if (time.getUnixTime() - user.createdAt > user.yhub.stream.minMessageLifetime / 3 || doctable.authChecks.some(m => m.users == null || m.users.some(u => matchesAuthInfo(u, user.authInfo)))) {
      await user.recheckAuth()
    }
    if (user.isClosed) return
    // the content ids hold every id the server ever accepted - gc'd and pruned content too
    user.syncContentIds = doctable.contentids
    user.ws?.cork(() => {
      if (sv !== null) {
        user.sendData(protocol.encodeSyncStep1(sv))
        user.syncStep = WSUser.syncStep1Sent
      }
      user.sendData(protocol.encodeSyncStep2(diff))
      user.log.debug('sent syncstep2 to client')
      const aw = doctable.awareness
      if (aw != null && aw.byteLength > 3) {
        user.sendData(aw)
      }
    })
    // a backpressure close in `sendData` above destroyed the user already - subscribing it now
    // would leak it: `destroy` unsubscribed before there was anything to unsubscribe
    if (user.isDestroyed) return
    user.lastReceivedClock = doctable.streamClock
    user.awarenessClock = doctable.awarenessClock
    user.yhub.stream.subscribe(user.docRef, user)
    user.keepAlive()
  } catch (err) {
    if (isComputeQueueFull(err)) {
      // overload, not a failure - the pool logged it already
      user.close(1013, 'compute queue full')
    } else {
      user.log.error({ err }, 'failed to sync initial document')
      user.closeWithError(1011, 'Internal error')
    }
  }
}

/**
 * @param {YHubServer} server
 * @param {string} prefix
 * @param {import('./cors.js').ResolvedCors|null} cors
 */
const registerWebsocketServer = (server, prefix, cors) => {
  const { yhub, uwsApp: app } = server
  const maxDocSize = s.$number.cast(yhub.conf.server?.maxDocSize)
  app.ws(`/${prefix}/ws/v1/:org/:docid`, /** @type {uws.WebSocketBehavior<{ user: WSUser }>} */ ({
    compression: uws.DISABLED,
    maxPayloadLength: maxDocSize,
    maxBackpressure: math.round(maxDocSize * 1.2),
    closeOnBackpressureLimit: true,
    idleTimeout: 120,
    sendPingsAutomatically: true,
    upgrade: async (res, req, context) => {
      const url = req.getUrl()
      const origin = req.getHeader('origin')
      const host = req.getHeader('host')
      const secFetchSite = req.getHeader('sec-fetch-site')
      const headerWsKey = req.getHeader('sec-websocket-key')
      const headerWsProtocol = req.getHeader('sec-websocket-protocol')
      const headerWsExtensions = req.getHeader('sec-websocket-extensions')
      let aborted = false
      res.onAborted(() => {
        log.debug({ url }, 'upgrading client aborted')
        aborted = true
      })
      // denials are thrown as branded apiErrors and written by the catch below - `extra` carries
      // the log context, since an upgrade denial has no body to serialize it into
      try {
        // browsers don't enforce cors on websockets - any page may open one - so the origin is
        // checked here explicitly: cross-origin is denied unless cors allows it, same-origin
        // passes (see originAllowed). Clients that send no `Origin` (node, server-to-server)
        // are never restricted; the auth plugin gates those.
        if (!originAllowed(cors, origin, host, secFetchSite)) throw apiError(403, 'origin not allowed', { origin, host })
        const docRef = reqToDocRef(req)
        const gc = req.getQuery('gc') !== 'false' // default to true unless explicitly set to 'false'
        // presence lists the connection unless it asks not to be listed
        const listed = req.getQuery('presence') !== 'false'
        const customAttributions = parseCustomAttributionsParam(req.getQuery('customAttributions'))
        const { authInfo, permissions } = await resolvePermissions(yhub, req, 'document', docRef)
        const userid = authInfo?.userid ?? null
        // the websocket route is the endpoint named `ws`: its `r` opens the socket, its `u`
        // (with ydoc `u`) admits doc updates - see the `message` handler
        if (permissions === null || permissions.ydoc[1] !== 'r' || endpointPermission(permissions, 'ws')[1] !== 'r') throw apiError(403, 'insufficient access', { userid })
        // attributions carry the userid: an anonymous caller may hold the write but cannot use
        // it, and a socket that could never write is refused up front - authenticate, then reconnect
        if (authInfo == null && permissions.ydoc[2] === 'u' && endpointPermission(permissions, 'ws')[2] === 'u') throw apiError(401, 'unauthenticated')
        // the nongc doc *is* the full history - a bounded history ray is unenforceable on it, so
        // gc=false demands the full ray explicitly rather than silently downgrading to gc=true
        if (!gc && !(permissions.history !== false && permissions.history.from === 0)) throw apiError(403, 'gc=false requires full history access', { userid })
        if (aborted) return
        res.cork(() => {
          res.upgrade(
            { user: new WSUser(yhub, null, docRef, permissions, authInfo, gc, customAttributions, listed) },
            headerWsKey,
            headerWsProtocol,
            headerWsExtensions,
            context
          )
        })
      } catch (err) {
        if (aborted) return
        if (isApiError(err)) {
          log.info({ url, status: err.status, reason: err.message, ...err.extra }, 'ws upgrade denied')
          res.cork(() => {
            res.writeStatus(statusLine(err.status)).end(err.message)
          })
        } else {
          log.error({ url, err }, 'ws upgrade failed')
          res.cork(() => {
            res.writeStatus('500 Internal Server Error').end('Internal Server Error')
          })
        }
      }
    },
    open: (ws) => {
      const user = ws.getUserData().user
      user.ws = ws
      server.users.add(user)
      user.log.info({ ip: Buffer.from(ws.getRemoteAddressAsText()).toString() }, 'client connected')
      // the upgrade was still being authorized when the server started shutting down. Otherwise
      // the initial sync waits for the client's sync step 1 - see `initialSync`.
      if (server.isDestroyed) {
        user.close(wsCloseDraining, 'server shutting down')
      } else if (user.listed) {
        user.presence = encodeConnection(/** @type {string} */ (user.userid), `${processId}-${user.id}`)
        // what a failed call does not add, the next heartbeat adds
        writePresence(yhub.stream, user.docRef, [user.presence], []).catch(err => {
          user.log.error({ err }, 'error adding presence to redis')
        })
      }
    },
    message: (ws, messageBuffer) => {
      const user = ws.getUserData().user
      /**
       * @param {any} err
       */
      const handleErr = err => {
        user.log.error({ err }, 'error processing client message')
        user.closeWithError(1011, 'Internal error')
      }
      try {
        // It is important to copy the data here
        const message = Buffer.from(messageBuffer.slice(0, messageBuffer.byteLength))
        const decoder = decoding.createDecoder(message)
        switch (decoding.readVarUint(decoder)) {
          case 0: { // sync message
            const syncMessageType = decoding.readVarUint(decoder)
            if (syncMessageType === protocol.messageSyncStep1) {
              // the client's state vector starts the initial sync. Later ones (y-websocket's
              // `resyncInterval`) are ignored: the stream relays every update to the client.
              if (user.syncStep === WSUser.syncStepNone) {
                const clientSv = /** @type {Uint8Array<ArrayBuffer>} */ (decoding.readVarUint8Array(decoder))
                // a state vector takes a few bytes per client - a huge one would only burn the
                // cpu that decodes it
                if (clientSv.byteLength >= maxDocSize / 10) {
                  user.log.warn({ size: clientSv.byteLength }, 'state vector too large, closing')
                  user.close(1009, 'state vector too large')
                  return
                }
                user.syncStep = WSUser.syncStep1Received
                initialSync(user, clientSv)
              }
              break
            }
            // silently dropped without update access on both the data (ydoc `u`) and the route
            // (endpoint `ws` `u`) - same treatment as the old blanket gate
            if (!user.mayUpdate) return
            if (syncMessageType === protocol.messageSyncUpdate || syncMessageType === protocol.messageSyncStep2) {
              /**
               * @type {Uint8Array<ArrayBuffer>|null}
               */
              let syncContentIds = null
              // updates are accepted only from the client's answer to our sync step 1 on: before it,
              // the initial sync hadn't checked the document's deletion and the permissions, nor
              // subscribed to the stream. A dropped update isn't lost - our sync step 1 predates
              // it, so the answer carries it.
              if (user.syncStep < WSUser.syncStep2Received) {
                if (user.syncStep !== WSUser.syncStep1Sent || syncMessageType !== protocol.messageSyncStep2) return
                // released before the size check: a client without state answers with an empty update
                user.syncStep = WSUser.syncStep2Received
                syncContentIds = user.syncContentIds
                user.syncContentIds = null
              }
              const update = decoding.readVarUint8Array(decoder)
              if (update.byteLength > 3) {
                let contentids = Y.createContentIdsFromUpdate(update)
                // the answer re-sends every delete the client knows - only those we hadn't
                // accepted yet are its own
                if (syncContentIds !== null) contentids = Y.createContentIds(contentids.inserts, Y.diffIdSet(contentids.deletes, Y.decodeContentIds(syncContentIds).deletes))
                if (contentids.inserts.isEmpty() && contentids.deletes.isEmpty()) return
                // an anonymous socket never holds ydoc `u` and ws `u` together (upgrade invariant,
                // kept by recheckAuth: a newly granted mask differs from the stored one and closes
                // the connection)
                const contentmap = createContentMap(contentids, /** @type {string} */ (user.userid), user.customAttributions)
                yhub.stream.addMessage(user.docRef, { type: 'ydoc:update:v1', contentmap, update }).catch(handleErr)
              }
            } else {
              user.log.warn({ syncMessageType }, 'unknown sync message type')
            }
            break
          }
          case 1: { // awareness message - read-only connections may broadcast presence when granted
            // ignored before the client's sync step 1
            if (user.syncStep === WSUser.syncStepNone || user.permissions.awareness[2] !== 'u') return
            const update = decoding.readVarUint8Array(decoder)
            const awDecoder = decoding.createDecoder(update)
            // an update of one entry is the client's own state: its id is what `destroy` removes
            if (user.awarenessId === null && decoding.readVarUint(awDecoder) === 1) user.awarenessId = decoding.readVarUint(awDecoder)
            // every state is stamped with the connection's userid - null for an anonymous one
            writeAwareness(yhub.stream, user.docRef, update, user.userid).catch(handleErr)
            break
          }
        }
      } catch (err) {
        handleErr(err)
      }
    },
    close: (ws, code, message) => {
      const user = ws.getUserData().user
      server.users.delete(user)
      user.isClosed = true
      user.log.info({ code, message: Buffer.from(message).toString() }, 'client connection closed')
      user.destroy()
    }
  }))
}
