import * as Y from '@y/y'
import * as env from 'lib0/environment'
import { WebSocket } from 'ws'
import { WebsocketProvider } from '@y/websocket'
import * as t from 'lib0/testing' // eslint-disable-line
import * as promise from 'lib0/promise'
import * as s from 'lib0/schema'
import { createYHub, createAuthPlugin, apiError, createApiEndpoint, encodedAny, logger } from '@y/hub'
import * as buffer from 'lib0/buffer'
import * as number from 'lib0/number'
import { S3PersistenceV1 } from '@y/hub/plugins/s3'
import { redisFromEnv, redisCredentials, postgresFromEnv, withDatabase, s3ClientConfFromEnv, logLevelFromEnv } from '../bin/env-conf.js'
import postgres from 'postgres'
import { createClient } from 'redis'
import * as object from 'lib0/object'
import * as keys from '../src/redis/keys.js'
import { group as taskGroup } from '../src/redis/org-tasks.js'
import { createBranchPermissions, createOrgPermissions, createGlobalPermissions } from '../src/permissions.js'
import * as protocol from '../src/protocol.js'

logger.level = logLevelFromEnv()

// Clean up test data. Nothing here creates the schema - the databases are expected to be
// initialized with `npm run dev:up`, exactly like a deployment. The tombstone table matters
// as much as the document table: document ids are deterministic per test, so a tombstone left behind
// by one run would 404 that docid on every later run, restarts included.
const pg = postgresFromEnv()
/**
 * The suite's postgres: a database of its own, `TEST_POSTGRES_DATABASE`, on the server of
 * `YHUB_POSTGRES_*` - the suite never touches the dev data.
 */
export const postgresUrl = withDatabase(pg.url, env.ensureConf('test-postgres-database'))
export const postgresOptions = pg.options

/**
 * The `YHUB_POSTGRES_*` variables of a `bin/` process that uses the suite's database. The url
 * carries no credentials - `postgresFromEnv` took them out - so they are given as parts, also
 * when the suite's own environment has them in its url.
 */
export const postgresEnv = () => ({
  YHUB_POSTGRES_URL: postgresUrl,
  YHUB_POSTGRES_USERNAME: postgresOptions.username ?? '',
  YHUB_POSTGRES_PASSWORD: postgresOptions.password?.() ?? ''
})

const sql = postgres(postgresUrl, postgresOptions)
for (const table of ['yhub_ydoc_v1', 'yhub_ydoc_tombstones_v1', 'yhub_ydoc_versions_v1']) {
  await sql`DELETE from ${sql(table)}`
}

const yhubPort = number.parseInt(env.getConf('test-port') || '20000')
/**
 * The ports of the suite's servers: `TEST_PORT`, where the shared hub listens, and the ones
 * after it. `scripts/dev-env.js` gives every worktree that many (`testPorts` there).
 */
const testPorts = 32

/**
 * The redis mode the suite runs against: a single node, a redis cluster (`npm run test:cluster`),
 * or a master that sentinels watch (`npm run test:sentinel`).
 *
 * @type {'standalone'|'cluster'|'sentinel'}
 */
export const mode = env.getConf('test-cluster') === 'true' ? 'cluster' : (env.getConf('test-sentinel') === 'true' ? 'sentinel' : 'standalone')

/**
 * The passwords that compose.yaml gives the redis nodes of the cluster and of the sentinels'
 * master, and the one of the sentinels themselves.
 */
const nodePassword = 'yhub-dev'
const sentinelPassword = 'yhub-dev-sentinel'

const redis = mode === 'standalone'
  ? redisFromEnv()
  : { url: `redis://localhost:${env.ensureConf(mode === 'cluster' ? 'test-redis-cluster-port-0' : 'test-redis-sentinel-port-2')}`, clientOptions: { credentialsProvider: redisCredentials(undefined, nodePassword) } }

/**
 * The redis the suite runs against: `YHUB_REDIS_*`, or what `npm run dev:up -- --cluster` and
 * `-- --sentinel` start - a node of the cluster, a sentinel. Without credentials: they are in
 * `redisClientOptions`.
 */
