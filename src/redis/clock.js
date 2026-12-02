/**
 * Arithmetic on redis clocks: stream ids of the form `${ms}-${seq}`.
 */

import * as math from 'lib0/math'
import * as number from 'lib0/number'

/**
 * Map a clock whose sequence is not a number to the valid stream id `${ms}-0`. Older releases
 * stamped the rows of `unsafePersistDoc` with `${ms}-I`, which redis rejects.
 *
 * @param {string} clock
 * @return {string}
 */
export const sanitizeRedisClock = clock => {
  const [ms, seq] = clock.split('-')
  return seq == null || /^\d+$/.test(seq) ? clock : `${ms}-0`
}

/**
 * A non-numeric sequence (see `sanitizeRedisClock`) counts as 0.
 *
 * @param {string} a
 * @param {string} b
 * @return {boolean} iff a < b
 */
export const isSmallerRedisClock = (a, b) => {
  const [a1, a2] = a.split('-')
  const [b1, b2] = b.split('-')
  const a1n = number.parseInt(a1)
  const b1n = number.parseInt(b1)
  return a1n < b1n || (a1n === b1n && (number.parseInt(a2) || 0) < (number.parseInt(b2) || 0))
}

/**
 * @param {string} a
 * @param {string} b
 * @return {string}
 */
export const maxRedisClock = (a, b) => isSmallerRedisClock(a, b) ? b : a

/**
 * @param {string} a
 * @param {string} b
 * @return {string}
 */
export const minRedisClock = (a, b) => isSmallerRedisClock(a, b) ? a : b

/**
 * The unix ms of a redis clock (`${ms}-${seq}`) - `yhub_ydoc_v1.created` of a row stamped with it.
 *
 * @param {string} clock
 * @return {number}
 */
export const redisClockToMs = clock => number.parseInt(clock.split('-')[0])

/**
 * @param {Array<string>} reply - of TIME: seconds, microseconds
 * @return {number} unix ms
 */
export const timeReplyToMs = ([seconds, microseconds]) => number.parseInt(seconds) * 1000 + math.floor(number.parseInt(microseconds) / 1000)
