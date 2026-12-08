/**
 * The redis yhub talks to: a single node, a cluster, or a master that sentinels watch
 * (`redis.mode`). This module is the only one that knows which. It builds a `RedisInstance` for
 * the mode, and everything else works on that.
 */

import * as redis from 'redis'
import * as array from 'lib0/array'
import * as error from 'lib0/error'
import * as math from 'lib0/math'
import * as promise from 'lib0/promise'
import { logger } from '../logger.js'
import { createPubSub } from './pubsub.js'
import { createManagedPubSub } from './pubsub-managed.js'

const log = logger.child({ module: 'redis' })

/**
 * The urls of `redis.url`. A cluster and sentinels take several: the nodes, or the sentinels, to
 * ask first. The user, the password, the database and TLS are those of the first url.
 *
 * @param {import('../types.js').YHubConfig} config
 * @return {Array<string>}
 */
export const redisUrls = config => array.isArray(config.redis.url) ? config.redis.url : [config.redis.url]

/**
 * The options of every connection yhub opens: the user's `redis.clientOptions`, the url, RESP3,
 * and the socket defaults (connect timeout, reconnects) under the user's `redis.socket`.
 *
 * The handshake is `HELLO 3` with the credentials of the url or of `clientOptions`. A server that
 * refuses it hands its error to the reconnect strategy, and yhub exits, because trying again
 * cannot help:
 * - `NOAUTH`, `WRONGPASS`: redis asks for a password that yhub does not have, or refuses the one
 *   it has.
 * - `NOPROTO`, or `HELLO` is unknown: the server, or a proxy in front of it, does not speak
 *   RESP3, which yhub requires.
 *
 * yhub also exits when a node did not answer 1,000 attempts in a row, for its supervisor to start
 * it again - unless `keepTrying` says that the process is of use without that node.
 *
 * @param {import('../types.js').YHubConfig} config
 * @param {() => boolean} [keepTrying]
 * @return {redis.RedisClientOptions}
 */
export const clientOptions = (config, keepTrying = () => false) => {
  const options = config.redis.clientOptions ?? {}
  return /** @type {redis.RedisClientOptions} */ ({
    ...options,
    url: redisUrls(config)[0],
    RESP: 3,
    socket: {
      connectTimeout: 20000,
      /**
       * @param {number} retries
       * @param {Error} cause
       */
      reconnectStrategy: (retries, cause) => {
        if (cause instanceof redis.ErrorReply) {
          if (/^(NOAUTH|WRONGPASS)\b/.test(cause.message)) {
            log.fatal({ err: cause }, cause.message.startsWith('NOAUTH') ? 'redis asks for a password and yhub has none, closing yhub' : 'redis refused the user or the password yhub gave it, closing yhub')
            process.exit(1)
          }
          if (/^NOPROTO\b|unknown command\W+hello/i.test(cause.message)) {
            log.fatal({ err: cause }, 'redis does not speak RESP3, which yhub requires, closing yhub')
            process.exit(1)
          }
        }
        if (retries > 1000 && !keepTrying()) {
          log.fatal('Unable to connect to redis, max attempts reached, closing yhub')
          process.exit(1)
        }
        const delay = math.min(retries * 10, 3000)
        log.warn({ retries, delayMs: delay }, 'redis reconnecting')
        return delay
      },
      ...options.socket,
      ...config.redis.socket
    }
  })
}

/**
 * `options` with the url taken apart: the address it names, and what every connection needs -
 * credentials, database, TLS. A cluster client and a sentinel client take an address for the
 * first contact only, and open their connections with the options they are given besides.
 *
 * @param {redis.RedisClientOptions} options
 */
const splitOptions = options => {
  const { url, scripts, RESP, socket, ...rest } = /** @type {any} */ (redis.RedisClient.parseOptions({ ...options, socket: { ...options.socket } }))
  const { host, port, ...socketOptions } = socket
  return { address: /** @type {{ host: string, port?: number }} */ ({ host, port }), options: { ...rest, socket: socketOptions } }
}

/**
 * The address that each url of `redis.url` names: where a cluster client or a sentinel client
 * asks first, one after the other until one answers.
 *
 * @param {import('../types.js').YHubConfig} config
 * @param {redis.RedisClientOptions} options
 */
const seedAddresses = (config, options) => redisUrls(config).map(url => splitOptions({ ...options, url }).address)

/**
 * The redis of one mode: the client, where its primaries are, and how its subscriptions are
 * transported.
 *
 * @template {redis.RedisClientType<any, any, any, any, any>} Client
 */
