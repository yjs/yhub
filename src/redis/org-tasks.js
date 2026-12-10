/**
 * The task queue of an org, `task:{<org>}`: one compact task per live document stream with
 * compaction enabled (proposals/document-stream.md §5), and one presence task while the org has
 * a presence index (proposals/presence-index.md §5). Every function here is one call on one
 * org's slot.
 *
 * A queue is a stream with one consumer group. A task is an entry `compact: <doc member>` or
 * `presence: ""`. Every task is in the group's pending list from the moment it is enqueued: the
 * enqueue hands it to the pseudo-consumer `pending`, and a worker takes it over with XCLAIM. The
 * idle time of a pending entry is therefore the time since the task was enqueued, claimed or
 * last renewed.
 *
 * A queue is created by the first enqueue and deleted by the visit that finds it empty.
 */

import * as redis from 'redis'
import * as array from 'lib0/array'
import * as keys from './keys.js'
import { logger } from '../logger.js'

const log = logger.child({ module: 'worker' })

/**
 * @typedef {import('../stream.js').Stream} Stream
 */

/**
 * @typedef {import('../types.js').Task & { redisClock: string }} ClaimedTask a task and the id of
 * its queue entry - which is unique only within the queue of its org
 */

/**
 * The consumer group of every queue.
 */
export const group = 'worker'

/**
 * Lua: `enqueue(queue, member)` adds the compact task of the document `member` to `queue`. It
 * creates the group if it is missing - with MKSTREAM, which creates the queue - and hands the task
 * to the pseudo-consumer `pending`. For the scripts that write a document: the queue shares its
 * slot.
 */
export const luaEnqueue = `
  local function enqueue(queue, member)
    -- BUSYGROUP, the answer when the group exists, is ignored
    redis.pcall("XGROUP", "CREATE", queue, "${group}", "0", "MKSTREAM")
    redis.call("XADD", queue, "*", "compact", member)
    redis.call("XREADGROUP", "GROUP", "${group}", "pending", "COUNT", 1, "STREAMS", queue, ">")
  end
`

/**
 * Lua: `enqueuePresence(queue)` adds the presence task of the org to `queue`, as `enqueue` adds
 * a compact task. For the scripts of `presence.js`.
 */
export const luaEnqueuePresence = `
  local function enqueuePresence(queue)
    -- BUSYGROUP, the answer when the group exists, is ignored
    redis.pcall("XGROUP", "CREATE", queue, "${group}", "0", "MKSTREAM")
    redis.call("XADD", queue, "*", "presence", "")
    redis.call("XREADGROUP", "GROUP", "${group}", "pending", "COUNT", 1, "STREAMS", queue, ">")
  end
`

/**
 * Lua: `dequeue(queue, member)` removes every compact task of the document `member` from `queue`.
 */
export const luaDequeue = `
  local function dequeue(queue, member)
    for _, task in ipairs(redis.call("XRANGE", queue, "-", "+")) do
      if task[2][1] == "compact" and task[2][2] == member then
        redis.call("XACK", queue, "${group}", task[1])
        redis.call("XDEL", queue, task[1])
      end
    end
  end
`

