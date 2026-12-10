/**
 * The worker (proposals/document-stream.md §5.4-§5.6): it finds the orgs that have tasks and
 * claims tasks. For a compact task it merges and persists the document and trims its stream. For
 * a presence task it checks the presence of the org (proposals/presence-index.md §5).
 *
 * `redis/global.js` and `redis/org-tasks.js` each hold calls on one slot. This module is the only
 * place where calls on two slots follow each other - the sequences in which other workers and
 * writers interleave.
 */

import * as map from 'lib0/map'
import * as math from 'lib0/math'
import * as object from 'lib0/object'
import * as promise from 'lib0/promise'
import * as random from 'lib0/random'
import * as time from 'lib0/time'
import * as clock from './redis/clock.js'
import * as global from './redis/global.js'
import * as orgTasks from './redis/org-tasks.js'
import { checkPresence } from './redis/presence.js'
import { lastContentClock } from './stream.js'
import { isKnownMessage } from './types.js'
import { logger } from './logger.js'

const log = logger.child({ module: 'worker' })

/**
 * @typedef {import('./index.js').YHub} YHub
 */

/**
 * @typedef {import('./stream.js').Stream} Stream
 */

/**
 * `stopped` resolves once both loops of this context have exited. After a stop, the leases of the
 * running tasks are renewed until `drainUntil` (unix ms) - see `YHub.stopWorker`. `wake` ends the
 * wait for a free slot.
 *
 * @typedef {{ shouldRun: boolean, drainUntil: number, stopped: Promise<unknown>, wake: () => void }} WorkerContext
 */

/**
 * @param {orgTasks.ClaimedTask} task
 */
const taskOrg = task => task.type === 'compact' ? task.docRef.org : task.org

/**
 * What a log line says about a task.
 *
 * @param {orgTasks.ClaimedTask} task
 */
const taskLabel = task => task.type === 'compact' ? { taskType: task.type, docRef: task.docRef } : { taskType: task.type, org: task.org }

/**
 * A task is identified by its org and its id: an id is unique only within the queue of its org.
 *
 * @param {orgTasks.ClaimedTask} task
 */
const inflightKey = task => `${task.redisClock}:${taskOrg(task)}`

/**
 * The interval of the worker: `taskDebounce` is the granularity at which work becomes claimable,
 * so a few looks per debounce make just missing a task cost a fraction of it.
 *
 * @param {Stream} stream
 */
const interval = stream => math.min(1000, math.floor(stream.taskDebounce / 3))

/**
 * How long a worker waits when it probably has nothing to do: 50 % to 150 % of the interval, at
 * random. A picked org stays due, so workers that visited an org together and then waited the
 * same time would wake together and visit the same org again.
 *
 * @param {Stream} stream
 */
const randomWait = stream => interval(stream) * (0.5 + random.rand())

/**
 * One batch of the cleanup (§5.6), which lists every org that has a queue but is not listed: a
 * server died before its flush, a worker between its unlisting and its second look, or a
 * failover lost a listing. It scans one primary for queues, from the cursor stored for that
 * primary, and commits what it found together with the new cursor. A batch that dies in between
 * is repeated.
 *
 * It only adds: it reads an org's slot and writes the global one in separate calls, so a removal
 * could unlist an org whose task arrived in between.
 *
 * @internal
 * @param {Stream} stream
 * @param {number} turn which primary: the worker takes them in turn, one per batch
 */
export const cleanupBatch = async (stream, turn) => {
  const nodes = await stream.instance.primaries()
  const node = nodes[turn % nodes.length]
  const cursor = await global.readCleanupCursor(stream, node.id)
  const found = await orgTasks.scanQueues(stream, node, cursor)
  await global.commitCleanup(stream, node.id, cursor, found.cursor, found.orgs)
}

/**
 * One org step (§5.4, §5.5): pick a due org, visit its queue, and write the org's score - or
 * unlist the org when the visit found no tasks.
 *
 * The pick leaves the org due and sorts it behind every other due org, so the next worker is
 * handed the next org. The score written after the visit puts the org back at the place of its
 * oldest waiting task: the pick's time minus that task's idle time is the moment it began to
 * wait. Both are on one clock, the global slot's - an idle time is a duration.
 *
 * Only this unlists an org. A task that is enqueued between the visit and the unlisting found
 * the org still listed, so its writer's flush did nothing: the second look at the queue finds it
 * and lists the org again.
 *
 * @param {Stream} stream
 * @param {number} free the number of free slots
 * @return {Promise<Array<orgTasks.ClaimedTask>|null>} the claimed tasks, or null if no org is due
 */
const orgStep = async (stream, free) => {
  const pick = await global.pickOrg(stream)
  if (pick === null) return null
  const visit = await orgTasks.visit(stream, pick.org, free)
  if (visit !== null) {
    await global.scoreOrg(stream, pick.org, pick.time - visit.idle)
    return visit.tasks
  }
  await global.unlistOrg(stream, pick.org)
  if (await orgTasks.exists(stream, pick.org)) await global.listOrg(stream, pick.org)
  return []
}

