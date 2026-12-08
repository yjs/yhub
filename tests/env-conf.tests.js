import * as fs from 'node:fs'
import * as t from 'lib0/testing'
import { connectionFromEnv, redisFromEnv, postgresFromEnv, s3ClientConfFromEnv, withDatabase, portFromEnv } from '../bin/env-conf.js'

const password = 'sup3r@secret/'

/**
 * A `getConf` that reads `vars` instead of the environment.
 *
 * @param {Record<string, string>} vars
 * @return {import('../bin/env-conf.js').GetConf}
 */
const fromVars = vars => name => vars[name.toUpperCase().replaceAll('-', '_')] ?? null

/**
 * @param {Record<string, string>} vars
 * @param {object} [opts]
 * @param {boolean} [opts.list]
 */
const redis = (vars, opts = {}) => connectionFromEnv('redis', { scheme: 'redis', getConf: fromVars(vars), ...opts })

/**
 * Throws, and the message names `expected` but never the password.
 *
 * @param {() => any} f
 * @param {string} expected
 */
const throwsWith = (f, expected) => {
  try {
    f()
  } catch (err) {
    const message = /** @type {Error} */ (err).message
    t.assert(message.includes(expected), message)
    t.assert(!message.includes(password) && !message.includes(encodeURIComponent(password)), 'no password in the message')
    return
  }
  t.fail(`expected an error with "${expected}"`)
}

/**
 * The url is the base, the parts fill in what it leaves out.
 *
 * @param {t.TestCase} _tc
 */
export const testUrlAndParts = _tc => {
  t.compare(redis({ YHUB_REDIS_URL: 'redis://localhost:6379' }), { urls: ['redis://localhost:6379'], username: undefined, password: undefined })
  t.compare(redis({ YHUB_REDIS_HOST: 'localhost', YHUB_REDIS_PORT: '6380' }).urls, ['redis://localhost:6380'])
  t.compare(redis({ YHUB_REDIS_HOST: 'localhost' }).urls, ['redis://localhost'])
  t.compare(redis({ YHUB_REDIS_URL: 'redis://localhost', YHUB_REDIS_PORT: '6380' }).urls, ['redis://localhost:6380'])
  // the same value twice is fine
  t.compare(redis({ YHUB_REDIS_URL: 'redis://localhost:6380', YHUB_REDIS_PORT: '6380', YHUB_REDIS_HOST: 'localhost' }).urls, ['redis://localhost:6380'])
  // nothing configured, empty counts as unset
  t.compare(redis({}).urls, [])
  t.compare(redis({ YHUB_REDIS_URL: '', YHUB_REDIS_PORT: '' }).urls, [])
  // the database, the query and rediss: stay
  t.compare(redis({ YHUB_REDIS_URL: 'rediss://cache.example.com/2', YHUB_REDIS_PORT: '6380' }).urls, ['rediss://cache.example.com:6380/2'])
  t.compare(connectionFromEnv('postgres', { scheme: 'postgres', getConf: fromVars({ YHUB_POSTGRES_URL: 'postgres://db/app?sslmode=require', YHUB_POSTGRES_PORT: '5433' }) }).urls, ['postgres://db:5433/app?sslmode=require'])
}

/**
 * A part that disagrees with the url is an error - neither silently wins.
 *
 * @param {t.TestCase} _tc
 */
export const testConflicts = _tc => {
  throwsWith(() => redis({ YHUB_REDIS_URL: 'redis://localhost:6379', YHUB_REDIS_PORT: '6380' }), 'YHUB_REDIS_PORT is 6380, but YHUB_REDIS_URL names the port 6379')
  throwsWith(() => redis({ YHUB_REDIS_URL: 'redis://localhost', YHUB_REDIS_HOST: 'cache' }), 'YHUB_REDIS_HOST is cache, but YHUB_REDIS_URL names the host localhost')
  // `URL` hides the default port of https, the string does not
  throwsWith(() => connectionFromEnv('s3', { scheme: 'https', url: 'endpoint', getConf: fromVars({ YHUB_S3_ENDPOINT: 'https://s3.example.com:443', YHUB_S3_PORT: '9000' }) }), 'YHUB_S3_PORT is 9000, but YHUB_S3_ENDPOINT names the port 443')
  throwsWith(() => redis({ YHUB_REDIS_PORT: '6379' }), 'YHUB_REDIS_PORT needs YHUB_REDIS_URL or YHUB_REDIS_HOST')
  throwsWith(() => redis({ YHUB_REDIS_HOST: 'localhost:6379' }), 'YHUB_REDIS_HOST must be a host name')
  throwsWith(() => redis({ YHUB_REDIS_URL: `redis://:${encodeURIComponent(password)}@local host` }), 'YHUB_REDIS_URL is not a url')
}