export const redisUrl = /** @type {string} */ (redis.url)
export const redisClientOptions = redis.clientOptions

/**
 * `redisUrl` with another port: an address of the same host.
 *
 * @param {number} port
 */
export const redisUrlWithPort = port => {
  const url = new URL(redisUrl)
  url.port = port.toString()
  return url.toString()
}

/**
 * The name of the master in the configuration of the suite's sentinels (see compose.yaml).
 */
export const sentinelName = 'yhub'

/**
 * The `YHUB_REDIS_*` variables of a `bin/` process that uses the suite's redis. The url names the
 * port: an inherited `YHUB_REDIS_PORT` would name the standalone node.
 */
export const redisEnv = {
  YHUB_REDIS_URL: redisUrl,
  YHUB_REDIS_PORT: '',
  YHUB_REDIS_MODE: mode,
  ...(mode === 'standalone' ? {} : { YHUB_REDIS_PASSWORD: nodePassword }),
  ...(mode === 'sentinel' ? { YHUB_REDIS_SENTINEL_NAME: sentinelName, YHUB_REDIS_SENTINEL_PASSWORD: sentinelPassword } : {})
}

/**
 * Port for an additional test hub. Every test that spins up its own hub must use a distinct
 * `n`. It throws for an `n` outside the suite's ports: that port is another worktree's, and uws
 * binds a port that is taken without an error.
 *
 * @param {number} n - 1 to 31, or 0 for the port of the shared hub
 */
export const testHubPort = n => {
  if (!(n >= 0 && n < testPorts)) throw new Error(`testHubPort(${n}): the suite has the ports 0 to ${testPorts - 1}`)
  return yhubPort + n
}

/**
 * Side channel for the custom api test endpoints defined below.
 *
 * @type {{ slowAborted: boolean|null }}
 */
export const apiTestState = { slowAborted: null }

/**
 * Custom api endpoints served by the shared test hub (see customApi.tests.js).
 *
 * @type {Array<import('../src/types.js').ApiEndpoint>}
 */
