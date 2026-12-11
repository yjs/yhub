#!/usr/bin/env node

/**
 * Allocates a block of host ports for this worktree, so that several worktrees of this repo
 * can run their dev infrastructure (valkey / postgres / s3) and their test suites side by
 * side without ever touching each other's data.
 *
 * The block is derived from a hash of the worktree path and claimed in
 * `~/.cache/yhub/dev-ports/{base}`. The allocation is written to the managed section at the
 * bottom of `.env` - everything above that section is yours and is preserved.
 *
 *   node scripts/dev-env.js            # ensure an allocation, write .env
 *   node scripts/dev-env.js --up       # ... + start the dev infrastructure + init databases + migrate redis keys of 0.11
 *   node scripts/dev-env.js --up --cluster  # ... + a redis cluster (also with TEST_CLUSTER=true)
 *   node scripts/dev-env.js --up --sentinel # ... + a primary, a replica and three sentinels (also with TEST_SENTINEL=true)
 *   node scripts/dev-env.js --down     # stop the dev infrastructure (keeps volumes)
 *   node scripts/dev-env.js --release  # stop, drop volumes, give the port block back
 *   node scripts/dev-env.js --force    # re-derive and rewrite even if .env is still valid
 */

import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { execFileSync } from 'node:child_process'
import * as env from 'lib0/environment'
import * as fnv1a from 'lib0/hash/fnv1a'
import * as number from 'lib0/number'
import * as promise from 'lib0/promise'
import { createClient } from 'redis'

const root = path.resolve(import.meta.dirname, '..')
const blockSize = 16
// the range starts above the well-known default port (4400) and ends far below the ephemeral
// port range (32768+), so that outgoing connections never squat an allocated block
const rangeStart = number.parseInt(env.getConf('dev-port-start') || '4416')
const numBlocks = number.parseInt(env.getConf('dev-port-blocks') || '32')
// the servers of the test suite (`tests/utils.js`) need more ports than a block has left: every
// block gets `testPorts` of them in a range of its own, from `testRangeStart` on
const testRangeStart = 20000
const testPorts = 32
const claimDir = path.join(os.homedir(), '.cache/yhub/dev-ports')
const marker = '# --- managed by scripts/dev-env.js - everything below is overwritten ---'

/**
 * @param {number} port
 * @return {Promise<boolean>}
 */
const isFree = port => promise.create(resolve => {
  const server = net.createServer()
  server.once('error', () => resolve(false))
  // 0.0.0.0 because that is where the container runtime publishes ports
  server.listen({ port, host: '0.0.0.0', exclusive: true }, () => server.close(() => resolve(true)))
})

/**
 * @param {number} base
 */
const claimFile = base => path.join(claimDir, `${base}`)

/**
 * Claim the block starting at `base`. A block that is already ours is accepted without
 * probing - its ports are busy precisely because our own containers are running.
 *
 * @param {number} base
 * @return {Promise<boolean>}
 */
const tryClaim = async base => {
  const f = claimFile(base)
  const owner = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : null
  if (owner === root) return true
  if (owner != null && fs.existsSync(owner)) return false
  for (let i = 0; i < blockSize; i++) {
    if (!(await isFree(base + i))) return false
  }
  // the worktree that owned this block is gone
  owner != null && fs.rmSync(f, { force: true })
  try {
    fs.writeFileSync(f, root, { flag: 'wx' })
  } catch (err) {
    return false // another worktree won the race
  }
  return true
}

/**
 * @return {Promise<number>}
 */
const allocate = async () => {
  const start = fnv1a.digestString(root) % numBlocks
  for (let i = 0; i < numBlocks; i++) {
    const base = rangeStart + ((start + i) % numBlocks) * blockSize
    if (await tryClaim(base)) return base
  }
  throw new Error(`no free port block in ${rangeStart}-${rangeStart + numBlocks * blockSize - 1}. Widen the range with DEV_PORT_BLOCKS.`)
}

/**
 * @param {number} base
 */
const release = base => {
  const f = claimFile(base)
  fs.existsSync(f) && fs.readFileSync(f, 'utf8').trim() === root && fs.rmSync(f)
}

/**
 * The variables of earlier releases, and what replaced them. yhub ignores them; `writeEnv` renames
 * them in `.env`.
 *
 * @type {Record<string, string>}
 */