/**
 * Kubernetes sets `<SERVICE>_PORT=tcp://<ip>:<port>` for every Service of the namespace - for one
 * named `yhub-redis`, the variable yhub reads.
 *
 * @param {t.TestCase} _tc
 */
export const testPortValues = _tc => {
  throwsWith(() => redis({ YHUB_REDIS_URL: 'redis://localhost', YHUB_REDIS_PORT: 'tcp://10.0.0.11:6379' }), 'a Service named yhub-redis. Set enableServiceLinks: false')
  throwsWith(() => portFromEnv('port', fromVars({ PORT: 'tcp://10.0.0.11:4400' })), 'PORT is a url')
  throwsWith(() => redis({ YHUB_REDIS_URL: 'redis://localhost', YHUB_REDIS_PORT: 'six' }), 'YHUB_REDIS_PORT must be a port number')
  throwsWith(() => redis({ YHUB_REDIS_URL: 'redis://localhost', YHUB_REDIS_PORT: '70000' }), 'YHUB_REDIS_PORT must be a port number')
  t.assert(portFromEnv('port', fromVars({ PORT: '4400' })) === 4400)
  t.assert(portFromEnv('port', fromVars({})) === undefined)
}

/**
 * The credentials come from the parts or from the url, and never stay in the url.
 *
 * @param {t.TestCase} _tc
 */
export const testCredentials = _tc => {
  t.compare(redis({ YHUB_REDIS_URL: 'redis://localhost:6379', YHUB_REDIS_PASSWORD: password }), { urls: ['redis://localhost:6379'], username: undefined, password })
  t.compare(redis({ YHUB_REDIS_URL: `redis://alice:${encodeURIComponent(password)}@localhost:6379` }), { urls: ['redis://localhost:6379'], username: 'alice', password })
  t.compare(redis({ YHUB_REDIS_URL: `redis://alice:${encodeURIComponent(password)}@localhost`, YHUB_REDIS_USERNAME: 'alice', YHUB_REDIS_PASSWORD: password }).password, password)
  throwsWith(() => redis({ YHUB_REDIS_URL: `redis://:${encodeURIComponent(password)}@localhost`, YHUB_REDIS_PASSWORD: 'other' }), 'YHUB_REDIS_PASSWORD and the password of YHUB_REDIS_URL differ')
  throwsWith(() => redis({ YHUB_REDIS_URL: 'redis://alice@localhost', YHUB_REDIS_USERNAME: 'bob' }), 'YHUB_REDIS_USERNAME and the user of YHUB_REDIS_URL differ')
  // the keys of S3 are not parts of its url
  throwsWith(() => s3ClientConfFromEnv({ getConf: fromVars({ YHUB_S3_ENDPOINT: `http://key:${encodeURIComponent(password)}@localhost:9000` }) }), 'YHUB_S3_ENDPOINT must not contain credentials')
  throwsWith(() => s3ClientConfFromEnv({ getConf: fromVars({ YHUB_S3_ACCESS_KEY: 'key' }) }), 'Set both YHUB_S3_ACCESS_KEY and YHUB_S3_SECRET_KEY')
}

/**
 * In a cluster or with sentinels, the url may name several: every part applies to each.
 *
 * @param {t.TestCase} _tc
 */