/**
 * The worker loop (§5.4). It runs until the worker is stopped, and nothing in it ends it: when
 * there is nothing to do, it waits and starts the next iteration. The worker waits only when it
 * probably has nothing to do - no slot is free, or no org is due.
 *
 * A stop takes effect at the start of an iteration and before tasks are started, never between
 * the calls of an org step.
 *
 * @internal
 * @param {YHub} yhub
 * @param {WorkerContext} ctx
 * @param {number} taskConcurrency
 */
export const claimTasks = async (yhub, ctx, taskConcurrency) => {
  const { stream, _inflight: inflight } = yhub
  let turn = random.uint32()
  for (let i = 0; ctx.shouldRun; i++) {
    try {
      // every 100th iteration starts with a cleanup batch, beginning with the first
      if (i % 100 === 0) await cleanupBatch(stream, turn++)
      if (inflight.size >= taskConcurrency) {
        // no slot is free: wait until one is, but one wait at most
        await promise.create(resolve => {
          const timeout = setTimeout(resolve, randomWait(stream))
          ctx.wake = () => { clearTimeout(timeout); resolve(undefined) }
        })
        continue
      }
      const claimed = await orgStep(stream, taskConcurrency - inflight.size)
      if (claimed === null) {
        // no org is due
        await promise.wait(randomWait(stream))
        continue
      }
      // a visit hands us back our own in-flight tasks once they idled for longer than taskDebounce
      // (a renewal that came too late). Don't run them a second time. Nothing is started once the
      // worker was stopped during the step - the drain would not cover it, and the claimed tasks
      // are claimed again after taskDebounce.
      const tasks = claimed.filter(task => ctx.shouldRun && !inflight.has(inflightKey(task)))
      // a presence task comes back every taskDebounce, for every org with a websocket
      const compactCount = tasks.filter(task => task.type === 'compact').length
      compactCount && log.info({ taskCount: compactCount }, 'picked up tasks')
      tasks.forEach(task => {
        const key = inflightKey(task)
        const run = { started: time.getUnixTime(), task }
        inflight.set(key, run)
        runTask(yhub, task)
          .catch(err => log.error({ err, ...taskLabel(task) }, 'error processing task'))
          .finally(() => {
            // an abandoned run must not delete the entry of the run that replaced it
            inflight.get(key) === run && inflight.delete(key)
            yhub._workerCtx.wake()
          })
      })
    } catch (err) {
      log.error({ err }, 'error claiming tasks')
      await promise.wait(3000)
    }
  }
}

/**
 * Keep the lease on the tasks we are computing alive. Runs next to the worker loop so that a
 * slow org step or its error backoff can't starve renewals. After a stop, it keeps running while
 * tasks are left until `ctx.drainUntil`.
 *
 * @internal
 * @param {YHub} yhub
 * @param {WorkerContext} ctx
 * @param {number} taskTimeout ms after which a running task is abandoned
 */
export const renewLeases = async (yhub, ctx, taskTimeout) => {
  const { stream, _inflight: inflight } = yhub
  /**
   * The orgs with a renewal on its way: a queue that does not answer holds up neither the loop
   * nor the leases of another org, and gets no second call meanwhile.
   *
   * @type {Set<string>}
   */
  const renewing = new Set()
  while (ctx.shouldRun || (inflight.size > 0 && time.getUnixTime() < ctx.drainUntil)) {
    await promise.wait(interval(stream))
    const now = time.getUnixTime()
    /**
     * @type {Map<string, Array<string>>}
     */
    const idsByOrg = new Map()
    inflight.forEach(({ started, task }, key) => {
      if (now - started > taskTimeout) {
        // the compute pool kills a compute call that overruns its own taskTimeout. Getting here
        // means the task is stuck where we can't kill it - waiting for a wedged s3 or postgres
        // socket - or spent the time across several compute calls, so all we can do is let go:
        // stop renewing, and the document is claimed by another worker after worker.taskDebounce.
        log.error({ ...taskLabel(task), taskDurationMs: now - started }, 'task exceeded worker.taskTimeout, abandoning it')
        inflight.delete(key)
      } else {
        map.setIfUndefined(idsByOrg, taskOrg(task), () => /** @type {Array<string>} */ ([])).push(task.redisClock)
      }
    })
    idsByOrg.forEach((ids, org) => {
      if (renewing.has(org)) return
      renewing.add(org)
      // the reply lists the ids we still hold, but it can't tell a lost lease from a task that
      // completed during the round trip - so there is nothing useful to report from it
      orgTasks.renew(stream, org, ids)
        .catch(err => log.error({ err, org }, 'error renewing task leases'))
        .finally(() => renewing.delete(org))
    })
  }
}

