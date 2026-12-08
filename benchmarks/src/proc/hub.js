import { createYHub, logger } from '../../../src/index.js'
import { S3PersistenceV1 } from '../../../src/plugins/s3.js'
import { createAuthPlugin } from '../../../src/auth.js'
import { createChildMetrics, createS3Counters, countS3Ops } from '../metrics.js'
import { redisFromEnv, postgresFromEnv, s3ClientConfFromEnv } from '../../../bin/env-conf.js'

/**
 * Child process running one y/hub role.
 *
 * Server and worker are separate processes so that memory and CPU are
 * attributable per role — a single in-process hub would report one RSS number
 * covering both, and the multi-pod benchmarks (Y4.4, Y6.5) would be impossible.
 * The role is decided purely by config: `worker: null` makes `startWorker()`
 * return immediately, `server: null` skips the websocket server.
 *
 * Settings arrive as JSON in argv[2]. Everything else is IPC:
 *   parent -> child   { t: 'mark' } | { t: 'collect' } | { t: 'running' } | { t: 'retained' } | { t: 'stop' }
 *   child  -> parent  { t: 'ready' } | { t: 'marked' } | { t: 'metrics', data } | { t: 'running', tasks } | { t: 'retained', data }
 */

const settings = JSON.parse(process.argv[2])

const MB = 1024 * 1024

/**
 * Every benchmark user's grant on every document.
 *
 * @type {import('../../../src/permissions.js').DocumentPermissionsV1}
 */
const documentGrant = { type: 'permissions:document:v1', ydoc: 'cru-', awareness: '-ru-', history: { from: 0 }, endpoint: { '*': 'crud' } }

logger.level = process.env.BENCH_DEBUG ? 'debug' : 'silent'

const s3 = createS3Counters()
// the connections come from the environment this process inherited, not from its argv
const persistence = countS3Ops(new S3PersistenceV1({ ...settings.dbs.s3, client: s3ClientConfFromEnv() }), s3)
const redis = redisFromEnv()
const pg = postgresFromEnv()

/**
 * `compacted`: the task persisted the document. One that did not only trimmed its stream.
 *
 * @type {Array<{ durationMs: number, error: boolean, compacted: boolean }>}
 */
const tasks = []
/**
 * The tasks that are running, by document: whether the task has persisted it yet.
 *
 * @type {Map<string, boolean>}
 */
const running = new Map()
/**
 * @param {{ org: string, docid: string, branch: string }} docRef
 */
const docKey = docRef => `${docRef.org}/${docRef.docid}/${docRef.branch}`
/** @type {Array<{ gcBytes: number, nongcBytes: number, contentmapBytes: number }>} */
const compactions = []

const yhub = await createYHub({
  redis: {
    url: /** @type {string} */ (redis.url),
    clientOptions: redis.clientOptions,
    prefix: settings.dbs.redisPrefix,
    cacheTtl: settings.hub.cacheTtl
  },
  postgres: pg.url,
  postgresOptions: pg.options,
  persistence: [persistence],
  computePool: { maxThreads: settings.hub.computePoolSize ?? undefined },
  auth: createAuthPlugin({
    authenticate: async () => ({ userid: 'bench' }),
    getDocumentPermissions: async (_yhub, docRefs) => docRefs.map(resource => ({ resource, permissions: documentGrant }))
  }),
  server: settings.role === 'server'
    ? {
        port: settings.port
      }
    : null,
  worker: settings.role === 'worker'
    ? {
        taskConcurrency: settings.hub.taskConcurrency,
        taskDebounce: settings.hub.taskDebounce,
        events: {
          // Sizes are reported as their own stream, without the docRef — every
          // benchmark that reads them compacts one document at a time.
          taskStart: e => { running.set(docKey(e.docRef), false) },
          docUpdate: d => {
            running.set(docKey(d.docRef), true)
            compactions.push({
              gcBytes: d.gcDoc?.byteLength ?? 0,
              nongcBytes: d.nongcDoc?.byteLength ?? 0,
              contentmapBytes: d.contentmap?.byteLength ?? 0
            })
          },
          taskComplete: e => {
            tasks.push({ durationMs: e.duration, error: e.error != null, compacted: running.get(docKey(e.docRef)) === true })
            running.delete(docKey(e.docRef))
          }
        }
      }
    : null
})

const metrics = createChildMetrics({
  intervalMs: settings.sampleIntervalMs,
  queueDepth: () => yhub.computePool.queue.length,
  s3
})

process.on('message', /** @param {any} msg */ msg => {
  if (msg.t === 'mark') {
    tasks.length = 0
    compactions.length = 0
    metrics.mark()
    process.send?.({ t: 'marked' })
  } else if (msg.t === 'collect') {
    process.send?.({ t: 'metrics', data: { ...metrics.collect(), tasks: tasks.slice(), compactions: compactions.slice() } })
  } else if (msg.t === 'running') {
    process.send?.({ t: 'running', tasks: running.size })
  } else if (msg.t === 'retained') {
    // what the process holds once the garbage is gone: heap, and the buffers outside of it
    global.gc?.()
    global.gc?.()
    const mem = process.memoryUsage()
    process.send?.({ t: 'retained', data: { retainedMB: (mem.heapUsed + mem.external) / MB, rssMB: mem.rss / MB } })
  } else if (msg.t === 'stop') {
    process.exit(0)
  }
})

process.send?.({ t: 'ready', role: settings.role, port: settings.port })
