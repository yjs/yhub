import { fork } from 'node:child_process'
import { createClient } from 'redis'
import postgres from 'postgres'
import { paginateListObjectsV2, DeleteObjectsCommand } from '@aws-sdk/client-s3'
import { S3PersistenceV1 } from '../../src/plugins/s3.js'
import * as promise from 'lib0/promise'
import * as keys from '../../src/redis/keys.js'
import config from './config.js'
import { redisFromEnv, postgresFromEnv, s3ClientConfFromEnv } from '../../bin/env-conf.js'
import { sumProcessMetrics } from './metrics.js'

/**
 * Starts and stops the y/hub processes under test, and owns the parent-side
 * probes (Redis stream lengths, Postgres row counts) and the cleanup.
 *
 * Overrides that differ between benchmarks — `taskDebounce`, `taskConcurrency`,
 * process counts — cause a restart; identical ones reuse the running cluster,
 * so a full sweep does not pay a boot per row.
 */

const MB = 1024 * 1024

const hubEntry = new URL('./proc/hub.js', import.meta.url).pathname

/**
 * The org of the benchmark that is running. Every benchmark has its own, so
 * that what it stored can be purged as a whole (`Cluster.purge`) and a
 * compaction it left behind never touches the documents of the next one.
 * Clients and probes default to it.
 */
export let org = config.hub.org

/**
 * Every org of this suite starts with this.
 */
const orgPrefix = `${config.hub.org}-`

/**
 * @param {string} benchId
 */
export const useOrg = benchId => { org = orgPrefix + benchId.toLowerCase() }

/**
 * @param {any} child
 * @param {any} msg
 * @param {string} expect
 */
const request = (child, msg, expect) => promise.create((resolve, reject) => {
  /** @param {any} m */
  const onMessage = m => {
    if (m.t !== expect) return
    cleanup()
    resolve(m)
  }
  const onExit = () => { cleanup(); reject(new Error('hub process exited while waiting for ' + expect)) }
  const cleanup = () => { child.off('message', onMessage); child.off('exit', onExit) }
  child.on('message', onMessage)
  child.on('exit', onExit)
  child.send(msg, (/** @type {Error|null} */ err) => { if (err) { cleanup(); reject(err) } })
})

export class Cluster {
  /**
   * @param {{ servers: number, workers: number, taskDebounce: number, taskConcurrency: number, computePoolSize: number|null }} opts
   */
  constructor (opts) {
    this.opts = opts
    /** @type {Array<any>} */
    this.servers = []
    /** @type {Array<any>} */
    this.workers = []
    /** @type {Array<number>} */
    this.ports = []
    const redis = redisFromEnv()
    this.redis = createClient({ ...redis.clientOptions, url: /** @type {string} */ (redis.url) })
    const pg = postgresFromEnv()
    this.sql = postgres(pg.url, { ...pg.options, connect_timeout: 60 })
    // the plugin's client, with the defaults the hubs under test use
    this.s3 = new S3PersistenceV1({ ...config.dbs.s3, client: s3ClientConfFromEnv() }).s3client
  }

  /**
   * @param {'server'|'worker'} role
   * @param {number} index
   */
  _spawn (role, index) {
    const port = config.hub.basePort + index
    const settings = {
      role,
      port,
      dbs: config.dbs,
      sampleIntervalMs: config.run.sampleIntervalMs,
      hub: {
        taskDebounce: this.opts.taskDebounce,
        cacheTtl: config.hub.cacheTtl,
        taskConcurrency: this.opts.taskConcurrency,
        computePoolSize: this.opts.computePoolSize
      }
    }
    const child = fork(hubEntry, [JSON.stringify(settings)], {
      execArgv: ['--expose-gc', '--max-old-space-size=8192'],
      stdio: ['ignore', 'inherit', 'inherit', 'ipc']
    })
    return { child, port }
  }

  async start () {
    await this.redis.connect()
    await this.reset()
    /** @type {Array<Promise<any>>} */
    const ready = []
    for (let i = 0; i < this.opts.servers; i++) {
      const { child, port } = this._spawn('server', i)
      this.servers.push(child)
      this.ports.push(port)
      ready.push(request(child, { t: 'noop' }, 'ready'))
    }
    for (let i = 0; i < this.opts.workers; i++) {
      const { child } = this._spawn('worker', 100 + i)
      this.workers.push(child)
      ready.push(request(child, { t: 'noop' }, 'ready'))
    }
    await promise.all(ready)
    return this
  }

