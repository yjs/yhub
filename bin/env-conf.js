import * as env from 'lib0/environment'

/**
 * yhub's configuration from the environment. `.env.template` lists every variable.
 *
 * A variable is named after the part of yhub it configures: `YHUB_*` for what the server and the
 * worker share, `YHUB_SERVER_*` for the server (`YHUB_SERVER_WS_*` for its websocket messages),
 * `YHUB_WORKER_*` for the worker. Each one can also be given as a `--kebab-case` cli parameter.
 *
 * The connection to a service `<NAME>` is a url, `YHUB_<NAME>_URL` (S3: `YHUB_S3_ENDPOINT`), and
 * the parts `YHUB_<NAME>_HOST`, `_PORT`, `_USERNAME` and `_PASSWORD`. A part fills in what the url
 * leaves out, and a part that disagrees with the url is an error - neither silently wins. The
 * credentials are taken out of the url, so the url can be logged. They reach the client only in a
 * provider function, so that no object yhub keeps holds them.
 *
 * Kubernetes sets `<SERVICE>_PORT=tcp://<ip>:<port>` in every pod of a namespace that has a Service
 * named `<service>`. So yhub never names a variable `YHUB_PORT*`, `*_SERVICE_HOST`,
 * `*_SERVICE_PORT*` or `*_PORT_<n>_TCP*`, and reads every `*_PORT` with `parsePort`.
 */

/**
 * @typedef {(name: string) => string | null} GetConf
 */

/**
 * @param {string} name - kebab-case, e.g. `yhub-redis-url`
 */
const varName = name => name.toUpperCase().replaceAll('-', '_')

/**
 * @param {string} name - the variable, e.g. `YHUB_REDIS_PORT`
 * @param {string} value
 * @return {number}
 */
export const parsePort = (name, value) => {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    const service = name.slice(0, -'_PORT'.length).toLowerCase().replaceAll('_', '-')
    throw new Error(`${name} is a url, not a port - what Kubernetes sets for a Service named ${service}. Set enableServiceLinks: false in the pod spec, or rename the Service.`)
  }
  const port = Number(value)
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new Error(`${name} must be a port number`)
  return port
}

/**
 * @param {string} name - kebab-case, e.g. `port`
 * @param {GetConf} [getConf]
 * @return {number | undefined}
 */
export const portFromEnv = (name, getConf = env.getConf) => {
  const value = getConf(name)
  return value ? parsePort(varName(name), value) : undefined
}

/**
 * The port a url names explicitly. `URL` hides one that is the default of a special scheme
 * (`https://host:443`), so it is read from the string as well.
 *
 * @param {URL} url
 * @param {string} value - the string `url` was parsed from
 */
const writtenPort = (url, value) => url.port || value.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#]*@)?(?:\[[^\]]*\]|[^:/?#]*):(\d+)/i)?.[1]

/**
 * @param {string} name - the variable
 * @param {string} value
 */
const parseUrl = (name, value) => {
  const url = URL.parse(value)
  // the value never goes into the message: it may carry a password
  if (url == null) throw new Error(`${name} is not a url`)
  return url
}

/**
 * The connection to the service `name`, from `YHUB_<NAME>_URL` (or `_ENDPOINT`), `_HOST`, `_PORT`,
 * `_USERNAME` and `_PASSWORD`. Empty values count as unset.
 *
 * - `_HOST`: the host of the url. Without a url it makes one: `<scheme>://<host>`.
 * - `_PORT`: the port of a url that names none. A url that names another one is an error.
 * - `_USERNAME`, `_PASSWORD`: the credentials, also those a url names. Different ones are an error.
 *
 * Internal: the credentials go straight into a provider (`redisFromEnv`, `postgresFromEnv`).
 *
 * @param {string} name - e.g. `redis`
 * @param {object} opts
 * @param {string} opts.scheme - of a url made from `_HOST`
 * @param {'url'|'endpoint'} [opts.url] - the name of the url variable
 * @param {boolean} [opts.list] - the url may be several, separated by commas
 * @param {boolean} [opts.credentials] - false: the credentials are configured elsewhere (S3)
 * @param {GetConf} [opts.getConf]
 * @return {{ urls: Array<string>, username: string | undefined, password: string | undefined }} the
 * urls without credentials, none if neither the url nor the host is set
 */
export const connectionFromEnv = (name, { scheme, url: urlName = 'url', list = false, credentials = true, getConf = env.getConf }) => {
  /**
   * @param {string} part
   */
  const get = part => getConf(`yhub-${name}-${part}`) || undefined
  /**
   * @param {string} part
   */
  const nameOf = part => varName(`yhub-${name}-${part}`)
  const urlValue = get(urlName)
  const host = get('host')
  const portValue = get('port')
  const port = portValue == null ? undefined : parsePort(nameOf('port'), portValue)
  let username = credentials ? get('username') : undefined
  let password = credentials ? get('password') : undefined
  /** @type {string | undefined} */
  let hostname
  if (host != null) {
    const parsed = URL.parse(`${scheme}://${host}`)
    if (parsed == null || parsed.port !== '' || parsed.username !== '' || parsed.password !== '' || !['', '/'].includes(parsed.pathname)) throw new Error(`${nameOf('host')} must be a host name`)
    hostname = parsed.hostname
  }
  if (urlValue == null) {
    if (hostname == null) {
      if (port != null) throw new Error(`${nameOf('port')} needs ${nameOf(urlName)} or ${nameOf('host')}`)
      return { urls: [], username, password }
    }
    const url = new URL(`${scheme}://${hostname}`)
    if (port != null) url.port = port.toString()
    return { urls: [url.href], username, password }
  }
  const urls = (list ? urlValue.split(',').map(value => value.trim()) : [urlValue]).map(value => {
    const url = parseUrl(nameOf(urlName), value)
    if (hostname != null && url.hostname !== hostname) throw new Error(`${nameOf('host')} is ${hostname}, but ${nameOf(urlName)} names the host ${url.hostname}`)
    const written = writtenPort(url, value)
    if (port != null) {
      if (written != null && Number(written) !== port) throw new Error(`${nameOf('port')} is ${port}, but ${nameOf(urlName)} names the port ${written}`)
      url.port = port.toString()
    }
    const urlUsername = decodeURIComponent(url.username) || undefined
    const urlPassword = decodeURIComponent(url.password) || undefined
    if (!credentials && (urlUsername != null || urlPassword != null)) throw new Error(`${nameOf(urlName)} must not contain credentials`)
    if (urlUsername != null) {
      if (username != null && username !== urlUsername) throw new Error(`${nameOf('username')} and the user of ${nameOf(urlName)} differ`)
      username = urlUsername
    }
    if (urlPassword != null) {
      if (password != null && password !== urlPassword) throw new Error(`${nameOf('password')} and the password of ${nameOf(urlName)} differ`)
      password = urlPassword
    }
    url.username = ''
    url.password = ''
    return url.href
  })
  return { urls, username, password }
}

