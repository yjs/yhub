/**
 * Builds a y/hub configuration from environment variables (or the equivalent `--kebab-case`
 * cli parameters). This is what `bin/yhub.js`, `bin/server.js` and `bin/worker.js` use.
 *
 * See `.env.template` for the full list of supported variables, and `./env-conf.js` for how they
 * are read.
 */

import * as env from 'lib0/environment'
import * as number from 'lib0/number'
import * as random from 'lib0/random'
import { S3PersistenceV1 } from '@y/hub/plugins/s3'
import { createAuthPlugin } from '../src/auth.js'
import { logger } from '../src/logger.js'
import { redisFromEnv, postgresFromEnv, s3ClientConfFromEnv, redisCredentials, portFromEnv, logLevelFromEnv } from './env-conf.js'

logger.level = logLevelFromEnv()

const userIdChoices = [
  'Calvin Hobbes',
  'Charlie Brown',
  'Dilbert Adams',
  'Garfield'
]

/**
 * How long `YHub.destroy` waits for running tasks and closing connections on SIGTERM/SIGINT - an
 * upper bound, the shutdown is over as soon as they are done. 15s plus the ~10s of pending S3
 * deletes fits kubernetes' default grace period of 30s.
 */
export const shutdownDrainMs = number.parseInt(env.getConf('yhub-shutdown-drain-ms') || '15000')

/**
 * @type {import('../src/permissions.js').DocumentPermissionsV1}
 */
const documentGrant = {
  type: 'permissions:document:v1',
  ydoc: 'cru-',
  awareness: '-ru-',
  history: { from: 0, rollback: true, prune: true, version: 'crud', publish: true },
  delete: ['soft'],
  endpoint: { '*': 'crud' }
}

const bucket = env.getConf('yhub-s3-bucket') || null
// what YHUB_REDIS_URL names: the node ('standalone', the default), one node of a cluster
// ('cluster'), or one sentinel ('sentinel')
const redisMode = env.getConf('yhub-redis-mode') || undefined
// a cluster and sentinels take several urls, separated by commas: yhub asks them one after the other
const redis = redisFromEnv({ list: redisMode === 'cluster' || redisMode === 'sentinel' })
const postgres = postgresFromEnv()
const sentinelCredentials = redisCredentials(undefined, env.getConf('yhub-redis-sentinel-password') || undefined)
const corsOrigin = env.getConf('yhub-server-cors-origin') || null

/**
 * @type {import('../src/types.js').YHubConfig}
 */
export const conf = {
  redis: /** @type {import('../src/types.js').YHubConfig['redis']} */ ({
    url: redis.url,
    clientOptions: redis.clientOptions,
    mode: redisMode,
    ...(redisMode !== 'sentinel'
      ? {}
      : {
          sentinelName: env.ensureConf('yhub-redis-sentinel-name'),
          // only if the sentinels ask for a password of their own
          sentinelOptions: sentinelCredentials == null ? undefined : { sentinelClientOptions: { credentialsProvider: sentinelCredentials } }
        }),
    prefix: env.getConf('yhub-redis-prefix') || 'yhub',
    minMessageLifetime: number.parseInt(env.getConf('yhub-redis-min-message-lifetime') || '60000')
  }),
  postgres: postgres.url,
  postgresOptions: postgres.options,
  auth: createAuthPlugin({
    // Open demo server: the userid is taken straight from the connection
    // string (e.g. ws://host/ws/:org/:docid?userid=alice). Attributions are
    // saved against this userid. Falls back to a random name when omitted.
    authenticate: async (_yhub, req) => {
      const userid = req.getQuery('userid')
      return { userid: userid || random.oneOf(userIdChoices) }
    },
    // this demo configuration grants everyone full document access - including the
    // destructive permissions the old blanket 'rw' implied. It answers no org/branch/global
    // permissions, so the routes of those scopes (the built-in updated listings) answer 500.
    // The batch check (`filterAuthorizedDocuments`) defaults to asking this getter.
    getDocumentPermissions: async (_yhub, docRefs) => docRefs.map(resource => ({ resource, permissions: documentGrant }))
  }),
  useYNative: ['true', '1'].includes(env.getConf('yhub-use-y-native') ?? ''),
  persistence: bucket == null
    ? []
    : [
        new S3PersistenceV1({ bucket, client: s3ClientConfFromEnv() })
      ],
  server: {
    port: portFromEnv('port') ?? 4400,
    // YHUB_SERVER_CORS_ORIGIN unset leaves cors unset: same-origin pages and non-browser clients
    // only. A comma-separated value becomes an allowlist, '*' opens the api to every origin - the
    // latter is safe here only because `credentials` stays off; browsers reject that pair.
    cors: corsOrigin === null ? undefined : { origin: corsOrigin.includes(',') ? corsOrigin.split(',').map(origin => origin.trim()).filter(origin => origin !== '') : corsOrigin.trim() }
  },
  worker: {
    taskConcurrency: 5,
    taskDebounce: number.parseInt(env.getConf('yhub-worker-task-debounce') || '10000')
  }
}
