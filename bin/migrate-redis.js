#!/usr/bin/env node

/**
 * Migrate the redis keys of a 0.11 deployment to the current layout (see `src/redis/migrate.js`).
 * Run it once, after every server and worker of the old release has stopped and before the first
 * one of the new release starts. It reads `REDIS` and `REDIS_PREFIX`, like the other bin scripts.
 */

import * as env from 'lib0/environment'
import { createClient } from 'redis'
import { migrate } from '../src/redis/migrate.js'
import { logger, describeUrl } from '../src/logger.js'

const log = logger.child({ module: 'migrate' })

const url = env.ensureConf('redis')
const prefix = env.getConf('redis-prefix') || 'yhub'
const client = createClient({ url })
await client.connect()
log.info({ redis: describeUrl(url), prefix }, 'migrating redis keys')
const stats = await migrate(client, prefix)
client.destroy()
log.info(stats, 'migration done')

process.exit(stats.conflicts > 0 ? 1 : 0)