  /** Every hub process this cluster runs. */
  get all () { return [...this.servers, ...this.workers] }

  /**
   * Remove everything this suite ever stored: every key under its prefix, and
   * the rows and blobs of every benchmark's org. Run before each cluster boot,
   * so that a benchmark never inherits the backlog of an aborted run, and
   * after the processes of a cluster have stopped, so that a run leaves
   * nothing behind.
   */
  async reset () {
    await this._del(`${config.dbs.redisPrefix}:*`)
    const exists = await this.sql`SELECT EXISTS (SELECT FROM pg_tables WHERE tablename = 'yhub_ydoc_v1')`
    if (exists?.[0]?.exists) await this.sql`DELETE FROM yhub_ydoc_v1 WHERE starts_with(org, ${orgPrefix})`
    await this._delBlobs(orgPrefix)
  }

  /**
   * Remove everything the running benchmark's org holds: the next row, and
   * the next benchmark, start from nothing, without waiting for the worker to
   * compact and trim what this one wrote.
   *
   * Call it once the clients are closed. The keys go first: with the task
   * queue gone no compaction of the org starts any more. One that is running
   * still writes its row and its blobs, so those go once the workers are idle.
   */
  async purge () {
    await this._del(keys.orgKeyPattern(org, config.dbs.redisPrefix))
    while ((await promise.all(this.workers.map(c => request(c, { t: 'running' }, 'running')))).some(m => m.tasks > 0)) {
      await promise.wait(50)
    }
    await this.sql`DELETE FROM yhub_ydoc_v1 WHERE org = ${org}`
    await this._delBlobs(`${org}/`)
  }

  /**
   * The blobs of this suite whose org starts with `orgStart`.
   *
   * Dropping the Postgres rows orphans the blobs rather than deleting them, and
   * a full run writes several GB — without removing them the bucket grows
   * without bound until the storage backend starts refusing writes, at which
   * point compaction fails silently and every Y5/Y6 number is wrong.
   *
   * @param {string} orgStart
   * @return {Promise<Array<string>>}
   */
  async _blobs (orgStart) {
    /** @type {Array<string>} */
    const names = []
    for (const kind of ['id:ydoc:v1', 'id:contentmap:v1', 'id:contentids:v1']) {
      for await (const page of paginateListObjectsV2({ client: this.s3 }, { Bucket: config.dbs.s3.bucket, Prefix: `${kind}/${orgStart}` })) {
        page.Contents?.forEach(o => o.Key && names.push(o.Key))
      }
    }
    return names
  }

  /**
   * @param {string} orgStart
   */
  async _delBlobs (orgStart) {
    const names = await this._blobs(orgStart)
    // DeleteObjects takes at most 1000 keys
    for (let i = 0; i < names.length; i += 1000) {
      await this.s3.send(new DeleteObjectsCommand({ Bucket: config.dbs.s3.bucket, Delete: { Objects: names.slice(i, i + 1000).map(Key => ({ Key })) } }))
    }
  }

  /**
   * Drop the API response cache. It is keyed by query params and is not
   * doc-version aware, so without this a repeated read measures a Redis GET
   * instead of the work being benchmarked.
   */
  async flushCache () {
    await this._del(`${config.dbs.redisPrefix}:cache:*`)
  }

  /**
   * Delete every key that matches `pattern`.
   *
   * @param {string} pattern
   */
  async _del (pattern) {
    for await (const batch of this.redis.scanIterator({ MATCH: pattern, COUNT: 1000 })) {
      await promise.all(batch.map(key => this.redis.unlink(key)))
    }
  }

  /**
   * The keys that match `pattern`.
   *
   * @param {string} pattern
   */
  async _keys (pattern) {
    /**
     * @type {Array<string>}
     */
    const found = []
    for await (const batch of this.redis.scanIterator({ MATCH: pattern, COUNT: 1000 })) found.push(...batch)
    return found
  }

  /** Reset every process's counters and peak-RSS watermark. */
  async mark () {
    await promise.all(this.all.map(c => request(c, { t: 'mark' }, 'marked')))
  }