const testApiSpecs = [
  {
    name: 'echo',
    get: { handler: async req => ({ org: req.org, docid: req.docid, branch: req.branch, docRef: req.docRef, q: req.query.q, userid: req.authInfo?.userid ?? null, header: req.headers['x-echo'] ?? null }) },
    post: { handler: async req => ({ received: await req.any(), rawLen: (await req.bytes()).byteLength }) },
    put: { handler: async () => 'hello' },
    patch: { handler: async () => new Uint8Array([1, 2, 3]) },
    delete: { handler: async () => undefined }
  },
  { name: 'echo', version: 'v2', get: { handler: async () => ({ v: 2 }) } },
  // item route sharing the collection's name - routes differ in url depth
  { name: 'echo', path: '/:commentId', get: { handler: async req => ({ commentId: req.params.commentId, docid: req.docid }) } },
  {
    name: 'docs',
    scope: 'org',
    get: {
      handler: async req => {
        // @ts-expect-error docRef is null in org scope - regression guard for the scope-typed request
        req.docRef?.docid // eslint-disable-line no-unused-expressions
        return { org: req.org, docRef: req.docRef, docid: req.docid }
      }
    }
  },
  { name: 'stats', scope: 'global', get: { handler: async req => ({ ok: true, org: req.org }) } },
  { name: 'resp', get: { handler: async () => new Response('{"a":1}', { status: 201, headers: { 'content-type': 'application/json', 'x-test': 'yes' } }) } },
  {
    name: 'fail',
    get: { handler: async () => { throw apiError(404, 'nope', { code: 'not-found' }) } },
    post: { handler: async () => { throw new Error('boom') } },
    // a foreign error carrying a numeric `status` must not leak its message (only apiError does)
    put: { handler: async () => { throw Object.assign(new Error('secret-internal'), { status: 502 }) } }
  },
  // defined via the typing helper: doc scope by default, req.docRef is non-null - no casts needed
  createApiEndpoint('getdoc', {
    get: {
      handler: async req => {
        const { gcDoc } = await req.yhub.getDoc(req.docRef, { gc: true }, { gcOnMerge: false })
        return { doc: gcDoc }
      }
    }
  }),
  // per-method $query spec: values are coerced+validated, req.query is typed by the shape
  createApiEndpoint('typedq', {
    get: {
      $query: {
        limit: s.$number,
        active: s.$boolean.optional,
        mode: ['a', 'b'], // array = union of literals
        page: [1, 2],
        lit: 'x', // bare literal = s.$literal('x')
        mixed: s.$union(s.$number, s.$boolean).optional,
        // an attribute named after an Object.prototype member must still detect absence correctly
        toString: s.$string.optional
      },
      handler: async req => {
        // @ts-expect-error limit is a coerced number, not a string - regression guard for typed queries
        req.query.limit?.toUpperCase // eslint-disable-line no-unused-expressions
        // @ts-expect-error undeclared query attributes are not part of the typed query object
        req.query.undeclared // eslint-disable-line no-unused-expressions
        return { query: req.query, branch: req.branch, isNumber: typeof req.query.limit === 'number' }
      }
    },
    // no $query: this method's req.query is the untyped raw-string object
    post: { handler: async req => ({ raw: req.query }) }
  }),
  // per-method $body spec: the body is decoded by its content type (json or lib0-any),
  // coerced+validated, req.body is typed by the shape
  createApiEndpoint('typedb', {
    post: {
      $body: { data: s.$uint8Array, note: s.$string.optional },
      handler: async req => {
        // @ts-expect-error data is a coerced Uint8Array, not a string - regression guard for typed bodies
        req.body.data.toUpperCase // eslint-disable-line no-unused-expressions
        return { isU8: req.body.data instanceof Uint8Array, data: req.body.data, note: req.body.note ?? null }
      }
    },
    // no $body: this method's req.body is undefined, the raw accessors remain
    patch: { handler: async req => ({ bodyIsUndefined: req.body === undefined, received: await req.any() }) }
  }),
  // json response shaping: binary → base64, Date → epoch millis, undefined → null (key preserved)
  { name: 'jsonshape', get: { handler: async () => ({ bin: new Uint8Array([1, 2, 254]), buf: Buffer.from([4, 5]), when: new Date(1700000000000), big: 12345678901234567890n, missing: undefined, nested: { deep: new Uint8Array([9]) }, list: [new Uint8Array([7])] }) } },
  // pre-encoded lib0-any bytes: served as x-lib0any, transcoded to json on request
  { name: 'preenc', get: { handler: async () => encodedAny(buffer.encodeAny({ a: 1, bin: new Uint8Array([1, 2]) })) } },
  // a declared `branch` attribute constrains the requested branch - the server default 'main' is
  // validated when ?branch is omitted
  createApiEndpoint('branched', {
    get: {
      $query: { branch: [s.$literal('main'), s.$literal('b2')] },
      handler: async req => ({ branch: req.branch, qbranch: req.query.branch })
    }
  }),
  {
    name: 'slow',
    get: {
      handler: async req => {
        await promise.wait(300)
        apiTestState.slowAborted = req.aborted
        return { ok: true }
      }
    }
  }
]

/**
 * The shared hub's grant on every document.
 *
 * @type {import('../src/permissions.js').DocumentPermissionsV1}
 */
const documentGrant = {
  type: 'permissions:document:v1',
  ydoc: 'crud',
  awareness: 'crud',
  history: { from: 0, rollback: true, prune: true, version: 'crud', publish: true },
  delete: ['soft', 'hard'],
  endpoint: { '*': 'crud' }
}
// ..and on every branch, org and the global scope
const branchGrant = createBranchPermissions({ endpoint: { '*': 'crud' } })
const orgGrant = createOrgPermissions({ endpoint: { '*': 'crud' } })
const globalGrant = createGlobalPermissions({ endpoint: { '*': 'crud' } })