export const testSeedList = _tc => {
  t.compare(redis({ YHUB_REDIS_URL: 'redis://a, redis://b:7001', YHUB_REDIS_PASSWORD: password }, { list: true }), { urls: ['redis://a', 'redis://b:7001'], username: undefined, password })
  t.compare(redis({ YHUB_REDIS_URL: 'redis://a,redis://b', YHUB_REDIS_PORT: '7000' }, { list: true }).urls, ['redis://a:7000', 'redis://b:7000'])
  throwsWith(() => redis({ YHUB_REDIS_URL: 'redis://a:7000,redis://b:7001', YHUB_REDIS_PORT: '7000' }, { list: true }), 'YHUB_REDIS_URL names the port 7001')
  throwsWith(() => redis({ YHUB_REDIS_URL: `redis://:${encodeURIComponent(password)}@a,redis://:other@b` }, { list: true }), 'differ')
}

/**
 * The clients get the credentials in a function - nothing that can be logged or serialized holds
 * them.
 *
 * @param {t.TestCase} _tc
 */
export const testProviders = async _tc => {
  const r = redisFromEnv({ getConf: fromVars({ YHUB_REDIS_URL: `redis://alice:${encodeURIComponent(password)}@localhost:6379` }) })
  t.assert(r.url === 'redis://localhost:6379')
  t.assert(!JSON.stringify(r).includes(password))
  const provider = /** @type {any} */ (r.clientOptions.credentialsProvider)
  t.compare(await provider.credentials(), { username: 'alice', password })
  t.compare(redisFromEnv({ getConf: fromVars({ YHUB_REDIS_HOST: 'localhost' }) }), { url: 'redis://localhost', clientOptions: {} })
  t.compare(redisFromEnv({ list: true, getConf: fromVars({ YHUB_REDIS_HOST: 'localhost' }) }).url, ['redis://localhost'])
  const p = postgresFromEnv({ getConf: fromVars({ YHUB_POSTGRES_URL: 'postgres://localhost/yhub', YHUB_POSTGRES_PORT: '5433', YHUB_POSTGRES_USERNAME: 'yhub', YHUB_POSTGRES_PASSWORD: password }) })
  t.assert(p.url === 'postgres://localhost:5433/yhub')
  t.assert(!JSON.stringify(p).includes(password))
  t.assert(p.options.username === 'yhub' && p.options.password?.() === password)
  t.assert(withDatabase(p.url, 'yhub-testing') === 'postgres://localhost:5433/yhub-testing')
  const s3 = s3ClientConfFromEnv({ getConf: fromVars({ YHUB_S3_ENDPOINT: 'http://localhost', YHUB_S3_PORT: '9000', YHUB_S3_ACCESS_KEY: 'key', YHUB_S3_SECRET_KEY: password }) })
  t.assert(s3.endpoint === 'http://localhost:9000/')
  t.assert(!JSON.stringify(s3).includes(password))
  t.compare(await /** @type {any} */ (s3.credentials)(), { accessKeyId: 'key', secretAccessKey: password })
  t.compare(s3ClientConfFromEnv({ getConf: fromVars({}) }), { endpoint: undefined, region: undefined, forcePathStyle: undefined, credentials: undefined })
  t.fails(() => redisFromEnv({ getConf: fromVars({}) }))
  t.fails(() => postgresFromEnv({ getConf: fromVars({}) }))
}

/**
 * The library reads no environment variable: `createYHub(conf)` takes everything from its config,
 * and only `bin/` reads the environment. The exception is node's own `NODE_OPTIONS`, which tells
 * the compute pool that a heap flag overrides its `resourceLimits`.
 *
 * @param {t.TestCase} _tc
 */
export const testLibraryReadsNoEnv = _tc => {
  const src = new URL('../src/', import.meta.url)
  const files = /** @type {Array<string>} */ (fs.readdirSync(src, { recursive: true })).filter(f => f.endsWith('.js'))
  t.assert(files.length > 10)
  for (const f of files) {
    const code = fs.readFileSync(new URL(f, src), 'utf8')
    t.assert(!/lib0\/environment|process\.env(?!\.NODE_OPTIONS)|process\.argv/.test(code), `src/${f} reads the environment`)
  }
}