export class RedisInstance {
  /**
   * @param {Client} client not connected yet
   */
  constructor (client) {
    /**
     * The client every module sends its commands through, with the scripts attached as methods
     * (https://github.com/redis/node-redis/#lua-scripts).
     *
     * On a cluster and with sentinels it is their client, typed as the client of a single node:
     * yhub uses only what all three offer - commands and scripts that name their keys, `multi`
     * (routed by its first key), `withTypeMapping` and `scanIterator`. Every key of a call lies
     * in one slot (see `keys.js`), so a cluster client routes each call by its first key.
     * `sendCommand` is not among them: the sentinel client's takes other arguments.
     */
    this.client = client
    client.on('error', /** @param {Error} err */ err => log.error({ err }, 'Redis client error'))
  }

  /**
   * The primaries that hold the keys. Each comes with a client that talks to that node only, and
   * an id that names it for as long as it lives. A single node is `node`, and so is the master
   * that sentinels watch: its client talks to whichever node is the master.
   *
   * @return {Promise<Array<{ id: string, client: Client }>>}
   */
  async primaries () {
    return [{ id: 'node', client: this.client }]
  }

  /**
   * The transport of the sharded subscriptions (see `pubsub.js`). It also reports when the
   * command path was replaced: a pull that failed with it is not repeated by itself.
   *
   * @param {import('./pubsub.js').PubSubHandlers} _handlers
   * @param {number} _pingInterval ms
   * @return {import('./pubsub.js').PubSub}
   */
  createPubSub (_handlers, _pingInterval) {
    return error.methodUnimplemented()
  }

  destroy () {
    // the sentinel client's `destroy` is async
    promise.resolve(this.client.destroy()).catch(/** @param {Error} err */ err => log.error({ err }, 'error closing the redis client'))
  }
}

/**
 * A single node. Its subscriptions have a connection of their own (`pubsub.js`): redis counts a
 * connection that holds a subscription as a pub/sub client, and closes it when more than 32 MB
 * of replies wait for it (`client-output-buffer-limit pubsub`). A pull can be larger.
 *
 * @template {redis.RedisClientType<any, any, any, any, any>} Client
 * @extends {RedisInstance<Client>}
 */
class StandaloneInstance extends RedisInstance {
  /**
   * @param {Client} client
   * @param {redis.RedisClientOptions} options the options of a further connection to the node
   */
  constructor (client, options) {
    super(client)
    this.options = options
  }

  /**
   * @param {import('./pubsub.js').PubSubHandlers} handlers
   * @param {number} pingInterval
   */
  createPubSub (handlers, pingInterval) {
    // the client is connected, so every `ready` from now on follows a reconnect
    this.client.on('ready', handlers.trouble)
    const pubsub = createPubSub(this.options, handlers, pingInterval)
    return {
      ...pubsub,
      destroy: () => {
        this.client.off('ready', handlers.trouble)
        pubsub.destroy()
      }
    }
  }
}

/**
 * A cluster. `redis.url` names one or more of its nodes. The client discovers the others from
 * the first of them that answers.
 *
 * The subscriptions are the cluster client's (proposals/document-stream.md §6.3): it holds one
 * pub/sub connection per primary, and a round pings each of them. The transport leans on the
 * `pubSub` field of `cluster.masters`, which is in the client's types and not in its
 * documentation.
 *
 * @template {redis.RedisClientType<any, any, any, any, any>} Client
 * @extends {RedisInstance<Client>}
 */
class ClusterInstance extends RedisInstance {
  /**
   * @param {Client} client
   */
  constructor (client) {
    super(client)
    this.cluster = /** @type {redis.RedisClusterType<any, any, any, any, any>} */ (/** @type {unknown} */ (client))
    this.cluster.on('sharded-channel-moved-error', /** @param {unknown} err @param {string} channel */ (err, channel) => log.error({ err, channel }, 'a sharded subscription could not be moved'))
  }

  async primaries () {
    return promise.all(this.cluster.masters.map(async master => ({ id: master.id, client: /** @type {Client} */ (/** @type {unknown} */ (await this.cluster.nodeClient(master))) })))
  }

  /**
   * @param {import('./pubsub.js').PubSubHandlers} handlers
   * @param {number} pingInterval
   */
  createPubSub (handlers, pingInterval) {
    // `node-ready` reports a connection that is new or back
    return createManagedPubSub(this.cluster, ['node-reconnecting', 'node-ready'], () => {
      const clients = this.cluster.masters.flatMap(master => master.pubSub == null ? [] : [master.pubSub.client])
      return clients.every(client => client.isReady) ? promise.all(clients.map(client => client.ping())) : null
    }, handlers, pingInterval)
  }
}