export const yhub = await createYHub({
  redis: {
    url: redisUrl,
    clientOptions: redisClientOptions,
    ...(mode === 'sentinel' ? { mode, sentinelName, sentinelOptions: { sentinelClientOptions: { credentialsProvider: redisCredentials(undefined, sentinelPassword) } } } : { mode }),
    prefix: 'yhub:testing',
    minMessageLifetime: 3000
  },
  postgres: postgresUrl,
  postgresOptions,
  auth: createAuthPlugin({
    // pick a "unique" userid
    authenticate: async () => ({ userid: 'user1' }),
    // the suite's shared hub grants everything at every scope - restrictive behavior is
    // exercised on dedicated hubs (auth.tests.js, permissionsEnforcement.tests.js)
    getGlobalPermissions: async () => globalGrant,
    getOrgPermissions: async (_yhub, orgs) => orgs.map(resource => ({ resource, permissions: orgGrant })),
    getBranchPermissions: async (_yhub, branches) => branches.map(resource => ({ resource, permissions: branchGrant })),
    // the filters default to asking these getters
    getDocumentPermissions: async (_yhub, docRefs) => docRefs.map(resource => ({ resource, permissions: documentGrant }))
  }),
  persistence: [
    new S3PersistenceV1({
      bucket: env.ensureConf('test-s3-bucket'),
      client: s3ClientConfFromEnv(),
      // 'main' only, so the delete suite's branch tests exercise the inline-postgres fallback
      branches: ['main']
    })
  ],
  server: {
    port: yhubPort,
    // relies on the allowHeaders/maxAge defaults, so the suite exercises them
    cors: { origin: '*' },
    api: testApiSpecs
  },
  worker: {
    taskConcurrency: 500,
    taskDebounce: 1000
  }
})

// The probes below are how the tests look at redis: they are the only code in tests/ that spells
// a key of the task queue or of a document stream.

/**
 * Send a command to every redis node - the one node, every primary of the cluster, or the master
 * the sentinels name.
 *
 * @param {Array<string>} args
 * @return {Promise<Array<any>>}
 */
export const sendToEveryNode = async args => mode === 'sentinel'
  // the sentinel client's `sendCommand` first takes whether the command only reads
  ? [await /** @type {any} */ (yhub.stream.redis).sendCommand(false, args)]
  : promise.all((await yhub.stream.instance.primaries()).map(node => node.client.sendCommand(args)))

/**
 * Send a command to the sentinel that `redisUrl` names (`npm run test:sentinel`).
 *
 * @param {Array<string>} args
 * @return {Promise<any>}
 */
export const sendToSentinel = async args => {
  const { hostname, port } = new URL(redisUrl)
  const client = createClient({ socket: { host: hostname, port: number.parseInt(port) }, password: sentinelPassword })
  try {
    await client.connect()
    return await client.sendCommand(args)
  } finally {
    client.destroy()
  }
}

/**
 * Delete every key that matches `pattern`, one key per call.
 *
 * @param {string} pattern
 */
export const deleteKeys = async pattern => {
  const redis = yhub.stream.redis
  for await (const keys of redis.scanIterator({ MATCH: pattern, COUNT: 1000 })) {
    await promise.all(keys.map(key => redis.del(key)))
  }
}

/**
 * The redis key of `docRef`'s stream.
 *
 * @param {import('../src/types.js').DocRef} docRef
 * @param {import('../src/index.js').YHub} [hub]
 */
export const streamKey = (docRef, hub = yhub) => keys.encodeDocKey(docRef, hub.stream.prefix)

/**
 * The redis key of the quarantined stream `qid` of `docRef`.
 *
 * @param {import('../src/types.js').DocRef} docRef
 * @param {string} qid
 * @param {import('../src/index.js').YHub} [hub]
 */
export const quarantineKey = (docRef, qid, hub = yhub) => keys.encodeQuarantineKey(docRef, hub.stream.prefix, qid)