  /**
   * `tasks` are the compactions: the tasks that persisted a document, and the
   * ones that failed. A task that only trimmed a stream is not among them —
   * with a `minMessageLifetime` above `taskDebounce` every document gets one
   * after its compaction.
   *
   * @return {Promise<{ server: ReturnType<sumProcessMetrics>, worker: ReturnType<sumProcessMetrics>, tasks: Array<{durationMs: number, error: boolean}>, compactions: Array<{gcBytes: number, nongcBytes: number, contentmapBytes: number}> }>}
   */
  async collect () {
    const server = await promise.all(this.servers.map(c => request(c, { t: 'collect' }, 'metrics').then(m => m.data)))
    const worker = await promise.all(this.workers.map(c => request(c, { t: 'collect' }, 'metrics').then(m => m.data)))
    const tasks = worker.flatMap(/** @param {any} w */ w => w.tasks).filter(/** @param {any} t */ t => t.compacted || t.error)
    const failed = tasks.filter(/** @param {any} t */ t => t.error).length
    // A failing compaction (a full S3 backend is the usual cause) leaves the
    // document uncompacted and re-triggers forever, so every downstream number is
    // wrong. Shout about it, and record it so the written report carries the
    // caveat too — a warning that only ever reached the console would let a
    // committed RESULTS.md present broken rows as measurements.
    if (failed > 0) {
      taskFailures += failed
      console.warn(`\n  \x1b[31m⚠ ${failed}/${tasks.length} compaction tasks FAILED — run with BENCH_DEBUG=1 to see why. Results below are not trustworthy.\x1b[0m`)
    }
    return {
      server: sumProcessMetrics(server),
      worker: sumProcessMetrics(worker),
      tasks,
      compactions: worker.flatMap(/** @param {any} w */ w => w.compactions)
    }
  }

  /**
   * What is left when a benchmark is over, its clients are closed and its org
   * is purged. The hub processes report what they hold after a forced GC: a
   * figure that grows from one benchmark to the next while nothing is
   * connected is a leak. The rest should be nothing at all.
   */
  async leftBehind () {
    /** @param {Array<any>} procs */
    const retained = async procs => (await promise.all(procs.map(c => request(c, { t: 'retained' }, 'retained')))).map(m => m.data)
    const [server, worker] = await promise.all([retained(this.servers), retained(this.workers)])
    /** @param {Array<any>} ms @param {string} field */
    const sum = (ms, field) => ms.reduce((total, m) => total + m[field], 0)
    global.gc?.()
    const mem = process.memoryUsage()
    const rows = await this.sql`SELECT count(*)::int AS n FROM yhub_ydoc_v1 WHERE starts_with(org, ${orgPrefix})`
    return {
      'server retained (MB)': sum(server, 'retainedMB'),
      'server rss (MB)': sum(server, 'rssMB'),
      'worker retained (MB)': sum(worker, 'retainedMB'),
      'worker rss (MB)': sum(worker, 'rssMB'),
      'load generator retained (MB)': (mem.heapUsed + mem.external) / MB,
      'redis used (MB)': Number((await this.redis.info('memory')).match(/used_memory:(\d+)/)?.[1]) / MB,
      // the org indexes, tagged `{orgs}`, are not a benchmark's
      'redis keys': (await this._keys(`${config.dbs.redisPrefix}:*`)).filter(key => !key.endsWith(':{orgs}')).length,
      'pg rows': rows[0].n,
      's3 objects': (await this._blobs(orgPrefix)).length
    }
  }

  /**
   * `XLEN` of a document's stream. Growth over time means compaction is not keeping
   * up, and every sync is getting more expensive as a result.
   * @param {{ org?: string, docid: string, branch?: string }} docRef
   */
  async streamLen (docRef) {
    const key = keys.encodeDocKey({ org: docRef.org ?? org, docid: docRef.docid, branch: docRef.branch ?? 'main' }, config.dbs.redisPrefix)
    try { return await this.redis.xLen(key) } catch (_) { return 0 }
  }

  /**
   * Rows in `yhub_ydoc_v1`, for one document or for the whole table. Every
   * uncompacted row of a document is an extra S3 GET on every sync of that document.
   * @param {{ org?: string, docid: string, branch?: string }} [docRef]
   */
  async pgRows (docRef) {
    const rows = docRef == null
      ? await this.sql`SELECT count(*)::int AS n FROM yhub_ydoc_v1`
      : await this.sql`SELECT count(*)::int AS n FROM yhub_ydoc_v1 WHERE org = ${docRef.org ?? org} AND docid = ${docRef.docid} AND branch = ${docRef.branch ?? 'main'}`
    return rows[0].n
  }