/**
 * node-redis's credentials provider: the credentials stay in its closure.
 *
 * @param {string | undefined} username
 * @param {string | undefined} password
 * @return {import('redis').RedisClientOptions['credentialsProvider']}
 */
export const redisCredentials = (username, password) => username == null && password == null
  ? undefined
  : { type: 'async-credentials-provider', credentials: async () => ({ username, password }) }

/**
 * The redis connection: `YHUB_REDIS_URL`, `_HOST`, `_PORT`, `_USERNAME`, `_PASSWORD`.
 *
 * @param {object} [opts]
 * @param {boolean} [opts.list] - a cluster or sentinels: `YHUB_REDIS_URL` may name several,
 * separated by commas, and `url` is a list
 * @param {GetConf} [opts.getConf]
 */
export const redisFromEnv = ({ list = false, getConf = env.getConf } = {}) => {
  const { urls, username, password } = connectionFromEnv('redis', { scheme: 'redis', list, getConf })
  if (urls.length === 0) throw new Error('Set YHUB_REDIS_URL or YHUB_REDIS_HOST')
  const credentialsProvider = redisCredentials(username, password)
  return {
    url: list ? urls : urls[0],
    /** @type {{ credentialsProvider?: import('redis').RedisClientOptions['credentialsProvider'] }} */
    clientOptions: credentialsProvider == null ? {} : { credentialsProvider }
  }
}

/**
 * The postgres connection: `YHUB_POSTGRES_URL`, `_HOST`, `_PORT`, `_USERNAME`, `_PASSWORD`.
 * postgres.js asks the `password` function for the password at every connection.
 *
 * @param {object} [opts]
 * @param {GetConf} [opts.getConf]
 */
export const postgresFromEnv = ({ getConf = env.getConf } = {}) => {
  const { urls: [url], username, password } = connectionFromEnv('postgres', { scheme: 'postgres', getConf })
  if (url == null) throw new Error('Set YHUB_POSTGRES_URL or YHUB_POSTGRES_HOST')
  return {
    url,
    /** @type {{ username?: string, password?: () => string }} */
    options: { username, password: password == null ? undefined : () => password }
  }
}

/**
 * `url` with another database.
 *
 * @param {string} url
 * @param {string} database
 */
export const withDatabase = (url, database) => {
  const u = new URL(url)
  u.pathname = '/' + database
  return u.href
}

/**
 * The `client` configuration of `S3PersistenceV1`: `YHUB_S3_ENDPOINT`, `_HOST`, `_PORT`,
 * `YHUB_S3_REGION`, `YHUB_S3_FORCE_PATH_STYLE`, `YHUB_S3_ACCESS_KEY` and `YHUB_S3_SECRET_KEY`. What
 * is unset is left to the plugin's defaults (for a store other than AWS S3: region `us-east-1`,
 * path-style urls) and the SDK's: `AWS_REGION`, `AWS_ENDPOINT_URL_S3`, and its credential chain
 * (`AWS_ACCESS_KEY_ID`, profiles, IAM roles).
 *
 * @param {object} [opts]
 * @param {GetConf} [opts.getConf]
 * @return {import('@aws-sdk/client-s3').S3ClientConfig}
 */
export const s3ClientConfFromEnv = ({ getConf = env.getConf } = {}) => {
  const { urls: [endpoint] } = connectionFromEnv('s3', { scheme: 'https', url: 'endpoint', credentials: false, getConf })
  const accessKeyId = getConf('yhub-s3-access-key') || undefined
  const secretAccessKey = getConf('yhub-s3-secret-key') || undefined
  if ((accessKeyId == null) !== (secretAccessKey == null)) throw new Error('Set both YHUB_S3_ACCESS_KEY and YHUB_S3_SECRET_KEY, or neither')
  const pathStyle = getConf('yhub-s3-force-path-style') || undefined
  return {
    endpoint,
    region: getConf('yhub-s3-region') || undefined,
    // unset: the plugin's default, path-style for every endpoint but AWS S3
    forcePathStyle: pathStyle == null ? undefined : pathStyle === 'true',
    credentials: accessKeyId == null || secretAccessKey == null ? undefined : async () => ({ accessKeyId, secretAccessKey })
  }
}

/**
 * The level of yhub's logger, `YHUB_LOG_LEVEL`: trace, debug, info, warn, error, fatal or silent.
 * The library reads no environment variable - set the exported `logger.level` to this.
 *
 * @param {GetConf} [getConf]
 */
export const logLevelFromEnv = (getConf = env.getConf) => getConf('yhub-log-level') || 'info'
