/**
 * Awareness (proposals/document-stream.md §4.2-§4.4): the presence of the clients of a document.
 *
 * Redis holds the current state of every client, not its history:
 *
 *   aw          hash  clientid → `<clock>:<state json>`
 *   aw_updated  zset  clientid → the stamp of its last accepted change
 *
 * A stamp is `max(TIME in ms × 1000, the highest stamp + 1)`: stamps of a document strictly
 * increase, so a reader that holds one can ask for what changed after it. Both keys expire
 * `outdatedTimeout` after the last accepted change - the time after which a client drops a state
 * that was not renewed, and after which a write removes it here.
 *
 * Every state is stamped with the `userid` of whoever wrote it. `userid` is a reserved top-level
 * property: a client's own value is overwritten. A client can still overwrite another clientid's
 * state with a higher clock, but the state then carries the writer's userid - nobody can appear
 * as another user.
 */

import * as redis from 'redis'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as number from 'lib0/number'
import { outdatedTimeout } from '@y/protocols/awareness'
import * as keys from './keys.js'

/**
 * @typedef {import('../stream.js').Stream} Stream
 */

/**
 * @typedef {import('../types.js').DocRef} DocRef
 */

/**
 * The state of one client: `state` is its json, `'null'` for a client that left. `stamp` is when
 * this state was accepted.
 *
 * @typedef {{ clientid: number, clock: number, state: string, stamp: number }} AwarenessEntry
 */