/**
 * The raw entries of `docRef`'s stream.
 *
 * @param {import('../src/types.js').DocRef} docRef
 * @param {import('../src/index.js').YHub} [hub]
 */
export const streamEntries = async (docRef, hub = yhub) => (await yhub.stream.redis.xRange(streamKey(docRef, hub), '-', '+')) ?? []

/**
 * Every entry of the task queue of `org`.
 *
 * @param {string} org
 * @param {import('../src/index.js').YHub} hub
 */
const queueEntries = async (org, hub) => (await yhub.stream.redis.xRange(keys.encodeTaskKey(org, hub.stream.prefix), '-', '+')) ?? []

/**
 * The entries of the task queue of `org`, without its presence task: an org has one for as long
 * as a websocket is open, and until the worker emptied its presence index.
 *
 * @param {string} [org]
 * @param {import('../src/index.js').YHub} [hub]
 */
export const taskEntries = async (org = defaultOrg, hub = yhub) => (await queueEntries(org, hub)).filter(e => e.message.presence == null)

/**
 * The presence tasks in the queue of `org`.
 *
 * @param {string} [org]
 * @param {import('../src/index.js').YHub} [hub]
 */
export const presenceTasks = async (org = defaultOrg, hub = yhub) => (await queueEntries(org, hub)).filter(e => e.message.presence != null)

/**
 * The id of the compact task of `docRef`, if it has one.
 *
 * @param {import('../src/types.js').DocRef} docRef
 * @param {import('../src/index.js').YHub} [hub]
 * @return {Promise<string|undefined>}
 */
export const findTask = async (docRef, hub = yhub) => (await taskEntries(docRef.org, hub)).find(e => e.message.compact === keys.encodeDocMember(docRef))?.id

/**
 * The pending entries of the task queue of `org`, without its presence task: who holds each
 * task, and for how long. None while the queue does not exist.
 *
 * @param {string} [org]
 * @param {import('../src/index.js').YHub} [hub]
 */
export const pendingTasks = async (org = defaultOrg, hub = yhub) => {
  const taskKey = keys.encodeTaskKey(org, hub.stream.prefix)
  if (await yhub.stream.redis.exists(taskKey) !== 1) return []
  const presence = new Set((await presenceTasks(org, hub)).map(e => e.id))
  return (await yhub.stream.redis.xPendingRange(taskKey, taskGroup, '-', '+', 100)).filter(p => !presence.has(p.id))
}

/**
 * Append a raw entry to the task queue of `org` and park it like a task: XADD only appends, the
 * XREADGROUP of the consumer `pending` is what puts an entry in the pending list - the only thing
 * a worker looks at. This is what the write script does for a real task.
 *
 * @param {{ [field: string]: string }} message
 * @param {string} [org]
 * @param {import('../src/index.js').YHub} [hub]
 */
export const parkTask = async (message, org = defaultOrg, hub = yhub) => {
  const redis = yhub.stream.redis
  const taskKey = keys.encodeTaskKey(org, hub.stream.prefix)
  // BUSYGROUP: the queue and its group exist
  await redis.xGroupCreate(taskKey, taskGroup, '0', { MKSTREAM: true }).catch(() => {})
  await redis.xAdd(taskKey, '*', message)
  await redis.xReadGroup(taskGroup, 'pending', { key: taskKey, id: '>' }, { COUNT: 1 })
}

/**
 * A stream message that changes nothing: an auth check that matches no connection. Tests seed a
 * stream and its compact task with it.
 *
 * @type {import('../src/types.js').Message}
 */
export const nopMessage = { type: 'auth:check:v1', users: [], forceDisconnect: false }

/**
 * An update message that inserts `content` into the text of a fresh document.
 *
 * @param {string} content
 * @return {import('../src/types.js').Message}
 */