/**
 * Run `task`. A compact task: merge what is on the document's stream into the persisted
 * document, store it, and trim the stream - which completes the task. A presence task: check the
 * presence of its org, without an event, a compute thread or the persistence.
 *
 * @internal
 * @param {YHub} yhub
 * @param {orgTasks.ClaimedTask} task
 */
export const runTask = async (yhub, task) => {
  const { stream, persistence } = yhub
  if (task.type === 'presence') {
    await checkPresence(stream, task.org, task.redisClock)
    log.debug(taskLabel(task), 'task completed')
    return
  }
  const events = yhub.conf.worker?.events
  const taskLog = log.child(taskLabel(task))
  /**
   * @type {Error | null}
   */
  let taskErr = null
  const taskTs = time.getUnixTime()
  try {
    events?.taskStart?.({ docRef: task.docRef, timestamp: taskTs })
    taskLog.info('task started')
    // cheap pre-check: pull the stream and the persisted clock (no ydoc blobs, no S3) so
    // we can skip the expensive fetch+merge when there is nothing new to persist. only
    // content messages change the document and advance its clock.
    const [cachedMessages, persisted] = await promise.all([
      stream.getMessages([{ docRef: task.docRef, clock: '0' }]).then(ms => ms[0] || { messages: [], lastClock: '0' }),
      persistence.retrieveDoc(task.docRef, {})
    ])
    // a message of a type this release does not know was written by a newer one. Merging without
    // it and trimming the stream would delete it, so the stream stays as it is, and the task
    // with it: a worker that knows the type completes it. Like a task of an unknown type
    // (`orgTasks.visit`), it is handed to this worker again after taskDebounce.
    const unknown = cachedMessages.messages.find(m => !isKnownMessage(m.type))
    if (unknown != null) {
      taskLog.warn({ messageType: unknown.type }, 'found a message of an unknown type on the stream, leaving the task for another worker')
      return
    }
    const lastClock = lastContentClock(cachedMessages.messages, persisted.lastClock)
    // before any trim: the org's last change must not leave the stream before it reached the
    // global org index - this repairs a batch of `markOrgUpdated` that a crashed process lost.
    // Awaited: the index lives in another slot than the stream, so nothing else puts this write
    // ahead of the trim.
    if (lastClock !== '0') await global.writeOrgsUpdated(stream, new Map([[task.docRef.org, clock.redisClockToMs(lastClock)]]))
    // a hard-deleted document is never persisted again - its content is thrown away. `store`
    // refuses it regardless (that guard is what closes the race against a merge that is
    // already running); skipping here only avoids doing the work. Its stream is trimmed like
    // every other one, with minMessageLifetime, so that every server reads the tombstone. A
    // soft-deleted document compacts normally, so whatever is on the stream is persisted
    // before it is trimmed away.
    if (persisted.tombstone?.hard || !clock.isSmallerRedisClock(persisted.lastClock, lastClock)) {
      taskLog.debug('nothing to compact, trimming only')
      await stream.trimMessages(task.docRef, clock.maxRedisClock(persisted.lastClock, cachedMessages.lastClock), stream.minMessageLifetime, task.redisClock)
      taskLog.info('task completed (trim only)')
      return
    }
    // there is new content: fetch + merge the ydoc, reusing the stream we already pulled
    const d = await yhub.getDoc(task.docRef, { gc: true, nongc: true, contentmap: true, contentids: true, references: true }, { cachedMessages })
    // re-check what the pre-check established, now that the slow merge is done: another worker
    // may have persisted this exact clock while we were computing. `store` would then be
    // skipped by ON CONFLICT while `deleteReferences` still deletes that row - the only copy of
    // the document. There is nothing new to write in that case, so only trim.
    if (!clock.isSmallerRedisClock(d.lastPersistedClock, d.lastClock)) {
      taskLog.warn('another worker persisted this document while we were computing, trimming only')
      await stream.trimMessages(task.docRef, d.streamClock, stream.minMessageLifetime, task.redisClock)
      return
    }
    events?.docUpdate?.(object.assign({}, d, { references: null, docRef: task.docRef }))
    // the row is keyed by `lastClock`, the last content message: a trailing auth check must not
    // move `created`, which the updated-documents listing reports as the document's last
    // change. The trim uses `streamClock`, the stream's last entry - that auth check has to go too.
    await persistence.store(task.docRef, d)
    await promise.all([
      persistence.deleteReferences(d.references),
      stream.trimMessages(task.docRef, d.streamClock, stream.minMessageLifetime, task.redisClock)
    ])
    taskLog.info({ gcDocSize: d.gcDoc?.byteLength, nongcDocSize: d.nongcDoc?.byteLength, refsDeleted: d.references?.length ?? 0 }, 'task completed')
  } catch (e) {
    taskErr = /** @type {Error} */ (e)
    throw e
  } finally {
    events?.taskComplete?.({ docRef: task.docRef, duration: time.getUnixTime() - taskTs, error: taskErr })
  }
}
