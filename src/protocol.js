import * as encoding from 'lib0/encoding'

export const messageSync = 0
export const messageAwareness = 1
export const messageAuth = 2
export const messageQueryAwareness = 3

export const messageSyncStep1 = 0
export const messageSyncStep2 = 1
export const messageSyncUpdate = 2

/**
 * @param {Uint8Array} sv
 */
export const encodeSyncStep1 = sv => encoding.encode(encoder => {
  encoding.writeVarUint(encoder, messageSync)
  encoding.writeVarUint(encoder, messageSyncStep1)
  encoding.writeVarUint8Array(encoder, sv)
})

/**
 * @param {Uint8Array} diff
 */
export const encodeSyncStep2 = diff => encoding.encode(encoder => {
  encoding.writeVarUint(encoder, messageSync)
  encoding.writeVarUint(encoder, messageSyncStep2)
  encoding.writeVarUint8Array(encoder, diff)
})

/**
 * @param {encoding.Encoder} encoder
 * @param {Uint8Array} update
 */
export const writeSyncUpdate = (encoder, update) => {
  encoding.writeVarUint(encoder, messageSync)
  encoding.writeVarUint(encoder, messageSyncUpdate)
  encoding.writeVarUint8Array(encoder, update)
}

/**
 * @param {Uint8Array} update
 */
export const encodeSyncUpdate = update => encoding.encode(encoder => writeSyncUpdate(encoder, update))

/**
 * @param {encoding.Encoder} encoder
 * @param {Uint8Array} awUpdate
 */
export const writeAwarenessUpdate = (encoder, awUpdate) => {
  encoding.writeVarUint(encoder, messageAwareness)
  encoding.writeVarUint8Array(encoder, awUpdate)
}

/**
 * An awareness message holding the awareness update `awUpdate`.
 *
 * @param {Uint8Array} awUpdate
 */
export const encodeAwarenessMessage = awUpdate => encoding.encode(encoder => writeAwarenessUpdate(encoder, awUpdate))

/**
 * An awareness message holding a zero-count awareness update. Receivers apply nothing, but it is
 * still a message: it resets y-websocket's `socketTimeout` (see `server.wsKeepAliveInterval`).
 */
export const awarenessKeepAliveMessage = encodeAwarenessMessage(new Uint8Array([0])) // varUint 0: no entries