export const scripts = {
  /**
   * The awareness write (§4.2).
   */
  writeAwareness: redis.defineScript({
    NUMBER_OF_KEYS: 2,
    SCRIPT: `
      -- KEYS[1]  the document's aw
      -- KEYS[2]  the document's aw_updated
      -- ARGV[1]  the document's notify channel
      -- ARGV[2]  outdatedTimeout (ms)
      -- ARGV[3+] clientid, clock, state json - one triple per entry. A clock "+" stands for the
      --          stored clock + 1: the server removes a client whose clock it does not know
      -- returns the number of accepted entries
      local time = redis.call("TIME")
      local now = time[1] * 1000 + math.floor(time[2] / 1000)
      -- 1. remove the states that were not renewed. A number is formatted, not concatenated:
      --    tostring rounds to 14 digits
      local outdated = redis.call("ZRANGEBYSCORE", KEYS[2], "-inf", "(" .. string.format("%.0f", (now - ARGV[2]) * 1000))
      for i = 1, #outdated, 1000 do
        redis.call("HDEL", KEYS[1], unpack(outdated, i, math.min(i + 999, #outdated)))
        redis.call("ZREM", KEYS[2], unpack(outdated, i, math.min(i + 999, #outdated)))
      end
      local stamp = now * 1000
      local top = redis.call("ZRANGE", KEYS[2], -1, -1, "WITHSCORES")
      if top[2] then stamp = math.max(stamp, tonumber(top[2]) + 1) end
      local accepted = 0
      for i = 3, #ARGV, 3 do
        local id, clock, state = ARGV[i], ARGV[i + 1], ARGV[i + 2]
        local stored = redis.call("HGET", KEYS[1], id)
        local storedClock, storedState
        if stored then storedClock, storedState = string.match(stored, "^(%d+):(.*)$") end
        if clock == "+" then
          clock = (stored and storedState ~= "null") and tostring(tonumber(storedClock) + 1) or nil
        end
        -- 2. the accept rule of y-protocols: a higher clock, or the same clock with null over
        --    non-null. A client re-sends every remote change it applies, and those echoes end here
        if clock and (not stored or tonumber(clock) > tonumber(storedClock) or (tonumber(clock) == tonumber(storedClock) and state == "null" and storedState ~= "null")) then
          -- 3. accepted
          redis.call("HSET", KEYS[1], id, clock .. ":" .. state)
          redis.call("ZADD", KEYS[2], stamp + accepted, id)
          accepted = accepted + 1
        end
      end
      -- 4. a rejected echo writes and publishes nothing
      if accepted > 0 then
        redis.call("PEXPIRE", KEYS[1], ARGV[2])
        redis.call("PEXPIRE", KEYS[2], ARGV[2])
        redis.call("SPUBLISH", ARGV[1], cjson.encode({ type = "awareness:v1", clock = string.format("%.0f", stamp + accepted - 1) }))
      end
      return accepted
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} awarenessKey
     * @param {string} awarenessUpdatedKey
     * @param {string} channel
     * @param {Array<[string, string, string]>} entries clientid, clock, state json
     */
    parseCommand (parser, awarenessKey, awarenessUpdatedKey, channel, entries) {
      parser.pushKey(awarenessKey)
      parser.pushKey(awarenessUpdatedKey)
      parser.push(channel, outdatedTimeout.toString())
      entries.forEach(entry => parser.push(...entry))
    },
    transformReply (reply) { return reply }
  }),
  /**
   * The awareness read (§4.4).
   */
  readAwareness: redis.defineScript({
    NUMBER_OF_KEYS: 2,
    SCRIPT: `
      -- KEYS[1]  the document's aw
      -- KEYS[2]  the document's aw_updated
      -- ARGV[1]  a stamp: read what changed after it. "": read the states within outdatedTimeout
      -- ARGV[2]  outdatedTimeout (ms)
      -- returns the clientids, their stamps, their values, and the head stamp
      local from = "(" .. ARGV[1]
      if ARGV[1] == "" then
        local time = redis.call("TIME")
        from = string.format("%.0f", (time[1] * 1000 + math.floor(time[2] / 1000) - ARGV[2]) * 1000)
      end
      local range = redis.call("ZRANGEBYSCORE", KEYS[2], from, "+inf", "WITHSCORES")
      local ids, stamps, values = {}, {}, {}
      for i = 1, #range, 2 do
        ids[#ids + 1] = range[i]
        stamps[#stamps + 1] = range[i + 1]
      end
      for i = 1, #ids, 1000 do
        for _, value in ipairs(redis.call("HMGET", KEYS[1], unpack(ids, i, math.min(i + 999, #ids)))) do
          values[#values + 1] = value
        end
      end
      local top = redis.call("ZRANGE", KEYS[2], -1, -1, "WITHSCORES")
      return { ids, stamps, values, top[2] or "0" }
    `,
    /**
     * @param {import('@redis/client').CommandParser} parser
     * @param {string} awarenessKey
     * @param {string} awarenessUpdatedKey
     * @param {number|null} since
     */
    parseCommand (parser, awarenessKey, awarenessUpdatedKey, since) {
      parser.pushKey(awarenessKey)
      parser.pushKey(awarenessUpdatedKey)
      parser.push(since === null ? '' : since.toString(), outdatedTimeout.toString())
    },
    transformReply (reply) { return reply }
  })
}

/**
 * @param {Stream} stream
 * @param {DocRef} docRef
 * @return {[string, string]}
 */
const awarenessKeys = (stream, docRef) => [keys.encodeAwarenessKey(docRef, stream.prefix), keys.encodeAwarenessUpdatedKey(docRef, stream.prefix)]

/**
 * Write an awareness update of the y-protocols format: clientid, clock and state json per entry.
 * Every state that is not null is stamped with `userid` (null: an anonymous writer). A state that
 * is not a json object has nowhere to hold it and is replaced by an empty object: the client
 * still shows as present. Skipping it would leave the client's previous state in place.
 *
 * An entry that redis does not accept - an echo, mostly - changes nothing and is not announced.
 *
 * @internal
 * @param {Stream} stream
 * @param {DocRef} docRef
 * @param {Uint8Array} update
 * @param {string|null} userid
 */
export const writeAwareness = async (stream, docRef, update, userid) => {
  const decoder = decoding.createDecoder(update)
  /**
   * @type {Array<[string, string, string]>}
   */
  const entries = []
  for (let n = decoding.readVarUint(decoder); n > 0; n--) {
    const clientid = decoding.readVarUint(decoder)
    const clock = decoding.readVarUint(decoder)
    const state = JSON.parse(decoding.readVarString(decoder))
    entries.push([clientid.toString(), clock.toString(), state === null ? 'null' : JSON.stringify({ ...(typeof state === 'object' && !Array.isArray(state) ? state : {}), userid })])
  }
  if (entries.length > 0) await stream.redis.writeAwareness(...awarenessKeys(stream, docRef), keys.encodeNotifyChannel(docRef, stream.prefix), entries)
}

/**
 * Remove the state of `clientid`: a websocket closed, an agent ended. Redis reads the clock: the
 * stored one + 1.
 *
 * @internal
 * @param {Stream} stream
 * @param {DocRef} docRef
 * @param {number} clientid
 */
export const removeAwareness = async (stream, docRef, clientid) => {
  await stream.redis.writeAwareness(...awarenessKeys(stream, docRef), keys.encodeNotifyChannel(docRef, stream.prefix), [[clientid.toString(), '+', 'null']])
}

/**
 * Read the awareness of `docRef`, and its head: the highest stamp, where a reader goes on.
 * Without `since`, the full state - the clients that are present. With `since`, what changed after
 * that stamp, removals included, in the order of the stamps.
 *
 * A reader may miss a removal for longer than `outdatedTimeout`. That does no harm: a client
 * drops a remote state that was not renewed within that time by itself.
 *
 * @internal
 * @param {Stream} stream
 * @param {DocRef} docRef
 * @param {number|null} [since]
 * @return {Promise<{ entries: Array<AwarenessEntry>, head: number }>}
 */
export const readAwareness = async (stream, docRef, since = null) => {
  const [ids, stamps, values, head] = /** @type {[Array<string>, Array<string>, Array<string|null>, string]} */ (/** @type {unknown} */ (await stream.redis.readAwareness(...awarenessKeys(stream, docRef), since)))
  /**
   * @type {Array<AwarenessEntry>}
   */
  const entries = []
  ids.forEach((id, i) => {
    const value = values[i]
    if (value == null) return
    const sep = value.indexOf(':')
    const state = value.slice(sep + 1)
    if (since !== null || state !== 'null') entries.push({ clientid: number.parseInt(id), clock: number.parseInt(value.slice(0, sep)), state, stamp: number.parseInt(stamps[i]) })
  })
  return { entries, head: number.parseInt(head) }
}

/**
 * Encode `entries` as an awareness update of the y-protocols format.
 *
 * @param {Array<AwarenessEntry>} entries
 */
export const encodeAwarenessUpdate = entries => encoding.encode(encoder => {
  encoding.writeVarUint(encoder, entries.length)
  entries.forEach(entry => {
    encoding.writeVarUint(encoder, entry.clientid)
    encoding.writeVarUint(encoder, entry.clock)
    encoding.writeVarString(encoder, entry.state)
  })
})
