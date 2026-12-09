#!/usr/bin/env node

/**
 * Migrate the redis keys of a 0.11 deployment to the current layout (see `src/redis/migrate.js`).
 * Run it once, after every server and worker of the old release has stopped and before the first
 * one of the new release starts. Like the other bin scripts, it reads the redis connection
 * (`YHUB_REDIS_URL`, or its parts) and `YHUB_REDIS_PREFIX`. If it fails, every update that is not
 * yet persisted in PostgreSQL and S3 may be lost: DEPLOYMENT.md, "Upgrading from 0.11", says how
 * to go about it.
 */

import * as env from 'lib0/environment'
import { createClient } from 'redis'
import { migrate } from '../src/redis/migrate.js'
import { logger, describeUrl } from '../src/logger.js'
import { redisFromEnv, logLevelFromEnv } from './env-conf.js'

const log = logger.child({ module: 'migrate' })

logger.level = logLevelFromEnv()
const redis = redisFromEnv()
const url = /** @type {string} */ (redis.url)
const prefix = env.getConf('yhub-redis-prefix') || 'yhub'
const client = createClient({ ...redis.clientOptions, url })
await client.connect()
log.info({ redis: describeUrl(url), prefix }, 'migrating redis keys')
const stats = await migrate(client, prefix)
client.destroy()
log.info(stats, 'migration done')

process.exit(stats.conflicts > 0 ? 1 : 0)