  /**
   * Number of compaction tasks of the running benchmark's org that are still queued. The org's
   * presence task does not count: the queue holds one for as long as a client is connected.
   */
  async pendingTasks () {
    try {
      return (await this.redis.xRange(keys.encodeTaskKey(org, config.dbs.redisPrefix), '-', '+') ?? []).filter(entry => entry.message.compact != null).length
    } catch (_) { return 0 }
  }

  /**
   * Block until a write has actually reached Redis. Without this, `drain()`
   * called right after a large `send()` sees an empty system and returns
   * immediately, and the compaction that follows is attributed to the next
   * benchmark instead of this one.
   *
   * @param {{ org?: string, docid: string, branch?: string }} docRef
   * @param {number} [timeoutMs]
   */
  async awaitWrite (docRef, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await this.streamLen(docRef) > 0 || await this.pgRows(docRef) > 0) return true
      await promise.wait(50)
    }
    return false
  }

  /**
   * Block until the worker has drained every pending task of the running
   * benchmark's org and none of its document streams is left, i.e. its
   * documents are persisted and trimmed, and measurements are not racing a
   * background compaction. A stream is trimmed `minMessageLifetime` (60 s)
   * after its last write at the earliest, by the task that follows the
   * compaction, so this takes one to two minutes.
   * @param {number} [timeoutMs]
   */
  async drain (timeoutMs = 300000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const pending = await this.pendingTasks()
      const streams = await this._keys(keys.docKeyPattern(config.dbs.redisPrefix))
      if (pending === 0 && !streams.some(key => keys.decodeDocKey(key, config.dbs.redisPrefix).org === org)) return true
      await promise.wait(200)
    }
    return false
  }

  /**
   * Stop the processes, and remove what the suite stored.
   */
  async stop () {
    await promise.all(this.all.map(c => promise.create(resolve => {
      c.once('exit', resolve)
      c.send({ t: 'stop' })
      setTimeout(() => c.kill('SIGKILL'), 5000).unref()
    })))
    this.servers = []
    this.workers = []
    this.ports = []
    await this.reset()
    await this.redis.destroy()
    await this.sql.end({ timeout: 5 })
  }
}

/** @type {{ cluster: Cluster, key: string }|null} */
let running = null

/**
 * A benchmark asked for the cluster since the last `cleanUp()`.
 */
let used = false

/** Compaction tasks that errored since the last `takeTaskFailures()`. */
let taskFailures = 0

/**
 * Read and reset the compaction-failure count. The runner calls this after each
 * benchmark so the failure is attributed to the benchmark it happened in.
 */
export const takeTaskFailures = () => {
  const n = taskFailures
  taskFailures = 0
  return n
}

/**
 * Get a cluster with the given settings, reusing the running one when the
 * settings match.
 *
 * @param {Partial<{ servers: number, workers: number, taskDebounce: number, taskConcurrency: number, computePoolSize: number|null }>} [overrides]
 * @return {Promise<Cluster>}
 */
export const getCluster = async (overrides = {}) => {
  used = true
  const opts = {
    servers: config.hub.servers,
    workers: config.hub.workers,
    taskDebounce: config.hub.taskDebounce,
    taskConcurrency: config.hub.taskConcurrency,
    computePoolSize: config.hub.computePoolSize,
    ...overrides
  }
  const key = JSON.stringify(opts)
  if (running != null && running.key === key) return running.cluster
  if (running != null) await running.cluster.stop()
  const cluster = await new Cluster(opts).start()
  running = { cluster, key }
  return cluster
}

export const stopCluster = async () => {
  if (running != null) await running.cluster.stop()
  running = null
}

/**
 * Kill the hub processes at once, for a run that has to end now. What they
 * stored stays until the next run starts.
 */
export const killCluster = () => {
  running?.cluster.all.forEach(c => c.kill('SIGKILL'))
}

/**
 * After a benchmark: purge its org, and report what is left behind
 * (`Cluster.leftBehind`). Null for a benchmark that did not use the cluster.
 *
 * Benchmarks reuse a cluster when their settings match, so without the purge
 * the documents seeded by Y2.1 are still in S3 when Y6.6 runs. At 40 MB apiece
 * that is tens of GB over a full run, and a full backend makes compaction
 * *fail* rather than slow down.
 */
export const cleanUp = async () => {
  if (running == null || !used) return null
  used = false
  await running.cluster.purge()
  return running.cluster.leftBehind()
}