export const createUpdateMessage = content => {
  const ydoc = new Y.Doc()
  ydoc.get('text').insert(0, content)
  const update = Y.encodeStateAsUpdate(ydoc)
  const contentmap = Y.encodeContentMap(Y.createContentMapFromContentIds(
    Y.createContentIdsFromUpdate(update),
    [Y.createContentAttribute('insert', 'tester')],
    [Y.createContentAttribute('delete', 'tester')]
  ))
  return { type: 'ydoc:update:v1', update, contentmap }
}

// Start without documents, tasks and presence. The streams are deleted without their trim script,
// so their index members go too - and the queues with their presence tasks, so the presence
// indexes go as well. The org indexes stay: they keep the orgs of earlier runs.
for (const kind of ['doc', 'quarantine', 'doc_updated', 'task', 'compaction_disabled', 'presence', 'presence_docs']) {
  await deleteKeys(`${yhub.stream.prefix}:${kind}:{*`)
}
await yhub.stream.redis.del(yhub.stream.nextTaskKey)

/**
 * The streams of the suite live for 3 seconds, so that a test does not wait long for a trim. A
 * server needs 20, four of its ping intervals (see `Stream.pingInterval`). So the hubs of the
 * suite ping more often instead: a hub reads the interval when it opens its first subscription.
 */
export const pingInterval = 750
yhub.stream.pingInterval = pingInterval

/**
 * @param {Partial<import('../src/types.js').YHubConfig>} conf
 */
export const createTestHub = async conf => {
  const hub = await createYHub(object.assign({}, yhub.conf, { server: null, worker: null }, conf))
  hub.stream.pingInterval = pingInterval
  return hub
}

/**
 * @param {number} port
 */
export const wsUrlFromPort = port => `ws://localhost:${port}/api/ws/v1/${defaultOrg}`

export const defaultOrg = 'testOrg'
export const yhubHost = `localhost:${yhubPort}`
export const wsUrl = wsUrlFromPort(yhubPort)

/**
 * The sync step 1 of a client without state. The server starts the initial sync only once it
 * received the client's sync step 1, so a raw socket that expects one sends this on open.
 */
export const syncStep1 = protocol.encodeSyncStep1(Y.encodeStateVector(new Y.Doc()))

/**
 * @template {boolean} WaitForSync
 * @param {t.TestCase} tc
 * @param {object} params
 * @param {string} [params.docid]
 * @param {string|null} [params.branch] - `null` omits ?branch from the url entirely
 * @param {boolean} [params.gc]
 * @param {boolean} [params.syncAwareness]
 * @param {WaitForSync} [params.waitForSync]
 * @param {string} [params.wsUrl]
 * @param {{[K:string]:any}} [params.wsParams]
 * @return {WaitForSync extends true ? Promise<{ ydoc: Y.Doc, provider: WebsocketProvider }> : { ydoc: Y.Doc, provider: WebsocketProvider }}
 */
const createWsClient = (tc, { docid = 'index', branch = 'main', gc = true, syncAwareness = true, waitForSync, wsUrl: _wsUrl = wsUrl, wsParams = {} } = {}) => {
  const testPrefix = tc.testName
  const guid = testPrefix + '-' + docid
  const ydoc = new Y.Doc({ gc, guid })
  const WsPolyfill = /** @type {any} */ (class extends WebSocket {
    /**
     * @param {string} url
     * @param {string|string[]} [protocols]
     */
    constructor (url, protocols) {
      super(url, protocols, { maxPayload: 500 * 1024 * 1024 })
    }
  })
  const provider = new WebsocketProvider(_wsUrl, guid, ydoc, { WebSocketPolyfill: WsPolyfill, socketTimeout: 1000_000, disableBc: true, params: { ...(branch == null ? {} : { branch }), gc: gc.toString(), ...wsParams } })
  previousClients.push(ydoc)
  previousClients.push(provider)
  previousClients.push(provider.awareness)
  // @todo this should be part of @y/websocket
  provider.once('sync', () => {
    ydoc.emit('sync', [true, ydoc])
  })
  if (!syncAwareness) {
    provider.awareness.destroy()
  }
  if (waitForSync) {
    // a client that never syncs (e.g. refused, and reconnecting forever) fails the test instead
    // of hanging the suite
    return /** @type {WaitForSync extends true ? Promise<{ ydoc: Y.Doc, provider: WebsocketProvider }> : { ydoc: Y.Doc, provider: WebsocketProvider }} */ (promise.create((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('failed to sync')), 60_000)
      ydoc.whenSynced.then(() => {
        clearTimeout(timeout)
        resolve({ ydoc, provider })
      })
    }))
  }
  return /** @type {WaitForSync extends true ? Promise<{ ydoc: Y.Doc, provider: WebsocketProvider }> : { ydoc: Y.Doc, provider: WebsocketProvider }} */ ({ ydoc, provider })
}