export const scripts = {
  /**
   * A visit (§5.4): claim the tasks that idled for `taskDebounce`, as many as slots are free.
   */
  visitTasks: redis.defineScript({
    NUMBER_OF_KEYS: 1,
    SCRIPT: `
      -- KEYS[1]  the org's task queue
      -- ARGV[1]  the consumer that claims
      -- ARGV[2]  taskDebounce: a task that idled for this long is claimable
      -- ARGV[3]  the number of free slots
      -- returns false if the queue holds no task - it is deleted then. Otherwise the claimed
      -- entries, and the idle time of the first waiting task (0: every remaining task is in
      -- progress)
      if redis.call("XLEN", KEYS[1]) == 0 then
        redis.call("DEL", KEYS[1])
        return false
      end
      local debounce, free = tonumber(ARGV[2]), tonumber(ARGV[3])
      local ids = {}
      -- a task waits while no worker works on it: it is claimable and found no free slot, or
      -- "pending" still owns it. Every other task is in progress.
      local waiting = nil
      local from = "-"
      while true do
        local page = redis.call("XPENDING", KEYS[1], "${group}", from, "+", 100)
        for _, entry in ipairs(page) do
          local id, consumer, idle = entry[1], entry[2], entry[3]
          if idle >= debounce then
            if #ids < free then
              ids[#ids + 1] = id
            elseif waiting == nil then
              waiting = idle
            end
          elseif consumer == "pending" and waiting == nil then
            waiting = idle
          end
        end
        if #page < 100 or (#ids == free and waiting ~= nil) then break end
        from = "(" .. page[#page][1]
      end
      local claimed = {}
      if #ids > 0 then
        claimed = redis.call("XCLAIM", KEYS[1], "${group}", ARGV[1], 0, unpack(ids))
      end
      return { claimed, waiting or 0 }
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} taskKey
     * @param {string} consumer
     * @param {number} taskDebounce
     * @param {number} free
     */
    parseCommand (parser, taskKey, consumer, taskDebounce, free) {
      parser.pushKey(taskKey)
      parser.push(consumer, taskDebounce.toString(), free.toString())
    },
    transformReply (reply) { return reply }
  })
}

/**
 * A visit to the queue of `org`: claim up to `free` tasks that idled for `taskDebounce`. `null`
 * means the queue held no task, and is gone now. Otherwise `idle` is the idle time (ms) of the
 * first task that is still waiting for a worker, or 0 if every remaining task is in progress.
 *
 * An entry that does not decode will never become decodable, and leaving it pending would hand
 * it to every worker on every visit: it is discarded, without waiting for the answer. An entry of
 * an unknown type is left alone: this is what a task type of a newer release looks like.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 * @param {number} free
 * @return {Promise<{ tasks: Array<ClaimedTask>, idle: number } | null>}
 */
export const visit = async (stream, org, free) => {
  const reply = /** @type {[Array<[string, Array<string>]>, number] | null} */ (/** @type {unknown} */ (await stream.redis.visitTasks(keys.encodeTaskKey(org, stream.prefix), stream.consumername, stream.taskDebounce, free)))
  if (reply == null) return null
  /**
   * @type {Array<ClaimedTask>}
   */
  const tasks = []
  /**
   * @type {Array<string>}
   */
  const undecodable = []
  reply[0].forEach(([id, fields]) => {
    if (fields[0] === 'presence') {
      tasks.push({ type: 'presence', org, redisClock: id })
      return
    }
    if (fields[0] !== 'compact') {
      log.warn({ org, id, task: fields }, 'found unknown task type, leaving it for another worker')
      return
    }
    try {
      tasks.push({ type: 'compact', docRef: { org, ...keys.decodeDocMember(fields[1]) }, redisClock: id })
    } catch (err) {
      log.error({ err, org, id, compact: fields[1] }, 'discarding undecodable task')
      undecodable.push(id)
    }
  })
  undecodable.length > 0 && discard(stream, org, undecodable).catch(err => log.error({ err }, 'error discarding tasks'))
  return { tasks, idle: reply[1] }
}

/**
 * Reset the idle time of the tasks `ids` of `org`, which this worker is computing, so that no
 * visit claims them. `JUSTID` keeps the delivery counter intact.
 *
 * A min-idle-time of `0` claims regardless of the current owner - so this also steals back a
 * task that another worker took over while we were computing. That is intentional: compaction
 * results are idempotent (both workers write the same assets and the row insert is
 * `ON CONFLICT DO NOTHING`), and whichever `trimMessages` loses the ack is a no-op anyway.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 * @param {Array<string>} ids
 * @return {Promise<Array<string>>} the ids that are still pending - a missing id was already
 * completed or was cancelled by `disableCompaction`.
 */
export const renew = async (stream, org, ids) => {
  try {
    return await stream.redis.xClaimJustId(keys.encodeTaskKey(org, stream.prefix), group, stream.consumername, 0, ids)
  } catch (err) {
    // every task was completed, and a visit deleted the empty queue
    if (/** @type {Error} */ (err).message?.includes('NOGROUP')) return []
    throw err
  }
}

/**
 * Remove the entries `ids` from the queue of `org`.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 * @param {Array<string>} ids
 */
export const discard = async (stream, org, ids) => {
  const taskKey = keys.encodeTaskKey(org, stream.prefix)
  await stream.redis.multi().xAck(taskKey, group, ids).xDel(taskKey, ids).exec()
}

/**
 * Whether `org` has a queue.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 */
export const exists = async (stream, org) => await stream.redis.exists(keys.encodeTaskKey(org, stream.prefix)) === 1

/**
 * The number of compact tasks in the queue of `org`. It reads every entry: a queue also holds
 * the presence task, for as long as a websocket of the org is open.
 *
 * @internal
 * @param {Stream} stream
 * @param {string} org
 */
export const size = async (stream, org) => (await stream.redis.xRange(keys.encodeTaskKey(org, stream.prefix), '-', '+') ?? []).filter(entry => entry.message.compact != null).length

/**
 * One step of a scan for queues on one primary: the orgs whose queue it found among about 1,000
 * keys, and the cursor of the next step ('0': the scan went around).
 *
 * @internal
 * @param {Stream} stream
 * @param {{ client: Pick<Stream['redis'], 'scan'> }} primary
 * @param {string} cursor
 * @return {Promise<{ cursor: string, orgs: Array<string> }>}
 */
export const scanQueues = async (stream, primary, cursor) => {
  const reply = await primary.client.scan(cursor, { MATCH: keys.taskKeyPattern(stream.prefix), COUNT: 1000 })
  return { cursor: reply.cursor, orgs: array.unique(reply.keys.map(key => keys.decodeTaskKey(key, stream.prefix))) }
}