const renamedEnv = {
  REDIS: 'YHUB_REDIS_URL',
  REDIS_MODE: 'YHUB_REDIS_MODE',
  REDIS_SENTINEL_NAME: 'YHUB_REDIS_SENTINEL_NAME',
  REDIS_SENTINEL_PASSWORD: 'YHUB_REDIS_SENTINEL_PASSWORD',
  REDIS_PREFIX: 'YHUB_REDIS_PREFIX',
  REDIS_MIN_MESSAGE_LIFETIME: 'YHUB_REDIS_MIN_MESSAGE_LIFETIME',
  REDIS_TASK_DEBOUNCE: 'YHUB_WORKER_TASK_DEBOUNCE',
  POSTGRES: 'YHUB_POSTGRES_URL',
  POSTGRES_TESTING: 'TEST_POSTGRES_DATABASE',
  S3_ENDPOINT: 'YHUB_S3_ENDPOINT',
  S3_REGION: 'YHUB_S3_REGION',
  S3_FORCE_PATH_STYLE: 'YHUB_S3_FORCE_PATH_STYLE',
  S3_ACCESS_KEY: 'YHUB_S3_ACCESS_KEY',
  S3_SECRET_KEY: 'YHUB_S3_SECRET_KEY',
  S3_YHUB_BUCKET: 'YHUB_S3_BUCKET',
  S3_YHUB_TEST_BUCKET: 'TEST_S3_BUCKET',
  CORS_ORIGIN: 'YHUB_SERVER_CORS_ORIGIN',
  LOG_LEVEL: 'YHUB_LOG_LEVEL',
  SHUTDOWN_DRAIN_MS: 'YHUB_SHUTDOWN_DRAIN_MS',
  USE_Y_NATIVE: 'YHUB_USE_Y_NATIVE'
}

/**
 * Rewrite the managed section of `.env`, preserving everything the user put above it. Managed
 * keys are also stripped from the user section, so a stale hand-written `YHUB_POSTGRES_URL` can
 * never shadow the derived one. A variable of an earlier release is renamed (`renamedEnv`).
 *
 * @param {Array<[string,string|number]>} vars
 */
const writeEnv = vars => {
  const file = path.join(root, '.env')
  const prev = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : fs.readFileSync(path.join(root, '.env.template'), 'utf8')
  const managedKeys = new Set(vars.map(([k]) => k))
  const body = prev.split(marker)[0].split('\n').map(line => {
    const key = line.split('=')[0].trim()
    if (!line.includes('=') || renamedEnv[key] == null) return line
    console.log(`.env: renamed ${key} to ${renamedEnv[key]}`)
    return renamedEnv[key] + line.slice(line.indexOf('='))
  }).filter(line => !managedKeys.has(line.split('=')[0].trim())).join('\n').trimEnd()
  fs.writeFileSync(file, `${body}\n\n${marker}\n${vars.map(([k, v]) => `${k}=${v}`).join('\n')}\n`)
}

fs.mkdirSync(claimDir, { recursive: true })

const envFile = path.join(root, '.env')
// YHUB_PORT_BASE: its earlier name
const prevMatch = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8').match(/^(?:DEV|YHUB)_PORT_BASE=(\d+)$/m) : null
const prevBase = prevMatch ? number.parseInt(prevMatch[1]) : null
// .env is never trusted on its own - the claim registry decides whether we may keep the block
const base = (!env.hasParam('--force') && prevBase != null && await tryClaim(prevBase)) ? prevBase : await allocate()
prevBase != null && prevBase !== base && release(prevBase)

const project = `yhub-${path.basename(root).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${base}`
// the block is taken: the three nodes of the redis cluster (`npm run test:cluster`) get the same
// offsets in a range of their own, which no block reaches
const clusterPorts = [0, 1, 2].map(i => base + 10000 + i)
const withCluster = env.hasParam('--cluster') || env.getConf('test-cluster') === 'true'
// the primary, its replica and the three sentinels of `npm run test:sentinel`, in the same range
const sentinelPorts = [0, 1, 2, 3, 4].map(i => base + 10010 + i)
// the first port of the test suite's servers
const testPort = testRangeStart + (base - rangeStart) / blockSize * testPorts
const withSentinel = env.hasParam('--sentinel') || env.getConf('test-sentinel') === 'true'
const profiles = [...(withCluster ? ['--profile', 'cluster'] : []), ...(withSentinel ? ['--profile', 'sentinel'] : [])]