/**
 * @type {Array<{destroy: () => any}>}
 */
const previousClients = []

export const cleanPreviousClients = () => {
  previousClients.forEach(client => client.destroy())
  previousClients.length = 0
}

/**
 * @param {t.TestCase} tc
 */
export const createTestCase = async tc => {
  const defaultDocRef = { org: defaultOrg, docid: tc.testName + '-index', branch: 'main' }
  cleanPreviousClients()
  await waitTasksProcessed(yhub)
  return {
    // this must match with the default values in createWsClient
    defaultDocRef,
    defaultStream: streamKey(defaultDocRef),
    yhub,
    org: defaultOrg,
    /**
     * @template {boolean} [WaitForSync=false]
     * @param {object} [params]
     * @param {string} [params.docid]
     * @param {string|null} [params.branch] - `null` omits ?branch from the url entirely
     * @param {boolean} [params.gc]
     * @param {boolean} [params.syncAwareness]
     * @param {WaitForSync} [params.waitForSync]
     * @param {string} [params.wsUrl]
     * @param {{[K:string]:any}} [params.wsParams]
     * @return {WaitForSync extends true ? Promise<{ ydoc: Y.Doc, provider: WebsocketProvider }> : { ydoc: Y.Doc, provider: WebsocketProvider }}
     */
    createWsClient: (params) => createWsClient(tc, params)
  }
}

/**
 * @param {Y.Doc} ydoc1
 * @param {Y.Doc} ydoc2
 */
export const waitDocsSynced = (ydoc1, ydoc2) => {
  console.info('waiting for docs to sync...')
  return promise.until(100_000, () => {
    const cids1 = Y.createContentIdsFromDoc(ydoc1, true)
    const cids2 = Y.createContentIdsFromDoc(ydoc2, true)
    const diff = Y.excludeContentIds(cids1, cids2)
    const isSynced = diff.deletes.isEmpty() && diff.inserts.isEmpty()
    isSynced && console.info('docs sycned!')
    return isSynced
  }).catch(err => {
    console.info('prematurely cancelled waiting for sync', err)
    promise.resolve(err)
  })
}

/**
 * @param {import('../src/index.js').YHub} yhub
 */
export const waitTasksProcessed = async yhub => {
  await t.groupAsync('waiting for all tasks to be processed', () => promise.untilAsync(async () => {
    const [pendingTasksSize, activeStreams] = await promise.all([yhub.stream.getPendingTasksSize(), yhub.stream.getActiveStreams().then(as => as.length)])
    console.log({ pendingTasksSize, activeStreams })
    if (pendingTasksSize > 0) {
      await promise.wait(1000)
    }
    return pendingTasksSize === 0 && activeStreams === 0
  }, (yhub.conf.redis.minMessageLifetime ?? 10000) * 50))
  // Drop the params-keyed activity/changeset response cache (see `cachedGet` in src/stream.js). That
  // cache is not doc-version-aware, so a same-query read before and after a mutation shares a key and
  // could otherwise be served the stale pre-mutation result within `cacheTtl` (e.g. testPruneHistory).
  // Tests treat "all tasks processed" as "fully consistent view", so evict here rather than disable the
  // cache (which would only be an EX:0 error) in production config.
  await deleteKeys(`${yhub.stream.prefix}:cache:*`)
}
