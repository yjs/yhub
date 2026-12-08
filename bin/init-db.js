#!/usr/bin/env node

import postgres from 'postgres'
import * as env from 'lib0/environment'
import { S3PersistenceV1 } from '@y/hub/plugins/s3'
import { logger, describeUrl } from '../src/logger.js'
import { postgresFromEnv, withDatabase, s3ClientConfFromEnv, logLevelFromEnv } from './env-conf.js'

const log = logger.child({ module: 'init-db' })

/**
 * Create the tables y/hub needs, unless they already exist.
 *
 * This script is the only thing in y/hub that runs DDL. Servers and workers never do, so they
 * need no permission to, and a schema change happens when an operator runs this rather than
 * implicitly during a rolling deploy. Re-run it when upgrading to a release that adds a table -
 * every such release says so in the changelog.
 *
 * @param {import('postgres').Sql} sql
 */
const initTables = async sql => {
  await sql`
    CREATE TABLE IF NOT EXISTS yhub_ydoc_v1 (
        org             text,
        docid           text,
        branch          text,
        -- the last persisted update clock: the redis stream id of the last message that changed the
        -- document (an update, a prune, or the deletion's tombstone) this row persists - stream entries
        -- up to it are in the row, presence after it does not move it
        t               text,
        -- the millisecond part of t: the document's last-change clock, as GET /updated reports it
        created         INT8,
        gcDoc           bytea,
        nongcDoc        bytea,
        contentmap      bytea,
        contentids      bytea,
        gcDoc_is_reference      boolean NOT NULL DEFAULT true,
        nongcDoc_is_reference   boolean NOT NULL DEFAULT true,
        contentmap_is_reference boolean NOT NULL DEFAULT true,
        contentids_is_reference boolean NOT NULL DEFAULT true,
        PRIMARY KEY     (org,docid,branch,t)
    )
  `
  // `CREATE TABLE IF NOT EXISTS` above leaves an existing table untouched, so columns added in a
  // later release need their own ALTER. `DEFAULT true` is the whole migration: a pre-existing row
  // reads as "this may be a reference", which makes readers fetch the column and check - exactly
  // what they did before the markers existed. No backfill, and no state that means "unknown".
  // Postgres stores the default in the catalog, so this does not rewrite the table.
  await sql`ALTER TABLE yhub_ydoc_v1 ADD COLUMN IF NOT EXISTS gcDoc_is_reference boolean NOT NULL DEFAULT true`
  await sql`ALTER TABLE yhub_ydoc_v1 ADD COLUMN IF NOT EXISTS nongcDoc_is_reference boolean NOT NULL DEFAULT true`
  await sql`ALTER TABLE yhub_ydoc_v1 ADD COLUMN IF NOT EXISTS contentmap_is_reference boolean NOT NULL DEFAULT true`
  await sql`ALTER TABLE yhub_ydoc_v1 ADD COLUMN IF NOT EXISTS contentids_is_reference boolean NOT NULL DEFAULT true`
  // the updated-documents listing (`GET /updated`) reads an org's rows by `created` - the stream
  // clock of the last persisted update - so "updated since" is one index range per org
  await sql`CREATE INDEX IF NOT EXISTS yhub_ydoc_v1_updated ON yhub_ydoc_v1 (org, created)`
  await sql`
    CREATE TABLE IF NOT EXISTS yhub_ydoc_tombstones_v1 (
        org             text,
        docid           text,
        branch          text,
        deleted_at      INT8 NOT NULL,
        hard            boolean NOT NULL,
        purged_at       INT8,
        by              text,
        PRIMARY KEY     (org,docid,branch)
    )
  `
  // partial: "what still needs purging" is served by an index proportional to pending deletions
  // rather than to every deletion ever
  await sql`
    CREATE INDEX IF NOT EXISTS yhub_ydoc_tombstones_v1_pending
    ON yhub_ydoc_tombstones_v1 (deleted_at) WHERE purged_at IS NULL
  `
  // the updated-documents listing reports a deletion at its `deleted_at`, read per org - without
  // this every page would read all of the org's tombstones, which are kept forever
  await sql`CREATE INDEX IF NOT EXISTS yhub_ydoc_tombstones_v1_updated ON yhub_ydoc_tombstones_v1 (org, deleted_at)`
  // named versions: `t` is a unix ms point in the document's history, the primary key serves the
  // range scan of the version and activity endpoints. `custom` is the client's lib0-any encoded
  // data; `created_at`/`updated_at` are redis TIME, like the tombstones' `deleted_at`
  await sql`
    CREATE TABLE IF NOT EXISTS yhub_ydoc_versions_v1 (
        org             text,
        docid           text,
        branch          text,
        t               INT8,
        name            text NOT NULL,
        custom          bytea NOT NULL,
        published       boolean NOT NULL DEFAULT false,
        published_at    INT8,
        published_by    text,
        created_at      INT8 NOT NULL,
        updated_at      INT8 NOT NULL,
        created_by      text,
        updated_by      text,
        PRIMARY KEY     (org,docid,branch,t)
    )
  `
}

/**
 * Initialize the database and tables for y/hub
 * @param {string} postgresUrl - postgres://host:port/database
 * @param {import('postgres').Options<{}>} options - the credentials
 */
async function init (postgresUrl, options) {
  log.info({ postgres: describeUrl(postgresUrl) }, 'initializing database')
  // Extract database from URL path
  const database = new URL(postgresUrl).pathname.slice(1)
  if (database !== '') {
    // Step 1: Create database if URL includes one
    log.info({ database }, 'ensuring database exists')
    // Connect to default 'postgres' database for admin operations
    // Preserve query parameters (like ssl=require) when switching database
    const url = new URL(postgresUrl)
    url.pathname = '/postgres'
    const adminDbUrl = url.toString()
    const adminSql = postgres(adminDbUrl, { ...options, max: 1 })
    try {
      const dbExists = await adminSql`
        SELECT EXISTS (
          SELECT FROM pg_database WHERE datname = ${database}
        );
      `
      if (!dbExists || dbExists.length === 0 || !dbExists[0].exists) {
        log.info({ database }, 'creating database')
        await adminSql.unsafe(`CREATE DATABASE "${database}"`)
        log.info({ database }, 'database created')
      } else {
        log.info({ database }, 'database already exists')
      }
    } finally {
      await adminSql.end({ timeout: 5 })
    }
  }

  // Step 2: Create tables
  log.info('creating tables')
  const sql = postgres(postgresUrl, { ...options, max: 1 })
  try {
    await initTables(sql)
  } finally {
    await sql.end({ timeout: 5 })
  }
  log.info({ postgres: describeUrl(postgresUrl) }, 'initialization done')
}

logger.level = logLevelFromEnv()

log.info('initializing the databases of YHUB_POSTGRES_* and TEST_POSTGRES_DATABASE')

const pg = postgresFromEnv()
await init(pg.url, pg.options)
// the test suite's database, on the same server
const testDatabase = env.getConf('test-postgres-database')
testDatabase && await init(withDatabase(pg.url, testDatabase), pg.options)

// Initialize S3 buckets
const s3Bucket = env.getConf('yhub-s3-bucket')
const s3TestBucket = env.getConf('test-s3-bucket')

if (s3Bucket) {
  log.info('initializing S3 buckets')
  const client = s3ClientConfFromEnv()
  // the plugin creates its bucket if it doesn't exist
  await new S3PersistenceV1({ bucket: s3Bucket, client }).init()
  if (s3TestBucket) {
    await new S3PersistenceV1({ bucket: s3TestBucket, client }).init()
  }
}

log.info('all databases initialized successfully')

process.exit(0)