// every port appears once: compose.yaml publishes the containers on the `*_PORT` variables, and
// yhub adds them to urls that name none
writeEnv([
  ['DEV_PORT_BASE', base],
  ['COMPOSE_PROJECT_NAME', project],
  // only compose.yaml reads these
  ['DEV_S3_CONSOLE_PORT', base + 4],
  ['DEV_DOCKER_PORT', base + 5],
  // yhub
  ['PORT', base],
  ['YHUB_REDIS_URL', 'redis://localhost'],
  ['YHUB_REDIS_PORT', base + 2],
  // the credentials compose.yaml gives the postgres container
  ['YHUB_POSTGRES_URL', 'postgres://yhub:yhub@localhost/yhub'],
  ['YHUB_POSTGRES_PORT', base + 1],
  ['YHUB_S3_ENDPOINT', 'http://localhost'],
  ['YHUB_S3_PORT', base + 3],
  // the test suite: its database on the same server, its redis cluster and sentinels
  ['TEST_PORT', testPort],
  ['TEST_POSTGRES_DATABASE', 'yhub-testing'],
  ...clusterPorts.map((port, i) => /** @type {[string, number]} */ ([`TEST_REDIS_CLUSTER_PORT_${i}`, port])),
  ...sentinelPorts.map((port, i) => /** @type {[string, number]} */ ([`TEST_REDIS_SENTINEL_PORT_${i}`, port]))
])

/**
 * @param {Array<string>} args
 */
const compose = args =>
  execFileSync('docker', ['compose', '--env-file', '.env', '-p', project, ...args], { cwd: root, stdio: 'inherit' })

/**
 * @return {Promise<boolean>} whether the redis cluster serves every slot
 */
const clusterReady = async () => {
  const client = createClient({ url: `redis://:yhub-dev@localhost:${clusterPorts[0]}`, socket: { reconnectStrategy: false } })
  client.on('error', () => {})
  try {
    await client.connect()
    return /cluster_state:ok/.test(/** @type {string} */ (await client.sendCommand(['CLUSTER', 'INFO'])))
  } catch (err) {
    return false
  } finally {
    client.destroy()
  }
}

/**
 * @return {Promise<boolean>} whether every sentinel knows the master, its replica and the other
 * two sentinels
 */
const sentinelReady = async () => (await promise.all(sentinelPorts.slice(2).map(async port => {
  const client = createClient({ url: `redis://:yhub-dev-sentinel@localhost:${port}`, socket: { reconnectStrategy: false } })
  client.on('error', () => {})
  try {
    await client.connect()
    const master = /** @type {Record<string, string>} */ (await client.sendCommand(['SENTINEL', 'MASTER', 'yhub']))
    return master.flags === 'master' && master['num-slaves'] === '1' && master['num-other-sentinels'] === '2'
  } catch (err) {
    return false
  } finally {
    client.destroy()
  }
}))).every(ok => ok)

/**
 * @param {number} port
 * @return {Promise<boolean>}
 */
const canConnect = port => promise.create(resolve => {
  const socket = net.connect({ port, host: '127.0.0.1' })
  const done = (/** @type {boolean} */ ok) => { socket.destroy(); resolve(ok) }
  socket.setTimeout(1000)
  socket.on('connect', () => done(true))
  socket.on('error', () => done(false))
  socket.on('timeout', () => done(false))
})

if (env.hasParam('--up')) {
  compose([...profiles, 'up', '-d', '--remove-orphans'])
  await promise.untilAsync(async () => (await promise.all([base + 1, base + 2, base + 3].map(canConnect))).every(ok => ok), 60000, 250)
  withCluster && await promise.untilAsync(clusterReady, 60000, 250)
  withSentinel && await promise.untilAsync(sentinelReady, 60000, 250)
  // postgres and the s3 store accept connections before they serve requests. init-db is idempotent,
  // so retrying it is both the readiness check and the initialization.
  await promise.untilAsync(async () => {
    try {
      execFileSync(process.execPath, ['--env-file', '.env', 'bin/init-db.js'], { cwd: root, stdio: 'inherit' })
      return true
    } catch (err) {
      return false
    }
  }, 60000, 1000)
  // A redis volume that 0.11 wrote to holds its keys, and this release does not start on those:
  // migrate them, as the standalone image does each time it starts. The dev prefix, and the two
  // prefixes the suite of 0.11 used. A run that finds nothing to do changes nothing.
  for (const prefix of [undefined, 'yhub:testing', 'yhub:testing:shutdown']) {
    execFileSync(process.execPath, ['--env-file', '.env', 'bin/migrate-redis.js'], { cwd: root, stdio: 'inherit', env: { ...process.env, YHUB_LOG_LEVEL: 'warn', ...(prefix == null ? {} : { YHUB_REDIS_PREFIX: prefix }) } })
  }
}

if (env.hasParam('--down')) compose(['--profile', 'cluster', '--profile', 'sentinel', 'down', '--remove-orphans'])

if (env.hasParam('--release')) {
  compose(['--profile', 'cluster', '--profile', 'sentinel', 'down', '-v', '--remove-orphans'])
  release(base)
}

console.log(`${project}: ports ${base}-${base + blockSize - 1}, test servers ${testPort}-${testPort + testPorts - 1}`)