/**
 * A master that sentinels watch. `redis.url` names one or more sentinels. The client learns the
 * master and the other sentinels from the first of them that answers. Every command goes to the
 * master, unless
 * `sentinelOptions.replicaPoolSize` is set: yhub does not fully support that and warns about it
 * (`createRedis`).
 *
 * The subscriptions are the sentinel client's (proposals/document-stream.md §6.4). It keeps
 * their connection to itself, so a round pings the master through the command path instead.
 * That leaves two things unseen:
 * - the pub/sub connection alone breaks, and node-redis opens it again: what was published
 *   meanwhile is lost without a report,
 * - an answered round does not prove that the subscriptions are in place again. After a
 *   failover the client's `ready` does: it follows the new subscriptions.
 *
 * @template {redis.RedisClientType<any, any, any, any, any>} Client
 * @extends {RedisInstance<Client>}
 */
class SentinelInstance extends RedisInstance {
  /**
   * @param {import('./pubsub.js').PubSubHandlers} handlers
   * @param {number} pingInterval
   */
  createPubSub (handlers, pingInterval) {
    const sentinel = /** @type {redis.RedisSentinelType<any, any, any, any, any>} */ (/** @type {unknown} */ (this.client))
    // `reconnecting`: the master changed. `ready`: its connections and the subscriptions are in
    // place. `client-error`: a connection to the master or to a sentinel failed.
    return createManagedPubSub(sentinel, ['reconnecting', 'ready', 'client-error'], () => sentinel.isReady ? sentinel.ping() : null, handlers, pingInterval)
  }
}

/**
 * The redis instance of `config.redis.mode`, with `scripts` attached to its client as methods.
 * Not connected yet.
 *
 * @template {redis.RedisScripts} S
 * @param {import('../types.js').YHubConfig} config
 * @param {S} scripts
 */
export const createRedis = (config, scripts) => {
  // A cluster client that is connected goes on trying to reach a node: its other shards work
  // meanwhile, and the node's shard works again when the node is back. One that is not connected
  // yet works on no shard, and gives up like the client of a single node (redis/node-redis#3592:
  // it would not come up after a failover either).
  const options = clientOptions(config, () => config.redis.mode === 'cluster' && instance.client.isReady)
  // the user's scripts (`redis.clientOptions`) come along, ours win
  const userScripts = /** @type {{}} */ (options.scripts)
  const allScripts = { ...userScripts, ...scripts }
  const createSingle = () => redis.createClient({ ...options, scripts: allScripts })
  /**
   * @param {unknown} client
   */
  const asSingle = client => /** @type {ReturnType<typeof createSingle>} */ (client)
  /**
   * @type {RedisInstance<ReturnType<typeof createSingle>>}
   */
  let instance
  if (config.redis.mode === 'cluster') {
    const { options: defaults } = splitOptions(options)
    // the root nodes are used for the discovery only: what every connection needs is in `defaults`
    instance = new ClusterInstance(asSingle(redis.createCluster({ rootNodes: seedAddresses(config, options).map(socket => ({ socket })), defaults, RESP: 3, scripts: allScripts })))
  } else if (config.redis.mode === 'sentinel') {
    const { options: nodeClientOptions } = splitOptions(options)
    const sentinelOptions = config.redis.sentinelOptions ?? {}
    // node-redis then sends plain reads to the replicas, which can be behind what the master
    // just announced (proposals/document-stream.md §6.4)
    if ((sentinelOptions.replicaPoolSize ?? 0) > 0) log.warn({ replicaPoolSize: sentinelOptions.replicaPoolSize }, 'redis.sentinelOptions.replicaPoolSize is set: reading from replicas is not fully supported, see DEPLOYMENT.md (Redis Sentinel)')
    instance = new SentinelInstance(asSingle(redis.createSentinel({
      ...sentinelOptions,
      name: config.redis.sentinelName,
      sentinelRootNodes: [...seedAddresses(config, options).map(({ host, port }) => ({ host, port: port ?? 26379 })), ...(sentinelOptions.sentinelRootNodes ?? [])],
      nodeClientOptions,
      // The sentinels are reached like the nodes (TLS, timeouts), but without the nodes'
      // credentials. The client hears of a new master from one sentinel. The ping and the socket
      // timeout make it leave a sentinel that answers nothing, and ask another one.
      sentinelClientOptions: {
        pingInterval: 1000,
        ...sentinelOptions.sentinelClientOptions,
        socket: { ...nodeClientOptions.socket, socketTimeout: 3000, ...sentinelOptions.sentinelClientOptions?.socket }
      },
      RESP: 3,
      scripts: allScripts
    })))
  } else {
    instance = new StandaloneInstance(createSingle(), options)
  }
  return instance
}
