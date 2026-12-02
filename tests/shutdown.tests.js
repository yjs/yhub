import * as t from 'lib0/testing'
import * as promise from 'lib0/promise'
import * as env from 'lib0/environment'
import * as net from 'node:net'
import { spawn } from 'node:child_process'
import WebSocket from 'ws'
import { wsCloseDraining } from '@y/hub'
import * as utils from './utils.js'

// not TEST_PORT + 1: that one is the auth suite's hub, and uws binds a port that is already taken
// without an error (SO_REUSEPORT) - two hubs on it would silently split the connections
const shutdownPort = utils.testHubPort(-1)

/**
 * Retried every 100ms until the server listens.
 *
 * @param {string} url
 * @param {number} [retries]
 * @return {Promise<WebSocket>} resolves on the first message - the initial sync was sent
 */
const connect = (url, retries = 300) => promise.create(/** @param {(ws: WebSocket) => void} resolve */ (resolve, reject) => {
  const ws = new WebSocket(url)
  ws.once('open', () => ws.send(utils.syncStep1))
  ws.once('message', () => resolve(ws))
  ws.once('error', reject)
}).catch(err => retries > 0 ? promise.wait(100).then(() => connect(url, retries - 1)) : promise.reject(err))

/**
 * SIGTERM shuts `bin/yhub.js` (server and worker in one process) down gracefully: a connected
 * client is told 4503, and the process then exits by itself - nothing it opened is left holding
 * the event loop. A child process, because only an exit proves that: the uws sockets don't show up
 * in `process.getActiveResourcesInfo()`.
 *
 * @param {t.TestCase} tc
 */
export const testShutdownOnSigterm = async tc => {
  await utils.createTestCase(tc)
  const child = spawn(process.execPath, ['bin/yhub.js'], {
    env: {
      ...process.env,
      PORT: shutdownPort.toString(),
      POSTGRES: env.ensureConf('postgres-testing'),
      S3_YHUB_BUCKET: env.ensureConf('S3_YHUB_TEST_BUCKET'),
      REDIS: utils.redisUrl,
      REDIS_MODE: utils.mode,
      REDIS_SENTINEL_NAME: utils.sentinelName,
      // its own prefix - its worker must not claim the tasks of the shared test hub
      REDIS_PREFIX: 'yhub:testing:shutdown',
      SHUTDOWN_DRAIN_MS: '5000',
      LOG_LEVEL: 'warn'
    },
    stdio: 'inherit'
  })
  try {
    const client = await connect(`${utils.wsUrlFromPort(shutdownPort)}/${tc.testName}`)
    const closed = promise.create(resolve => client.once('close', (code, reason) => resolve({ code, reason: reason.toString() })))
    child.kill('SIGTERM')
    // a second signal while draining - both handlers end up in the same destroy
    child.kill('SIGINT')
    t.compare(await closed, { code: wsCloseDraining, reason: 'server shutting down' })
    await promise.until(10_000, () => child.exitCode !== null || child.signalCode !== null)
    t.assert(child.exitCode === 0, 'exited by itself, cleanly')
  } finally {
    child.kill('SIGKILL')
  }
}

/**
 * Start `bin/yhub.js` against a server that refuses the `HELLO 3` of the handshake with the
 * error `refusal` and answers every other command, and wait for the process to exit.
 *
 * @param {string} refusal
 * @return {Promise<{ exitCode: number|null, output: string }>} what the process logged
 */
const startAgainstRefusal = async refusal => {
  const server = net.createServer(socket => {
    socket.on('data', data => {
      for (const command of data.toString().split('*').slice(1)) socket.write(/hello/i.test(command) ? `-${refusal}\r\n` : '+OK\r\n')
    })
    socket.on('error', () => {})
  })
  await promise.create(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  const child = spawn(process.execPath, ['bin/yhub.js'], {
    env: {
      ...process.env,
      PORT: shutdownPort.toString(),
      POSTGRES: env.ensureConf('postgres-testing'),
      S3_YHUB_BUCKET: env.ensureConf('S3_YHUB_TEST_BUCKET'),
      REDIS: `redis://127.0.0.1:${/** @type {net.AddressInfo} */ (server.address()).port}`,
      REDIS_MODE: 'standalone',
      REDIS_PREFIX: 'yhub:testing:shutdown'
    },
    stdio: ['ignore', 'pipe', 'ignore']
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  try {
    await promise.until(10_000, () => child.exitCode !== null || child.signalCode !== null)
    return { exitCode: child.exitCode, output }
  } finally {
    child.kill('SIGKILL')
    server.close()
  }
}

/**
 * yhub requires RESP3. A redis - or a proxy in front of it - that does not speak it answers the
 * `HELLO 3` of the handshake with an error: the process says so and exits, instead of trying
 * again a thousand times.
 *
 * @param {t.TestCase} _tc
 */
export const testExitsWithoutResp3 = async _tc => {
  const { exitCode, output } = await startAgainstRefusal("ERR unknown command 'HELLO'")
  t.assert(exitCode === 1)
  t.assert(output.includes('redis does not speak RESP3'))
}

/**
 * A redis that asks for a password refuses a handshake without one, and one with the wrong one.
 * The process names the cause and exits: the error of the first case mentions `HELLO`, and must
 * not be taken for a server that knows no RESP3.
 *
 * @param {t.TestCase} _tc
 */
export const testExitsOnRefusedCredentials = async _tc => {
  const missing = await startAgainstRefusal('NOAUTH HELLO must be called with the client already authenticated, otherwise the HELLO <proto> AUTH <user> <pass> option can be used to authenticate the client and select the RESP protocol version at the same time')
  t.assert(missing.exitCode === 1)
  t.assert(missing.output.includes('redis asks for a password and redis.url has none') && !missing.output.includes('RESP3'))
  const wrong = await startAgainstRefusal('WRONGPASS invalid username-password pair or user is disabled.')
  t.assert(wrong.exitCode === 1)
  t.assert(wrong.output.includes('redis refused the user or the password of redis.url'))
}
