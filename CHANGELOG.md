# Changelog

## [Unreleased]

## [0.12.1]

### New Features

- **Who is connected: `yhub.getPresence(org, opts?)`.** The servers record which users are connected to which documents, and the method reads it: for a list of documents (`{ docs }`), for a whole org, or the changes since a cursor (`{ since }`, answered with `next` and with `full` when the caller has to start over). A user is present while a websocket that is authenticated as that user is connected; awareness plays no part. Presence is always recorded and there is no option that turns it off: a client that connects with the new websocket parameter `presence=false` is not listed, and neither is an anonymous connection. There is no REST endpoint and no permission: the method is for the code of whoever runs the hub. [API.md](API.md#yhubgetpresenceorg-opts) has the notes for operators, [proposals/presence-index.md](proposals/presence-index.md) the design. ([`src/redis/presence.js`](src/redis/presence.js))

### Upgrading

- **Upgrade the workers before the servers.** An org with an open websocket now has a `presence` task in its queue, with which a worker checks every `worker.taskDebounce` who is still connected. A worker of 0.12.0 leaves the task alone and logs `found unknown task type` once per org and `worker.taskDebounce`, and nothing removes the record of an org that everybody left until a worker of this release runs. While a server of 0.12.0 still runs, `getPresence` lists only the connections to the servers of this release. To go back to 0.12.0, stop the servers of this release first and its workers once Redis holds no `<prefix>:presence_docs:*` key. ([DEPLOYMENT.md](DEPLOYMENT.md#7-run-the-worker))
- **Redis holds two more kinds of keys:** `<prefix>:presence:{<org>}:<docid>:<branch>`, which expires 60 seconds after the last renewal, and `<prefix>:presence_docs:{<org>}`, which has no TTL and which the workers remove once everybody left the org. The layout version stays 2: no migration. The queue `<prefix>:task:{<org>}` of an org with a connection that presence lists holds one entry more, its `presence` task, so its `XLEN` is no longer the number of documents that wait for a compaction. `yhub.stream.getPendingTasksSize()` still counts only those.
- **Every deployment pays for presence, whether or not it calls `getPresence`.** A server sends Redis one call when a websocket that presence lists opens, one when it closes, and every 15 seconds one per document with such a websocket: these renewals take 0.11 % to 0.6 % of a Redis core per 10,000 connections, and a connection 77 to 305 bytes of Redis memory. A worker visits every org with such a connection once per `worker.taskDebounce`, also when nothing is written: 0.2 ms of Redis CPU per org and visit. With the 10 seconds of the bin scripts, 10,000 such orgs take a sixth of a Redis core, and with the library's default of 120 seconds a twelfth of that. A connection with `presence=false` costs none of it. ([proposals/presence-index.md](proposals/presence-index.md#10-costs-and-limits))

### Development

- **The servers of the test suite have ports of their own:** 32 per worktree from `TEST_PORT` on, in 20000-21023, which `npm run dev:up` writes. They used to reach into the port block of the next worktree, and `utils.testHubPort(n)` now throws for a port outside the 32. Without a `TEST_PORT` the suite listens on 20000-20031. ([`scripts/dev-env.js`](scripts/dev-env.js))

## [0.12.0]

> **Upgrading:** this release cannot run next to 0.11, because the redis keys changed. Update the
> configuration first, then stop every server and worker, migrate redis and start the new release.
>
> - **Node 26** and **Redis 7.0 or later, or Valkey 7.2 or later** (for sharded pub/sub) are
>   required. See Breaking Changes.
> - **Rename the environment variables** to `YHUB_*`, for example `REDIS` to `YHUB_REDIS_URL`,
>   `POSTGRES` to `YHUB_POSTGRES_URL` and `S3_YHUB_BUCKET` to `YHUB_S3_BUCKET`. yhub ignores the
>   variables of 0.11: an unrenamed `S3_YHUB_BUCKET` turns S3 persistence off. In Kubernetes, set
>   `enableServiceLinks: false` in the pod spec. See Breaking Changes.
> - **S3 configuration.** `YHUB_S3_ENDPOINT` is a url now (`https://s3.example.com`, unset for AWS
>   S3), and its scheme replaces `S3_SSL`. `YHUB_S3_REGION` is new: the bucket's region on AWS S3,
>   optional for other stores. Code that constructs `S3PersistenceV1` passes the AWS SDK's
>   `S3ClientConfig` as `client`. See Breaking Changes.
> - **Move `redis.taskDebounce` to `worker.taskDebounce`.** A `redis.taskDebounce` is ignored like
>   any unknown key, and the worker falls back to the default of 120 seconds. See Breaking Changes.
> - **Library users set the log level with `logger.level`** (`import { logger } from '@y/hub'`).
>   `createYHub` reads no environment variable, so `LOG_LEVEL` no longer reaches it. See Breaking
>   Changes.
> - **`redis.minMessageLifetime` of a server must be at least 20 seconds** (the default is 60). See
>   Breaking Changes.
> - **Stop the world, then migrate redis.** Stop every server and worker, run `bin/migrate-redis.js`
>   once (`npm run start:migrate-redis` in a checkout, `node node_modules/@y/hub/bin/migrate-redis.js`
>   where `@y/hub` is a dependency), then start the new release. It does not start while redis
>   still holds the keys of 0.11. **If the migration fails, every
>   update that is not yet persisted in PostgreSQL and S3 may be lost**, so take a snapshot of redis
>   first. If a longer downtime is acceptable, the 0.11 workers can persist every active stream
>   before the migration: stop the servers first, wait until `XLEN <prefix>:worker` answers 0, then
>   stop the workers and migrate. The standalone Docker image migrates by itself when it starts. See
>   [DEPLOYMENT.md](DEPLOYMENT.md#upgrading-from-011).
> - **Consumers of `GET /api/updated/v1`** receive `next` as a string. A cursor they stored still
>   works as `since`. See Breaking Changes.
> - No database migration. `npm run start:init` no longer touches redis.

### Breaking Changes

#### Requirements

- **Node 26 is required** (`engines.node: ^26.0.0`). Node 22 and 24 are no longer supported or tested: CI, the Docker images and the standalone image run Node 26.
- **Redis 7.0 or later, or Valkey 7.2 or later, and RESP3.** The fan-out (below) uses sharded pub/sub, which Redis 7.0 introduced. yhub asks for RESP3 on every Redis connection, and `redis.clientOptions.RESP` no longer changes that. A Redis — or a proxy in front of it — that does not speak RESP3 refuses the handshake: yhub says so and exits, instead of trying to connect again.
- **`redis` (node-redis) 6.4.** Besides RESP3, it changed a default: a command that waits for a connection that is down fails after 5 seconds instead of waiting.

#### Redis layer

The redis layer was rebuilt: awareness left the document stream, servers stop polling, and compaction tasks live in one queue per org. Design and measurements are in [proposals/document-stream.md](proposals/document-stream.md).

- **Keys:** every key of an org carries the redis cluster hash tag `{<org>}`, and `room` became `doc`: `<prefix>:doc:{<org>}:<docid>:<branch>`, `<prefix>:quarantine:{<org>}:...`, `<prefix>:task:{<org>}`, `<prefix>:compaction_disabled:{<org>}`. The global `<prefix>:worker` queue is gone. `bin/migrate-redis.js` renames what exists. ([`src/redis/keys.js`](src/redis/keys.js))
- **Awareness** is stored as its current state (a hash and a zset per document, expiring 30 s after the last change) instead of as stream messages. Every state is stamped with the `userid` of the connection, `PATCH` request or agent that wrote it (`null` for an anonymous one): `userid` is a reserved top-level property and overwrites a client's own value. A state that is not a JSON object is replaced by `{ userid }`. A connecting client is sent the clients that are present, and no longer the ones that left. A document that only ever receives presence creates no stream and no compaction task. ([API docs](API.md#websocket), [`src/redis/awareness.js`](src/redis/awareness.js))
- **Fan-out:** every write publishes the clock it wrote on the document's sharded pub/sub channel, and a server pulls what is announced, instead of polling every open stream five times a second. A server that fell behind — it was promised entries that are gone, or its pub/sub connection was down for longer than `redis.minMessageLifetime` — closes the document's sockets with `1013`, and the clients sync again. A server pings its pub/sub connection every 5 seconds and measures such a gap between pings, so a reconnect alone counts as a gap of up to 10 seconds: **a server needs a `redis.minMessageLifetime` of at least 20 seconds**, or every reconnect closes its sockets. ([`src/redis/subscriptions.js`](src/redis/subscriptions.js))
- **Workers** pick the org whose oldest task has waited longest, from `<prefix>:next_task_id:{orgs}`, and claim tasks from that org's queue. A worker that has no free slot goes on as soon as a task finishes. A task of a worker that died is claimed within twice `worker.taskDebounce` (it was `taskDebounce` plus a second). After a crash between a write and the listing of its org, a background cleanup lists the org; until then its updates stay in redis, readable but not compacted. ([`src/worker.js`](src/worker.js))
- **A hard-deleted document's stream** is trimmed like every other one, once its deletion notice is older than `redis.minMessageLifetime`, so that every server reads the notice. It used to be dropped by the first compaction pass. Nothing is persisted for it, as before.
- **The key layout has a version, and a process starts only on its own.** `<prefix>:layout:{orgs}` holds the version of the layout that the keys under a prefix have. The first process on an empty Redis writes it, `bin/migrate-redis.js` writes it at its end, and every server and worker compares it when it starts. On the keys of another layout `createYHub` rejects, and the bin scripts exit: on those of 0.11, which stored no version, with the hint to run `bin/migrate-redis.js`. Without the check, a process that starts on the keys of 0.11 serves every document without the updates that are not persisted yet, and nothing shows it. A release that changes the layout raises the version; one that only adds keys keeps it. ([`src/redis/keys.js`](src/redis/keys.js), [`src/stream.js`](src/stream.js))
- **A worker leaves a stream alone that holds a message of a type it does not know.** That is what a newer release writes during a rolling upgrade. The worker used to merge the document without that message and trim it away with the others. Now the stream stays as it is, and its task stays in the queue for a worker that knows the type, like a task of an unknown type. A server still skips such a message. ([`src/worker.js`](src/worker.js))
- **A Redis that refuses the credentials ends the process.** When Redis asks for a password that yhub was not given (`NOAUTH`), or refuses the user or password it was given (`WRONGPASS`), yhub logs which of the two it is and exits with code 1. It used to try a wrong password a thousand times first. ([`src/redis/client.js`](src/redis/client.js))

#### Configuration

- **The environment variables are named after the part of yhub they configure, and a connection is a url, its parts, or both.** `YHUB_*` configures what the server and the worker share, `YHUB_SERVER_*` the server (`YHUB_SERVER_WS_*` its websocket messages) and `YHUB_WORKER_*` the worker. [`.env.template`](.env.template) lists every variable, and the other docs link to it.

  | 0.11 | now |
  |---|---|
  | `REDIS` | `YHUB_REDIS_URL`, or `YHUB_REDIS_HOST` and `YHUB_REDIS_PORT`; credentials also in `YHUB_REDIS_USERNAME` / `YHUB_REDIS_PASSWORD` |
  | `POSTGRES` | `YHUB_POSTGRES_URL`, or `YHUB_POSTGRES_HOST` and `YHUB_POSTGRES_PORT`; credentials also in `YHUB_POSTGRES_USERNAME` / `YHUB_POSTGRES_PASSWORD` |
  | `S3_ENDPOINT`, `S3_PORT`, `S3_SSL` | `YHUB_S3_ENDPOINT`, a url whose scheme replaces `S3_SSL` (`http://minio:9000`); or `YHUB_S3_HOST` and `YHUB_S3_PORT`, which connect with `https` |
  | `S3_YHUB_BUCKET` | `YHUB_S3_BUCKET` |
  | `REDIS_TASK_DEBOUNCE` | `YHUB_WORKER_TASK_DEBOUNCE` |
  | `CORS_ORIGIN` | `YHUB_SERVER_CORS_ORIGIN` |
  | `REDIS_PREFIX`, `REDIS_MIN_MESSAGE_LIFETIME`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `LOG_LEVEL`, `SHUTDOWN_DRAIN_MS`, `USE_Y_NATIVE` | the same with `YHUB_` in front |
  | `PORT`, `UWS_HTTP_MAX_HEADERS_SIZE` | unchanged: PaaS platforms set `PORT`, and uWebSockets.js reads the other itself |

  New in this release: `YHUB_REDIS_MODE`, `YHUB_REDIS_SENTINEL_NAME` and `YHUB_REDIS_SENTINEL_PASSWORD` (see New Features), `YHUB_S3_REGION` and `YHUB_S3_FORCE_PATH_STYLE` (see S3 plugin).

  - **We recommend one url per connection**, with the host, the port and the credentials in it, as before. **A part fills in what the url leaves out, and a part that disagrees with the url stops yhub**: `YHUB_REDIS_URL=redis://cache` with `YHUB_REDIS_PORT=6380` connects to `cache:6380`; a url that names another port is an error. So a port can be written once, where compose and yhub both read it. Tools that accept both usually let one of them win silently (libpq the connection string, Spring Boot the url). Without a url, `_HOST`, `_PORT`, `_USERNAME` and `_PASSWORD` make one.
  - **Credentials never stay in a url.** The bin scripts take them out of every url they read and hand them to the clients only in a function (a node-redis `credentialsProvider`, a postgres.js `password` function, the S3 SDK's `credentials` provider), so `yhub.conf` and the logged urls carry none, and no error message names a password. The library still accepts credentials in `redis.url` and `postgres`.
  - **A `*_PORT` that holds a url stops yhub with a hint.** Kubernetes sets `<SERVICE>_PORT=tcp://<ip>:<port>` in every pod for every Service of the namespace, and a Service named `yhub-redis` sets `YHUB_REDIS_PORT`. Set `enableServiceLinks: false` in the pod spec of yhub ([DEPLOYMENT.md](DEPLOYMENT.md#5-full-environment-configuration)).
  - **The variables of 0.11 are ignored.** An unrenamed `S3_YHUB_BUCKET` turns S3 persistence off, an unrenamed `REDIS_PREFIX` starts on an empty keyspace.
- **`redis.taskDebounce` is now `worker.taskDebounce`.** Only the worker uses it: it decides when a task can be claimed and how often a worker looks for one. A `redis.taskDebounce` is ignored like any unknown key, so the worker falls back to the default of 120 seconds. The bin scripts read it from `YHUB_WORKER_TASK_DEBOUNCE`.
- **The library reads no environment variable.** `createYHub(conf)` takes everything from its config, and only the bin scripts read the environment ([`bin/env-conf.js`](bin/env-conf.js)). What third-party code reads itself is unchanged and listed in [`.env.template`](.env.template): `UWS_HTTP_MAX_HEADERS_SIZE`, the AWS SDK's `AWS_*`, postgres.js's `PG*`.
  - **Log level:** set the exported `logger.level` (`import { logger } from '@y/hub'`). The compute threads take over the level the logger has when they start. `LOG_LEVEL` (now `YHUB_LOG_LEVEL`) is read by the bin scripts only.
  - **Native merge:** the experimental merge with the native yrs binding is turned on with the config's `useYNative: true`. `USE_Y_NATIVE` (now `YHUB_USE_Y_NATIVE`) is read by the bin scripts only.

#### S3 plugin

- **The S3 plugin talks to the store through `@aws-sdk/client-s3` instead of `minio`, and its options follow the SDK's `S3ClientConfig`.** minio's newest release pins dependencies with security advisories that no override fixes without breaking it (`npm audit --omit=dev` reported four, three of them high); the AWS SDK brings none. `S3PersistenceV1` takes the SDK's configuration as `client` and passes it to `new S3Client(...)` as it is:

  | before | now |
  |---|---|
  | `endPoint`, `port`, `useSSL` | `client.endpoint`, a url such as `http://localhost:9000`. Left out for AWS S3. |
  | `accessKey`, `secretKey` | `client.credentials: { accessKeyId, secretAccessKey }`. Left out, the SDK's credential chain applies (`AWS_ACCESS_KEY_ID`, profiles, IAM roles). |
  | `region` (optional) | `client.region`: for AWS S3 the SDK needs it (or `AWS_REGION`); for an `endpoint` of another store it defaults to `us-east-1`, as minio signed with. |
  | path-style urls for every endpoint but AWS | the same by default: `client.forcePathStyle` is `true` when `client.endpoint` is the url of a store other than AWS S3. A configured value wins. |
  | `retryDelay`, one retry of a transient failure | `client.maxAttempts` / `client.retryStrategy`: the SDK retries transient failures and throttling, 3 attempts with jittered backoff by default. A download that breaks off after the response began is fetched once more by the plugin. Failures are logged with the object's key. |
  | `requestTimeout` | `client.requestHandler.socketTimeout`, still `60000` by default unless `requestHandler` is a handler instance. |

  - **Unchanged:** `bucket`, `enable`, `branches`, `deleteVersions` and `deleteDelay`. Objects over 5 MB are still uploaded in parts of 5 MB, and a failed upload is aborted. `s3:ListBucketMultipartUploads` and `s3:ListMultipartUploadParts` are no longer needed.
  - **Environment:** the bin scripts read `YHUB_S3_ENDPOINT` as a url (or `YHUB_S3_HOST` and `YHUB_S3_PORT`), `YHUB_S3_REGION`, and `YHUB_S3_FORCE_PATH_STYLE` (`true`/`false`, to override the default), besides `YHUB_S3_ACCESS_KEY` and `YHUB_S3_SECRET_KEY`. A variable left unset is left to the SDK (`AWS_REGION`, `AWS_ENDPOINT_URL_S3`, its credential chain).
  - **Checksums:** the SDK sends CRC32 checksums by default. A store that refuses them takes `requestChecksumCalculation: 'WHEN_REQUIRED'` and `responseChecksumValidation: 'WHEN_REQUIRED'` (or `AWS_REQUEST_CHECKSUM_CALCULATION` / `AWS_RESPONSE_CHECKSUM_VALIDATION`).

  ([README](README.md#s3-persistence-s3persistencev1), [`src/plugins/s3.js`](src/plugins/s3.js), [`bin/env-conf.js`](bin/env-conf.js))

#### HTTP and JavaScript API

- **`GET /api/updated/v1`: the cursor is `<ms>-<seq>`, and `limit` is exact.** Every org now gets a learn clock of its own; the orgs of one report used to share a millisecond. So a page holds at most `limit` orgs (it used to run past `limit` to the end of a millisecond), and `next` is a string like `1764547200000-12` instead of a number. `since` takes that string, and still takes a plain number of ms, which is read as `<ms>-0`: a cursor stored before the upgrade goes on where it was. `yhub.stream.getUpdatedOrgs` takes and returns the same strings. `bin/migrate-redis.js` rewrites the stamps of `<prefix>:org_updated:{orgs}`. `GET /api/updated/v1/{org}` is unchanged. ([API docs](API.md#updated-orgs), [`src/redis/global.js`](src/redis/global.js))
- **An org name is a nonempty string.** `$docRef` refuses an empty `org`, and an empty name in a global `orgs` grant is rejected like any malformed permission. The keys of an org named `''` could not share a slot. A route never received one: a path with an empty `{org}` segment matches no route (`404`).
- **`yhub.stream`:** `getTime(org)` takes the org whose clock it reads. `getMessages` takes only `{ docRef, clock }` pairs (no stream names), reads each document with a call of its own and no longer takes the `redisClient` / `blocking` options; its entries have no `streamName`. `addMessage` no longer accepts `awareness:v1`: code that wrapped it to observe writes still sees every stream write, but no presence. Gone: `workerStreamName`, `workerGroupName`, `compactionDisabledSetName`, `redisSubscriptions`, `subs`, `subUpdates`, `claimTasks`, `renewTasks`. `getPendingTasksSize`, `getActiveStreams` and `getDisabledCompactionDocRefs` now scan the keyspace. `yhub.getDoc` returns `awarenessClock` next to `awareness`.

### New Features

- **Redis Cluster.** `redis.mode: 'cluster'` (`YHUB_REDIS_MODE=cluster`) connects to a cluster through `redis.url`: one node, or an array of nodes (separated by commas in `YHUB_REDIS_URL`) that yhub asks one after the other, so a process starts while some of them are unreachable. An org's keys live in one slot, so the orgs spread over the shards; the global indexes live in the slot of `{orgs}`. [DEPLOYMENT.md](DEPLOYMENT.md#redis-cluster) lists what to configure (`cluster-require-full-coverage no`, `CLUSTER MIGRATESLOTS` for moving slots) and what a failover costs.
- **Redis Sentinel.** `redis.mode: 'sentinel'` (`YHUB_REDIS_MODE=sentinel`) connects to a primary that sentinels watch: `redis.url` names one sentinel, or an array of them (separated by commas in `YHUB_REDIS_URL`), and `redis.sentinelName` (`YHUB_REDIS_SENTINEL_NAME`) the master. yhub follows a failover by itself. [DEPLOYMENT.md](DEPLOYMENT.md#redis-sentinel) says what a failover does to connected clients and what yhub does not see in this mode.

### Dependencies

- `@y/y` `^14.0.0-rc.30` (was `^14.0.0-rc.29`).
- `redis` (node-redis) `^6.4.0` (was `^5.10.0`), see Requirements.
- `@aws-sdk/client-s3` replaces `minio`, see S3 plugin.

### Development

- **The test suite also runs against a Redis Cluster and against Sentinel.** `npm run test:cluster` runs it against three primaries, `npm run test:sentinel` against a primary, a replica and three sentinels. CI runs all three modes.
- **Renamed variables:** `POSTGRES_TESTING` became `TEST_POSTGRES_DATABASE`, a database name on the server of `YHUB_POSTGRES_*`, and `S3_YHUB_TEST_BUCKET` became `TEST_S3_BUCKET`. The cluster and sentinel runs read `TEST_REDIS_CLUSTER_PORT_0` / `TEST_REDIS_SENTINEL_PORT_2`. The ports of the dev containers are `YHUB_REDIS_PORT`, `YHUB_POSTGRES_PORT` and `YHUB_S3_PORT`, each written once. `npm run dev:up` renames the variables of 0.11 in an existing `.env`.
- **`npm run dev:up` migrates the Redis keys of 0.11.** It runs `bin/migrate-redis.js` after `bin/init-db.js`, for the dev prefix and for the two prefixes that the suite of 0.11 used, so `npm start` and `npm test` keep working on a dev volume that 0.11 wrote to. ([`scripts/dev-env.js`](scripts/dev-env.js))
- **The benchmark's processes read their connections from the environment.** Their arguments, which `ps` shows, carried the postgres password and the S3 secret key. ([`bin/env-conf.js`](bin/env-conf.js))

## [0.11.0]

> **Upgrading:**
>
> - **Rewrite the auth plugin config** (see Breaking Changes): `server.auth` becomes top-level `auth`,
>   `createAuthorize` becomes one getter per scope, and `server.authTimeout` becomes
>   `createAuthPlugin(def, { timeout })`. `createYHub` throws when `server` is set without `auth`, but
>   unknown keys are ignored, so a leftover `server.authTimeout` silently falls back to the default.
> - **Roll workers before servers.** An older worker would persist an update from a newer server
>   without its attribution time.
> - **Clients must send sync step 1 on connect.** `@y/websocket` and every y-protocols client do. A
>   custom client that waits for the server to speak first never receives the document.
> - No database migration. The new org index behind `GET /api/updated/v1` starts empty and fills as
>   orgs change.

### Breaking Changes

- **The auth plugin is a subclass of the exported `AuthPlugin` class, passed as top-level `auth` and available as `yhub.auth`, with one method per scope.** It used to be `server.auth: createAuthPlugin({ authenticate, authorize })`, with `authorize(scope, resourceId, user)` usually built by `createAuthorize`. Now:
  - **The definition** is `createAuthPlugin({ authenticate, getGlobalPermissions, getOrgPermissions, getBranchPermissions, getDocumentPermissions, filterAuthorizedOrgs, filterAuthorizedBranches, filterAuthorizedDocuments }, { timeout })`. Every function is optional and async, and receives the yhub instance first and the caller as `authInfo`. An unknown name (a typo such as `getDocumentPermission`) throws.
  - **Defaults:** `authenticate` answers an anonymous caller. A missing getter throws `Method unimplemented`, so its scope's routes answer a logged `500`: implement every scope you serve (the built-in `GET /api/updated/v1` listings need `getGlobalPermissions` and `getOrgPermissions`). The filters are new (see New Features).
  - **Lists:** the org, branch and document getters take a list and answer `{ resource, permissions }` per resource, in the order given, or `null` to deny all. `createAuthPlugin` checks the answer: a skipped, reordered or foreign entry is a logged `500` (`1013` on a websocket re-check). `getGlobalPermissions(yhub, authInfo)` answers a single object. yhub still asks about one resource per request, upgrade and re-check; the list lets a batch be answered by one query.
  - **`yhub.auth`:** yhub instantiates the class with itself at startup. Its methods drop the `yhub` argument, are bounded by the timeout and resolve to normalized permissions, so custom endpoints can call `await req.yhub.auth.getDocumentPermissions([docRef], req.authInfo)`. A hand-written `class extends AuthPlugin` works too, but yhub calls it as written, without these guards.
  - **Removed:** `createAuthorize`, `server.auth` and `server.authTimeout`. The timeout (ms, default `10000`) keeps the `503 auth timeout` / websocket `1013` behavior. An unbranded throw still answers `503`, now named after the method: `'getDocumentPermissions unavailable'` (was `'authorize unavailable'`).

  **Migration**:

  ```js
  // before
  createYHub({
    server: {
      port: 4400,
      authTimeout: 5000,
      auth: createAuthPlugin({
        async authenticate (req) { return await verify(req) },
        authorize: createAuthorize({
          document: async (docRef, user) => await lookupDocPermissions(user, docRef),
          org: async ({ org }, user) => await lookupOrgPermissions(user, org)
        })
      })
    }
  })

  // after
  createYHub({
    auth: createAuthPlugin({
      authenticate: async (yhub, req) => await verify(req),
      getDocumentPermissions: async (yhub, docRefs, authInfo) => await Promise.all(docRefs.map(async docRef => ({ resource: docRef, permissions: await lookupDocPermissions(authInfo, docRef) }))),
      getOrgPermissions: async (yhub, orgs, authInfo) => await Promise.all(orgs.map(async resource => ({ resource, permissions: await lookupOrgPermissions(authInfo, resource.org) })))
    }, { timeout: 5000 }),
    server: { port: 4400 }
  })
  ```

  ([API docs](API.md#permissions), [`src/auth.js`](src/auth.js), [`src/types.js`](src/types.js), [`src/index.js`](src/index.js))
- **The websocket initial sync starts with the client's sync step 1.** The server used to push its sync step 1 and the whole document on connect. It now waits for the client's state vector and ignores every message before it. It answers with what the client lacks (see Performance) and, to a connection that may write, its own sync step 1, once the deletion and permission checks passed. The client's updates are accepted from its answer on; an update sent earlier is dropped and arrives again with the answer. A sync step 1 of 10% of `server.maxDocSize` or more is closed with `1009`. An initial sync that reads the stream more than a third of `redis.minMessageLifetime` after the upgrade (a late sync step 1, a slow load) asks `getDocumentPermissions` again, because the stream may have dropped re-checks meanwhile. ([API docs](API.md#websocket), [`src/server.js`](src/server.js))
- **Attribution times are stream time.** `insertAt`/`deleteAt` used to be the clock of the server that accepted the write. Writers (websocket, `PATCH`, rollback, `agentTask`) now send only who changed what, and every change gets the time of the stream id of the message that first brought it. So the changeset and activity filters `from`/`to` share the clock of `t` and `since`, and `from = t` needs no skew allowance. History persisted before this release keeps its stamps. Messages re-injected by `unquarantine` get the time of the re-injection. This release drops the times that older servers still send during a rolling upgrade; that filter goes away in a later release. ([API docs](API.md#updated-documents), [`src/y-utils.js`](src/y-utils.js), [`src/index.js`](src/index.js))
- **`GET /api/updated/v1/{org}`: `limit` defaults to `10000` (was `100`) and is no longer capped at `1000`.** It stays soft: a page never splits a millisecond. The API docs now state two limits of its cursor: it assumes the redis time doesn't step back, and it can miss a document written by `yhub.unsafePersistDoc` while the call runs (the org is still listed by the new `GET /api/updated/v1`). ([API docs](API.md#updated-documents), [`src/builtin-api.js`](src/builtin-api.js))

### New Features

- **`GET /api/updated/v1?since=&limit=` lists the orgs changed since a cursor, as `{ org, t }` plus a `next` cursor.** Poll it to learn which orgs to page with `GET /api/updated/v1/{org}`. `t` is the org's last-change clock. The cursor is when the index learned of the change, which strictly increases even if the redis clock steps back, so a change reported late is listed after every earlier page instead of behind it. An org may be listed twice, but is never skipped. `limit` defaults to `10000`. Keep it large: every change moves an org to the end, so a consumer that reads small pages and falls behind never reaches the orgs that change most often. Gated by the global `endpoint.updated` facet and restricted to the caller's global `orgs` facet (below); a caller without `orgs` gets `403`. Each process reports the orgs it wrote to every `redis.orgUpdatedFlushInterval` (new, default 1 s). The index starts empty: an org is listed from its first change once every server and worker runs this version, or when the worker next compacts one of its documents. ([API docs](API.md#updated-orgs), [storage layout](STORAGE-ARCHITECTURE.md), [`src/builtin-api.js`](src/builtin-api.js), [`src/stream.js`](src/stream.js))
- **`permissions:global:v1` carries an `orgs` facet: the orgs the subject has access to, `'*'` or a list (absent, `false` and `[]` grant none).** As a `hasPermissions` requirement it is a subset check (`'*'` contains every list). So far only `GET /api/updated/v1` reads it; it implies nothing about org or document permissions. ([API docs](API.md#permission-objects), [`src/permissions.js`](src/permissions.js))
- **Batch permission checks on the auth plugin: `filterAuthorizedDocuments`, `filterAuthorizedOrgs` and `filterAuthorizedBranches`.** Given many resources and one requirement, such as `{ type: 'permissions:document:v1', ydoc: '-r--' }`, a filter answers the subset that holds it, compared by value and in any order, so it can come straight from one database query. It must agree with its getter. The default asks the getter about the whole list at once; define a filter only for a cheaper check, such as a bulk relation check. A throw is a `503`. `GET /api/updated/v1/{org}` now asks `filterAuthorizedDocuments` once per page instead of the document permissions once per listed document. ([API docs](API.md#batch-checks-filterauthorizeddocuments), [`src/auth.js`](src/auth.js), [`src/builtin-api.js`](src/builtin-api.js))

### Performance

- **A reconnecting client downloads only what it lacks.** The server answers the client's sync step 1 with the diff against its state vector instead of the whole document (a 2 MB document whose client is up to date: 30 KB, its delete set). The server's sync step 1 is sent only to connections that may write, so the state vector isn't computed for the others. ([`src/server.js`](src/server.js), [`src/compute.js`](src/compute.js))

### Fixes

- **A reconnect no longer counts as an edit.** A writer that already had the document answered the server's sync step 1 with every delete it knew (a state vector can't describe deletes), and that answer was appended to the stream as the reconnecting user's update. So every reconnect listed the document as updated, ran a compaction with nothing to persist, and attributed the document's delete history to that user. The server now filters out the deletes it already had and appends the answer only if something is left. Offline edits are still appended, attributed to exactly what the client changed. ([`src/server.js`](src/server.js))
- **A compute task that throws no longer kills its compute thread.** For example, a client's malformed state vector, decoded in a thread for large documents, made the pool log `worker failed` and start a new thread. Now only that task rejects. Threads that crash or exceed `taskTimeout` are still replaced. ([`src/compute-worker.js`](src/compute-worker.js), [`src/compute.js`](src/compute.js))
- **`yhub.destroy()` no longer hangs on an unresponsive or unreachable redis.** Since 0.10.0, closing the redis clients waited for every queued command without a bound. Pending commands now get 10 seconds to be answered, or for redis to come back, and are then rejected and the connections dropped. ([`src/stream.js`](src/stream.js))

## [0.10.1]

> **Upgrading:** run `npm run start:init` (`bin/init-db.js`) before starting this version. It adds
> two indexes, `yhub_ydoc_v1_updated` on `yhub_ydoc_v1 (org, created)` and
> `yhub_ydoc_tombstones_v1_updated` on `yhub_ydoc_tombstones_v1 (org, deleted_at)`; without them
> the new updated-documents listing still works, but its persisted half scans every row and every
> tombstone of the org on each request. Each build holds a SHARE lock on its table while it runs —
> seconds per million rows — and compaction cannot write to that table until it is done, so run
> the script in a quiet moment rather than under load. Redis
> 6.2 or later (or Valkey) is required for the `ZADD GT` and `ZRANGE BYSCORE` the write script and
> the listing use. Roll workers before servers: a new server adds a document to the redis index, an
> old worker deletes the document's stream without removing the entry. Such an entry is harmless —
> it duplicates the persisted half of the listing and disappears with the document's next write —
> but it is memory until then. `@y/y` `14.0.0-rc.29` or later is required.

### Breaking Changes

- **`updated` is a reserved endpoint name.** The new built-in org-scoped endpoint takes it (see New Features); a custom endpoint of that name now throws at startup like the other builtin names. ([API docs](API.md#custom-api-endpoints), [`src/api.js`](src/api.js))
- **`yhub.getDoc()`'s `lastClock` is now the clock of the last message that changed the document — an update, a prune or its deletion — not the stream's last entry.** The stream position moved to the new `streamClock`: anything that used `lastClock` to resume a stream subscription must read `streamClock`; anything that compared it with `lastPersistedClock` to see whether unpersisted content exists now gets the exact answer, since presence no longer moves it. The `worker.events.docUpdate` payload carries both. ([API docs](API.md#yhubgetdocdocref-include-opts), [`src/index.js`](src/index.js))

### New Features

- **`GET /api/updated/v1/{org}?since=&limit=` lists the documents of an org changed after `since`, as `{ docid, branch, t }` plus a `next` cursor — a write-time signal that is independent of compaction.** Everything yhub emitted so far is tied to compaction (`worker.events.docUpdate` fires `taskDebounce` after the edit, minutes by default), and the only write-time signal was wrapping the internal `yhub.stream.addMessage`. The listing sees a write the moment it is appended, on every write path (websocket, `PATCH /ydoc`, agents), once for the whole fleet, and for documents nobody has open. It is a pull api on purpose: a consumer keeps its cursor and the per-document `t` in its own database, so it is at-least-once by construction and needs no webhook, retry or debounce machinery in yhub — `diff=true` on the changeset (below) is the companion for "what changed". `t` is the document's last-change clock (the unix ms of the stream id of the last message that changed it — an update, a prune, or its deletion); `since` is exclusive and `next === since` means caught up, a document may be listed twice across pages and is never missed, `limit` (default 100, max 1000) is soft because a page never splits a millisecond, and deletions are listed at their time so that the per-document fetch's `404` is the deletion signal. The route is gated by the org `endpoint.updated` facet and, per listed document, by `authorize('document', …)` requiring ydoc `r` — one plugin call per listed document, so the plugin is expected to answer cheaply (API.md, Contracts → Cost). Behind it: a per-org redis zset `{prefix}:doc_updated:{<org>}` (literal braces, a cluster hash tag) the write script maintains (members live exactly as long as the document's stream — no retention, memory bounded by the documents with unpersisted content), unioned with `yhub_ydoc_v1.created` and `yhub_ydoc_tombstones_v1.deleted_at` for everything compaction already persisted (new indexes `yhub_ydoc_v1_updated` and `yhub_ydoc_tombstones_v1_updated`). ([API docs](API.md#updated-documents), [`src/builtin-api.js`](src/builtin-api.js), [`src/stream.js`](src/stream.js), [`src/persistence.js`](src/persistence.js), [`bin/init-db.js`](bin/init-db.js))
- **Compaction persists a document at the clock of its last change, not at the stream's last entry.** The row's `t` and `created` used to be the id of whatever entry was last on the stream when the worker ran — an awareness message after the last edit moved them. They now name the last message that changed the document (an update, a prune, or the deletion's tombstone), which is what the updated-documents listing and the changeset's `t` report, so the three agree; trimming is unchanged. It is `yhub.getDoc().lastClock` (see Breaking Changes). ([`src/index.js`](src/index.js))
- **Changeset: `diff=true` returns the change alone, shaped like an `observeDeep` event, and every response carries `t`, the document's last-change clock.** `delta=true` renders the unnamed root with the window's inserts and deletes marked; `diff` covers every root type, keyed like `Y.diffDocsToDelta` (`attrs: { [rootName]: { type: 'modify', value } }`), each value being `retain`/`insert`/`delete` for text and arrays, only the changed keys for maps, `modify` for nested types, positioned in the document as it stood at `to`, with content inserted and deleted inside the window omitted and `null` when nothing matches — the thing to filter on a path or range with. It is `@y/y`'s own change rendering (`toDelta` with `itemsToRender` and `computeModifiedFromItems`, exported since `14.0.0-rc.29`), not a diff of two renderings; a map key overwritten and then deleted inside one window renders no `deleteAttr` (renderer gap, documented). `t` is always present and is the document's last-change clock (an update or a prune), the listing's `t`, so a poller stores it per document and passes it as the next `from` (mind the clock note in the API docs: the `from` filter compares attribution timestamps the accepting server stamped). ([API docs](API.md#changeset), [`src/compute-worker.js`](src/compute-worker.js), [`src/builtin-api.js`](src/builtin-api.js))

## [0.10.0]

> **Upgrading:** `bin/server.js`, `bin/worker.js` and `bin/yhub.js` now shut down gracefully on
> `SIGTERM`. A worker can take up to `SHUTDOWN_DRAIN_MS` (default 15 seconds) plus about 13
> seconds for the S3 plugin's pending deletes, about 28 seconds in all. Kubernetes' default grace
> period of 30 seconds covers that. Docker's default stop timeout of 10 seconds does not: set
> `stop_grace_period: 30s` in compose, or pass `docker stop -t 30`.
>
> **Rename the compute pool options before deploying** (see Breaking Changes). Unknown config keys
> are ignored, so a leftover `computePoolSize` or `maxTaskDuration` silently falls back to its
> default instead of failing at startup.

### Breaking Changes

- **The compute pool options moved under `computePool`, named like the options of worker-pool libraries such as Piscina and Tinypool.** `computePoolSize` is now `computePool.maxThreads`. `maxTaskDuration` did two jobs and is split in two: `computePool.taskTimeout` kills a compute thread that runs a task for too long, and `worker.taskTimeout` abandons a compaction task stuck outside of compute (a wedged S3 or PostgreSQL socket) so another worker reclaims it. Both default to 30 minutes, as before; set both to keep a custom `maxTaskDuration`. The new options below live there too, as `computePool.maxQueue` and `computePool.resourceLimits`. `yhub.computePool.maxPoolSize` is now `yhub.computePool.maxThreads`, and the `yhub initialized` log line reports `computeThreads` instead of `computePoolSize`.

  ```js
  // before
  createYHub({ computePoolSize: 4, maxTaskDuration: 600_000, worker: { taskConcurrency: 10 } })
  // after
  createYHub({ computePool: { maxThreads: 4, taskTimeout: 600_000 }, worker: { taskConcurrency: 10, taskTimeout: 600_000 } })
  ```

  ([API docs](API.md#createyhubconfig), [`src/types.js`](src/types.js))

### New Features

- **Graceful shutdown: `yhub.destroy({ drainMs })`, run on `SIGTERM`/`SIGINT` by the bin scripts.** Previously a shutdown dropped everything at once. `YHubServer.destroy` terminated every connection without a close frame, and nothing closed the redis clients, the postgres pool or the compute pool, so the process never exited after it. The bin scripts had no signal handler: `SIGTERM` killed the process in the middle of whatever it was doing, and a node running as PID 1 in a container ignored the signal altogether until the orchestrator's `SIGKILL`. `destroy` now:
  - **Worker:** stops claiming tasks and waits up to `drainMs` for the running ones, renewing their leases meanwhile so no other worker reclaims a long compaction while it drains.
  - **Server** (at the same time): stops accepting connections and closes every websocket with the new close code `4503` `'server shutting down'`, exported as `wsCloseDraining`.
  - **Then** closes the compute pool, both redis clients and the postgres pool, and resolves. Nothing yhub opened is left holding the event loop, so the process exits by itself.

  `drainMs` is an upper bound: closing the websockets takes milliseconds, and the shutdown is over as soon as the running compactions finish. A compaction still running when it runs out is killed (its compute thread is terminated) and reclaimed by another worker after `redis.taskDebounce`. Nothing is lost, because compaction only trims the stream after the new row is stored. In-flight REST requests are dropped; clients see a connection error and retry. The bin scripts read `drainMs` from the new `SHUTDOWN_DRAIN_MS` (default `15000`). Pressing Ctrl-C a second time kills the process at once. `destroy` is idempotent. `stopWorker({ drainMs })` now returns a promise that resolves once the worker has stopped, after draining its running tasks for up to `drainMs` (default `0`, the previous behavior). `4503` is the first code sent from the transient `4500`–`4599` band: clients that follow the band rule reconnect, and land on another instance. A client that treats every `4xxx` close as permanent would instead stop reconnecting on every deploy. ([API docs](API.md#yhubdestroyopts), [deployment guide](DEPLOYMENT.md#9-shut-down-gracefully), [`src/index.js`](src/index.js), [`src/server.js`](src/server.js))

- **The compute pool can be bounded: `computePool.maxQueue`, `computePool.resourceLimits`, and a deadline for queued tasks.** Previously the queue of tasks waiting for a compute thread was unbounded, and every queued task holds its full documents in memory until a thread takes it. A queued task also waited without a deadline, because the task timeout only started counting once a thread took it. Each thread could grow to the main thread's heap limit, so a few large merges at once could push the process past the memory of its container, and the OOM killer ended the whole process instead of one thread failing. Now:
  - **`computePool.maxQueue`** (default: unlimited) caps the tasks waiting for a thread. A task beyond it is rejected right away with an error whose `code` is `'COMPUTE_QUEUE_FULL'`. Rest requests answer `503` with `code: 'compute-queue-full'`, and a websocket's initial sync closes with `1013`. Both are transient, so clients retry. A compaction task rejected this way is retried by the worker later.
  - **`computePool.resourceLimits`** is passed to each compute thread as Node's `resourceLimits`. A thread that exceeds them dies, which rejects its task, and the pool replaces it; the process survives. `maxOldGenerationSizeMb` has no effect when the process runs with `--max-old-space-size` or `--max-heap-size`, because V8 applies these flags to every thread. yhub logs a warning at startup in that case.
  - **`computePool.taskTimeout` also bounds the wait for a thread:** a task still queued after it is rejected.
  - **`yhub.computePool.stats()`** returns `{ queued, busy, workers }`: tasks waiting, threads computing, live threads.

  ([API docs](API.md#createyhubconfig), [`src/compute.js`](src/compute.js))

- **A hung auth plugin, database or object store no longer holds a request forever: `server.authTimeout`, `postgresOptions` and the S3 plugin's `requestTimeout`.** Previously an `authenticate`/`authorize` call that never settled held its rest request, websocket upgrade or re-check open indefinitely, a query stuck on a wedged database held a rest request or a websocket's initial sync, and an S3 request whose socket went silent held the compaction or initial sync that needed it. Now:
  - **`server.authTimeout`** (default `10000`) bounds both auth hooks. A hook that doesn't settle in time is abandoned: rest requests answer `503 { error: 'auth timeout', code: 'auth-timeout' }`, the websocket upgrade `503`, and a re-check closes the live socket with `1013`. All three are transient, so clients retry. Raise it if your auth backend legitimately takes longer; it must stay finite.
  - **`postgresOptions`** is passed to the postgres.js client, spread over yhub's `{ connect_timeout: 60 }`. yhub sets no statement timeout itself. Bound one with `connection: { statement_timeout: 30000 }` (milliseconds, set on every connection); it applies to every query, the worker's included, so keep it above the slowest legitimate one. `max` sizes the connection pool per process, `idle_timeout` closes idle connections.
  - **`requestTimeout`** on `S3PersistenceV1` (default `60000`, `0` disables) aborts a request whose socket sends or receives nothing for that long. The abort is `ETIMEDOUT`, a transient error, so the request is retried once like any other transient failure. It bounds inactivity, not total duration: an upload or download that keeps making progress is never cut off. Idle keepalive sockets are closed after the same time.

  ([API docs](API.md#createyhubconfig), [S3 plugin](README.md#s3-persistence-s3persistencev1), [`src/api.js`](src/api.js), [`src/persistence.js`](src/persistence.js), [`src/plugins/s3.js`](src/plugins/s3.js))

- **More error responses carry a machine-readable `code`.** A `500` carries `code: 'internal-error'`, both the generic answer to an unhandled exception and the built-in `ydoc`/`changeset`/`activity` handlers' own, a failed auth plugin answers `503 { code: 'auth-unavailable' }`, a rollback or prune without a filter `400 { code: 'missing-filter' }`, and a ydoc `PATCH` with neither `update` nor `awareness` `400 { code: 'invalid-body' }`. ([API docs](API.md#errors), [`src/api.js`](src/api.js), [`src/builtin-api.js`](src/builtin-api.js))

### Performance

- **A stream batch is encoded once per document, not once per connection.** Every websocket connection subscribed to a document merged the batch's ydoc updates and awareness updates itself, so a document with N connections ran the same `mergeUpdates` N times per batch on the server's main thread. The sync and awareness frames are now computed once and sent to every connection at the same clock. Connections that lag behind get a frame for the part of the batch they haven't seen yet, also shared between them. Presence is still only relayed to connections holding awareness `r`. ([`src/server.js`](src/server.js), [`src/stream.js`](src/stream.js))

### Fixes

- **Idle websocket connections no longer reconnect every 45 seconds when they receive no presence.** `@y/websocket` closes and reconnects a socket that received nothing for `socketTimeout` (45 seconds by default), and websocket pings don't count because they never reach client code. Usually other clients' presence renewals keep a socket alive. A connection without awareness `r`, or one whose document had no other client sending presence, received nothing on a document nobody edited. It reconnected every 45 seconds, and each reconnect sent it the whole document again. The server now sends an empty awareness message to a connection that was sent nothing for `server.wsKeepAliveInterval` ms (new option, default `20000`, `null` disables). The message has zero entries, so it carries no presence and reaches every connection regardless of its awareness facet. ([API docs](API.md#createyhubconfig), [`src/server.js`](src/server.js))

## [0.9.1]

> **Upgrading: run `npm run start:init` (`bin/init-db.js`) before starting this version.** It adds
> the `yhub_ydoc_versions_v1` table. Servers and workers do not create tables themselves, so
> without this step every **hard deletion** fails with `relation "yhub_ydoc_versions_v1" does not
> exist` — the purge erases the document's named versions too, so this hits deployments that never
> use versions — as do every call of the new `version` endpoint and every `activity` request of a
> caller granted `history.version`. A hard deletion that failed this way leaves the document
> deleted but not purged - re-run the deletion once the table exists, it is idempotent. The docker
> image runs the script on every start, and the script is idempotent too.

### Breaking Changes

- **Integers beyond 2^53 − 1 are refused with `400`.** lib0 `1.0.0-rc.36` limits `s.$uint` to safe integers, so a `from`/`to`/`t` above `Number.MAX_SAFE_INTEGER` — e.g. `activity?to=1e20`, which used to mean "unbounded" — is now an invalid query or body. Omit the bound, or pass `Number.MAX_SAFE_INTEGER`. This applies to custom endpoints too: a `$query`/`$body` spec using `s.$uint` refuses such a value with `400` as well. ([`package.json`](package.json))

- **The normalized permission view has two more `history` keys.** `req.permissions.history` (and a websocket connection's view) now also carries `version` (a crud mask, `'----'` when not granted) and `publish` (a boolean). Code that deep-compares the normalized `history` object, or TypeScript that builds a `DocumentPermissionsV1Normalized` by hand, has to include them. Permission objects returned by an auth plugin are unaffected — both keys are optional there. ([`src/permissions.js`](src/permissions.js))

- **`version` is a reserved endpoint name.** It names the new built-in named-version endpoint, so a custom endpoint called `version` (in any api version) now fails at startup, like the other built-in names. ([API docs](API.md#custom-api-endpoints))

- **The top-level `events` config key is gone.** It was declared in `$config` but never read — `worker.events` is the hook that actually fires (`docUpdate` after each compaction, plus `taskStart`/`taskComplete`). Nothing changes at runtime: `$config` never inspects a key it doesn't declare, so a config object that still carries `events` keeps behaving exactly as it did, which is to say the callback never ran. A TypeScript config *literal* naming it now errors — move the callback to `worker.events.docUpdate`, which receives the merged `DocTable` plus its `docRef`. This supersedes the 0.3.0 entry about the top-level `events.docUpdate` signature; that callback had no call site to change. ([`src/types.js`](src/types.js))

### New Features

- **Named versions.** A version annotates a point `t` in the history of a document — typically an activity entry's `to` — with a `name` and the client's `custom` data (any lib0-any value): `{ type: 'version:v1', t, name, createdAt, updatedAt, createdBy, updatedBy, custom, published, publishedAt, publishedBy }`, where the timestamps and userids are the server's. `published` is reserved for future use: only an explicit value changes it (a new version starts unpublished), and only for callers granted the new `history.publish` — without it the flag is ignored, and published versions are frozen (`PUT`/`PATCH`/`DELETE` answer `403`). Publishing stamps `publishedAt`/`publishedBy`, which stay while the version stays published and are cleared when it is unpublished. Any other key is refused, and the characters of `name` plus the encoded bytes of `custom` are limited to `server.maxVersionSize` (default 64K). `/api/version/v1/{org}/{docid}` lists (`GET`), creates (`POST`), updates conditionally (`PATCH`), creates or replaces (`PUT`) and deletes (`DELETE`) them. `PATCH` is the recommended way to change a version: it only writes while the version's `updatedAt` is the one the client read, and answers `409 { code: 'version-conflict', version }` with the current version otherwise — `updatedAt` strictly increases with every write, so concurrent editors can't silently overwrite each other. `DELETE` takes the `updatedAt` the same way, so a version written since the client read it is never deleted. A `POST` without `t` names the last update of the document — the last update on the redis stream, else the last persisted row — never the server's clock. The activity cuts at them: no entry spans a version, the entry holding the last change up to `t` ends at `to: t` and carries the version as `version`, and a version without a change since the previous one is an entry of its own, flagged `isEmpty: true`; with `limit`, it reads no more than `limit` + 1 versions. Access is the new `history.version` crud mask inside the history facet (`r` clamps to the ray; `c` for `POST`, `u` for `PATCH`, `c`+`u` for `PUT` and `d` refuse a `t` before it; writes need an identity); the activity includes versions by default when the caller holds `r`, silently leaves them out otherwise, and refuses an explicit `?versions=true` without it. Stored in the new `yhub_ydoc_versions_v1` table — a hard deletion erases them, a soft one keeps them for a restore. Pruning a range around a version changes what it renders. ([API docs](API.md#versions), [`src/builtin-api.js`](src/builtin-api.js), [`src/permissions.js`](src/permissions.js))

- **Json responses carry a `bigint` as its decimal string.** `JSON.stringify` threw on one, so any response holding a `bigint` — now possible in a named version's `custom` data — answered json clients with a `500`. ([API docs](API.md#json-encoding))

- **`GET /activity?groupByUser=false`** — bundle consecutive changes into one entry regardless of who made them, so `groupMaxGap`/`groupMaxDuration` alone decide the grouping. The entry's `by` is then a deduplicated array of every contributing user-id (always an array, even for a single author; `null` for changes with no recorded author), and its `attributions`/`delta` keep each change's own author and timestamp instead of a uniform stamp. Default `true`, which is the previous per-author behavior. Useful for a "what happened to this document between 9am and 10am" timeline, where interleaved edits should read as one session rather than one entry per author switch. ([API docs](API.md#activity))

### Performance

- **`PATCH /api/ydoc/v1` no longer reads the document.** The `update` is appended to the document's redis stream as-is — what a websocket client's update has always done — instead of being fetched (postgres, possibly S3, a full merge) and diffed against the current state in a compute worker on every request. Correctness does not depend on the diff: `getDoc` accepts each content id once, so a body that re-sends content the server already holds neither re-attributes it nor overwrites it, and a pruned id can no longer be attributed again or brought back by a stale copy — a gap the diff used to hide. What does change: a body is stored, compacted and fanned out to connected clients in full, and a PATCH that adds nothing new now writes its body to the stream where it previously wrote nothing. **Send a delta** — `Y.encodeStateAsUpdate(ydoc, Y.encodeStateVectorFromUpdate(doc))` against the `doc` you fetched — rather than the whole document. `ComputePool.patchYdoc` is gone. Requires `@y/y` 14.0.0-rc.28, whose `mergeUpdates` keeps the encoding of an id it saw first — a garbage-collected stub merged in after the persisted history can no longer replace the content. Known limitation: a document pruned on an earlier release was compacted without the pruned ids in its `contentids`, so until it is pruned again a whole-document body from a client that held it before that prune can still attribute the pruned churn to the sender (its content stays pruned); a delta body cannot. ([API docs](API.md#patch-apiydocv1orgdocid))

### Fixes

- **A deferred S3 delete that hits a dropped connection no longer orphans the object.** `S3PersistenceV1.store` and `.retrieve` have always retried once when a call fails with a transient error, but the delete did not: `delete` schedules the erase 10 seconds later and nothing observes its result, so a `socket hang up` on a reused keepalive connection was logged as `error deleting object` and the object stayed in the bucket forever, paid for and unreferenced. The retry-once-on-transient logic is now shared by all three calls, so a deferred delete gets the same protection. The retry — which fired immediately before — now waits `retryDelay` milliseconds first (new `S3PersistenceV1` option, default `1000`), giving a dead socket time to be discarded rather than reusing it for the second attempt; this applies to `store` and `retrieve` as well, so a transient failure on those paths now costs an extra second before it succeeds. Set `retryDelay: 0` for the previous immediate behavior. Errors that are not transient are still never retried, and a retry that fails again is still logged and dropped. The grace period `delete` waits before erasing anything at all — previously a fixed 10 seconds — is now the `deleteDelay` option, still defaulting to `10000` ms. **Keep it at 10 seconds or more:** the window is what lets a reader that already resolved a reference finish fetching the bytes, so a shorter one races those in-flight reads and makes them fail to retrieve a document they were legitimately handed. Raising it only widens the window in which a deleted object is still billable. ([`src/plugins/s3.js`](src/plugins/s3.js))

- **A partial persistence plugin is no longer rejected at startup, and a plugin's `delete` is now validated.** `$persistencePlugin` declared `init` as required although `createYHub` has always invoked it as `p.init?.(yhub)`, so a plugin implementing only `retrieve` threw at `createYHub` instead of running. In the other direction, `delete` was missing from the schema altogether — `Persistence.deleteReferences` calls it, but a key absent from a schema's shape is never inspected, so a misspelled or mistyped `delete` passed validation and then silently never deleted anything. All four members (`init`, `store`, `retrieve`, `delete`) are now optional and checked when present. ([`src/types.js`](src/types.js))

- **Connection urls are no longer logged with their password.** `bin/init-db.js` logged the resolved `POSTGRES` url verbatim at `info` on every run, so a deployment running it as an initContainer shipped the database password to whatever scrapes pod stdout; `createPersistence` also put the full url into the error it throws when it can't connect, and a malformed `REDIS`/`POSTGRES` value produced a node `ERR_INVALID_URL` whose `input` property carries the offending string — pino's error serializer copies that onto the log record. All of them now report the parsed endpoint (`{ hostname, port, username, database }`) and never the url, and a url that doesn't parse fails with `malformed connection url` instead of an error carrying the string. The same descriptor is now on the `yhub initialized` line, which previously logged no host at all. **A password that was already logged is still in your log store — rotate it.** (yjs/yhub#70)

- **A present-but-empty `?branch=` is now refused with `400` instead of serving an empty branch.** Both route layers defaulted the branch with `?? 'main'`, which only substitutes when the key is *absent* — under uws a present-but-empty `branch=` yields `''`, so the request created and served a room whose branch was the empty string, with its own redis stream and its own persisted snapshots. From the user's side the document silently "lost" content depending on which URL variant a client built. The websocket upgrade now denies with `400 invalid branch` and the rest endpoints answer `400` with `{ code: 'invalid-branch' }` (before authentication runs); an absent `?branch` still means `main`. **A client that sends `branch=` today starts getting `400`s** — send `branch=main` or omit the parameter. Anything it already wrote sits on the `''` branch and is *not* migrated; read it back with `yhub.getDoc({ org, docid, branch: '' }, { gc: true })` before upgrading if it matters. (yjs/yhub#68)

- **A document written by `unsafePersistDoc` no longer stops websocket fan-out for every document on the server.** `unsafePersistDoc` stamped its row with the clock `<ms>-I`, which is not a valid redis stream id. The first client to open such a document handed it to the server's shared `XREAD`; redis rejected the whole read, so no document on that server received stream updates until the client disconnected. The same clock could also reach the trim script, which crashed and left the compact task retrying forever. New rows are stamped `<ms>-0`, and existing `-I` rows are read as `<ms>-0` — no migration needed. **Importers that write `yhub_ydoc_v1` rows or read its `t` column directly:** `t` is a redis stream id `<ms>-<seq>` with both parts numeric; use `<ms>-0` for rows that don't come from a stream. (yjs/yhub#61)

### Development

- **npm scripts and CI report failures again.** Every script that pipes its output into `pino-pretty` — `test`, `debug:test`, `start`, `start:server`, `start:worker`, `start:init`, `start:standalone` — and the CI test step exited with the status of `pino-pretty`, the last command of the pipeline: a test run with failing tests exited `0` and passed the CI step, a `start:init` that could not reach postgres exited `0` (so a deploy step running it carried on without the tables), and a crashed server or worker looked like a clean exit to whatever supervised it. The pipelines now run under `bash -o pipefail` and the CI step under `shell: bash` (which GitHub runs with `-o pipefail`; the default shell doesn't), so the exit status of the process decides. The scripts need `bash`. ([`package.json`](package.json), [`.github/workflows/test.yml`](.github/workflows/test.yml))

- **The local S3 dev container is now RustFS 1.0.0 instead of MinIO.** MinIO archived its community edition and removed the `minio/minio` images from Docker Hub on 2026-09-11, so `npm run dev:up` and CI could no longer pull them. The compose service is renamed `minio` → `s3`; host ports (9010 S3 API, 9011 console) are unchanged. All images in `compose.yaml` are now referenced fully qualified (`docker.io/...`), which podman-compose needs to pull them without a TTY. Every published dev port is bound to `127.0.0.1`, so the dev containers are no longer reachable from the network. The default dev credentials are now `yhub-dev-access-key` / `yhub-dev-secret-key` instead of `minioadmin` (an existing `.env` keeps working: compose passes its credentials to the container). If the dev environment was running when you pulled this change, docker compose removes the orphaned minio container on the next `npm run dev:up`; with podman-compose run `npm run dev:down` once first. The old `<project>_minio` volume is no longer declared, so under docker compose `npm run dev:release` does not drop it — `docker volume rm <project>_minio` reclaims the space. ([`compose.yaml`](compose.yaml), [`.env.template`](.env.template), [`.github/workflows/test.yml`](.github/workflows/test.yml))

## [0.9.0]

> **Upgrading:** `S3PersistenceV1` now offloads every branch and, on versioned buckets, deletes
> the object versions it recorded. Configure the plugin with `branches: ['main']` and
> `deleteVersions: false` to keep the previous behavior.

### Breaking Changes

- **`S3PersistenceV1` offloads every branch by default.** Previously only `main` was offloaded and
  other branches stored their assets inline in postgres. The new `branches` option controls it:
  `true` (the new default) offloads every branch, an array offloads only the listed ones —
  `branches: ['main']` restores the previous behavior. No migration is needed: the reference
  markers are per asset, existing inline rows stay valid, and the next compaction of a branch
  offloads its new version. ([README](README.md#s3-persistence-s3persistencev1))
- **`S3PersistenceV1` deletes object versions on versioned buckets.** A delete used to leave only a
  delete marker there, keeping every version forever. The new `deleteVersions` option controls it:
  `true` (the default) supplies the object version recorded on the reference at store time;
  `false` restores the marker-only behavior for operators who use bucket versioning as a safety
  net. Versions without a record — objects stored by older releases, or duplicates left by a
  crashed or concurrent compaction — are not searched for and deleted; expire them with bucket
  lifecycle rules. Restoring is manual either way: the postgres rows are dropped on deletion, so
  preserved blobs must be re-imported (e.g. via `unsafePersistDoc`). New IAM permission on
  versioned buckets: `s3:DeleteObjectVersion`. ([README](README.md#s3-persistence-s3persistencev1))

### New Features

- **`S3PersistenceV1` `enable` option.** `enable: false` loads the plugin without persisting: new
  assets store inline in postgres while already-offloaded references keep resolving and being
  cleaned up — pause offloading or migrate off S3 without losing access to existing documents.
  Default `true`. ([README](README.md#s3-persistence-s3persistencev1))

## [0.8.2]

### New Features

- **`GET /activity?groupExclude=agent-1,agent-2`** — exempt the listed userids from grouping: their consecutive edits stay individual activity entries while other users group as usual. ([API docs](API.md#activity))

## [0.8.1]

### Fixes

- **`PATCH /ydoc` no longer answers `403` for an `awareness` field the caller may not broadcast.** Presence without awareness `u` is dropped silently, as it is on the websocket; the `update` field still requires ydoc `u` and a refused update writes nothing. An awareness-only body without the permission answers `200` with nothing written. ([API docs](API.md#patch-apiydocv1orgdocid))

### Other

- Docs: the `c` and `d` positions of the `ydoc` and `awareness` masks are reserved and currently grant nothing — `'crud'` and `'-ru-'` are equivalent grants for now. ([API docs](API.md#permissions))

## [0.8.0]

> **Upgrading:** the auth plugin interface changed. Rewrite `server.auth` from
> `{ readAuthInfo, getAccessType }` to `{ authenticate, authorize }` (migration table below), and in
> custom endpoints replace `scope: 'doc'` with `'document'`, `req.room` with `req.docRef`,
> `req.accessType` with `req.permissions`, and drop `accessPurpose`.

### Breaking Changes

- **Permissions replace `AccessType`.** The auth plugin no longer answers `'r' | 'rw' | null`; it answers a typed permission object that states exactly what a subject may do with a document, and yhub enforces every part of it, on REST and on the websocket alike:

  ```js
  auth: createAuthPlugin({
    // who is asking - or null for an anonymous caller (reject a bad credential with apiError(401, ..))
    authenticate: async req => ({ userid: await verifyToken(req) }),
    // what they may do - one handler per scope, scopes without a handler deny
    authorize: createAuthorize({
      document: async ({ org, docid, branch }, user) => ({
        type: 'permissions:document:v1',
        ydoc: 'cru-',              // crud mask: r = read/sync, u = write (c and d are reserved, they do nothing yet)
        awareness: '-ru-',         // r = receive presence, u = broadcast it (c and d reserved as well)
        history: { from: 0, rollback: true, prune: false }, // attributed history from `from` (unix ms, 0 = all)
        delete: ['soft'],          // allowed forms of DELETE /ydoc: 'soft' and/or 'hard'
        endpoint: { '*': 'crud' }  // rest routes by name ('*' = fallback), by verb: get→r, post→c, put/patch→u, delete→d
      })
    })
  })
  ```

  What this changes for you:
  - **Destructive rights are granted by name.** `rollback`, `prune` and `delete` are no longer implied by write access. `DELETE /ydoc?hard=true` becomes possible over REST once `'hard'` is granted (it was programmatic-only).
  - **Every REST endpoint is gated by the `endpoint` facet** - builtin and custom, before the handler runs. The websocket is the endpoint named `ws` (`r` opens it, `u` allows sending updates). A grant without any `endpoint` entry opens nothing; `endpoint: { '*': 'crud' }` is the "everything" spelling.
  - **History is a ray.** `changeset`/`activity` only show history from `history.from` on (the query's `from` is clamped up to it), `?ydoc=`/`?delta=` additionally need ydoc `r`, and `gc=false` needs `from: 0`. Rollback and prune requests reaching before the ray are refused with `403`, never clamped. `from`/`to` must be non-negative integers (`400` otherwise).
  - **Anonymous callers exist.** `authenticate` returning `null` means "nobody", and `authorize` is still asked (public documents). yhub never answers `401` for a *missing* credential, with one exception: writing the document needs an identity because attributions carry the userid - `401 { code: 'unauthenticated' }` on `PATCH /ydoc`, `POST /rollback` and the websocket upgrade.
  - **Read-only connections can broadcast presence** when granted awareness `u` (their cursors used to be dropped).
  - **Denial is a value, a throw is an outage.** Return `null` to deny. A throw from either hook answers `503` (websocket re-check: close `1013`); a branded `apiError(status, ..)` passes through. An invalid or wrong-scope answer is a logged `500`, never a silent denial.
  - **`403` bodies name what is missing:** `{ error, code: 'missing-permission', required }`, where `required` is the permission object the request needed.
  - **Custom endpoints:** `req.permissions` (the normalized view, or `null`) replaces `req.accessType`; a handler checks the facets it touches with `checkPermissions(req.permissions, createDocumentPermissions({ ydoc: '-r--' }))`. `accessPurpose` is gone, and the built-in names (`ydoc`, `rollback`, `prune`, `changeset`, `activity`, `ws`) can no longer be reused by custom endpoints in any version.

  Migrating from `AccessType`: `'rw'` → `{ type: 'permissions:document:v1', ydoc: 'cru-', awareness: '-ru-', history: { from: 0 }, endpoint: { '*': 'crud' } }`; `'r'` → the same with `ydoc: '-r--'` and `endpoint: { '*': '-r--' }`; `null` → `null`. Org/global scopes: `{ type: 'permissions:org:v1', endpoint: { '*': 'crud' } }` (`'-r--'` for `'r'`). Add `rollback`, `prune` and `delete` deliberately. ([API docs](API.md#permissions), [migration](API.md#migrating-from-accesstype), [design](proposals/permissions.md))

- **`Room` is now `DocRef`.** The `{ org, docid, branch }` triple is a `DocRef` throughout the API: `Room` → `DocRef`, `$room` → `$docRef`, `req.room` → `req.docRef`, `DocDeletedError.room` → `.docRef`, worker event payloads' `room` → `docRef`. Routes, query params, SQL columns and redis key spellings are unchanged. ([naming](proposals/naming.md))
- **`demos/` and `bin/auth-server-example.js` are removed**, together with the unused `AUTH_PUBLIC_KEY`/`AUTH_PRIVATE_KEY` entries in `.env.template`. They showed a y-redis-era external-auth flow that yhub never calls; auth examples live in [GETTING-STARTED.md](GETTING-STARTED.md).

### New Features

- **`@y/hub/permissions`** - the permission toolkit for plugins: the creators (`createDocumentPermissions`, `createOrgPermissions`, ..), `documentPermissionsUnion` / `documentPermissionsIntersect` to compose grants (union several role grants, intersect to attenuate a token), `sanitizePermissions` for objects read from tokens or HTTP, `hasPermissions(granted, required)`, and the schemas. `createAuthorize`, `checkPermissions` and the creators are also exported from `@y/hub`.

### Fixes

- **Prune drops cached `changeset`/`activity` responses**, so pruned content no longer lingers in the cache until it expires.

## [0.7.0]

### Breaking Changes

- **Cross-origin browser access is closed by default.** The hardcoded `Access-Control-Allow-Origin: *` is gone: API requests and websocket upgrades from a foreign `Origin` are rejected with `403 { code: 'origin-not-allowed' }` unless `server.cors` allows them. Same-origin pages and non-browser clients keep working without configuration (same-origin is detected via `Sec-Fetch-Site` when the browser sends it, else a scheme-blind `Origin`/`Host` comparison, so TLS-terminating proxies are fine). ([API docs](API.md#cors))

### New Features

- **`server.cors`** (`CORS_ORIGIN` for the CLI / docker image) configures cross-origin access: `origin` (`'*'`, one origin, or an allowlist with `https://*.example.com` wildcards), `credentials`, `allowHeaders`, `exposeHeaders`, `maxAge`, `trustSameOrigin`. Misconfigurations (`'*'` with `credentials`, a bare `'*'` in `allowHeaders`, ..) fail at startup; `'*'` restores the old wide-open behavior and logs a warning. A custom endpoint can override it with its own `cors` field (`null` disables CORS for that endpoint). ([API docs](API.md#cors))

### Other

- **uws v20.69.0, adding Node 26 support.** Supported Node versions are now exactly 22, 24 and 26 (`engines.node: ^22.9.0 || ^24.0.0 || ^26.0.0`); Node 25 is no longer supported.

## [0.6.0]

> **Upgrading: run `npm run start:init` (`bin/init-db.js`) before starting this version.** It adds
> the `yhub_ydoc_tombstones_v1` table. Servers and workers do not create tables themselves, so
> without this step the first deletion — and every read of a document, which checks for one —
> fails with `relation "yhub_ydoc_tombstones_v1" does not exist`. The script is idempotent.

### New Features

- **Document deletion.** `yhub.deleteDoc(room, { hard?, by? })` deletes a document, `DELETE /api/ydoc/v1/{org}/{docid}` exposes the soft form over REST, and `yhub.restoreDoc(room)` undoes it. Deletion is recorded in a new `yhub_ydoc_tombstones_v1` table and is **per branch**, keyed `(org, docid, branch)` like everything else — deleting a document with all of its branches means deleting each of them. ([API docs](API.md#yhubdeletedocroom-opts), [`src/index.js`](src/index.js), [`src/persistence.js`](src/persistence.js))
  - A **soft** deletion only records that the document is gone: reads report it as deleted and every endpoint answers 404, connected clients are disconnected, but its rows and S3 objects are untouched and **compaction keeps running**, so updates still sitting on the Redis stream are persisted rather than trimmed away unpersisted. `restoreDoc` brings it back with its full history.
  - A **hard** deletion clears the stream and erases every row and asset immediately, and cannot be undone. It is programmatic only: `purpose` is advisory, so irreversible erasure is not reachable over REST.
  - Compaction never persists a hard-deleted room again. The barrier is a `WHERE NOT EXISTS` clause *inside* `Persistence.store`'s `INSERT`, not a check ahead of it — a compact task spends seconds to minutes merging between reading a room's state and storing it, and `ON CONFLICT` cannot catch a late write either because `t` is a fresh clock on every compaction. Guarding inside the statement also covers `unsafePersistDoc`, which reaches storage directly.
  - `yhub.getDoc` reports a deletion as `tombstone` rather than refusing it; each caller decides. Every reading endpoint — `GET`/`PATCH /api/ydoc/v1`, `rollback`, `prune`, `changeset`, `activity` — throws `DocDeletedError` (exported from `@y/hub`), which answers `404 { code: 'doc-deleted' }`; the WebSocket path closes with `4404`; the compact worker carries on, because it still has to trim the stream. `Persistence.retrieveDoc` returns the tombstone in the same statement as its rows (a `FULL OUTER JOIN`), so knowing costs no extra round trip. Custom endpoints that read a document should check `tombstone` the same way.
  - Cached `changeset`/`activity` responses are dropped when a document is deleted. A cache hit never reaches `getDoc`, so without this a response cached moments earlier would keep being served for up to `cacheTtl`. Cache keys are now `{prefix}:cache:{org}:{docid}:{branch}:{endpoint}:{args}` — room first — so the invalidation is an exact prefix match rather than a convention about argument order. ([`src/stream.js`](src/stream.js))
  - WebSocket clients are disconnected with close code `4404` (`wsCloseDocDeleted`), a permanent code in the `4400`-`4499` band, distributed as a new payload-free `ydoc:tombstone:v1` stream message. Clients following the band rule stop reconnecting on their own; dropping the local copy still needs an app-level handler.
  - Writes to a deleted room are not rejected at the Redis layer; they simply never reach postgres for a hard-deleted room and are trimmed away with the rest of the stream.
  - No retention sweeper ships. A daily task sweeps `yhub.getTombstones(org, { purged, before })` and hard-deletes what is due — see [the retention recipe](API.md#retention). Erasing content is not a verb of its own: it is only safe once `hard` is set, which is what arms the `store` barrier against a compaction still in flight.
- **`Persistence.retrieveAssets(room, include, { onlyReferences })` lists every asset a document stores, unresolved.** `retrieveDoc` is now built on it — retrieve, resolve, group — and the purge erases through it and the existing `deleteReferences`, so compaction and deletion share one path and both drop a row before the asset it points at; an interrupted purge leaves an orphaned object, never a reference to a missing one. Listing straight from the columns is also what fixes a stranding bug: `retrieveDoc` used to report only references that still *resolved*, so a version whose object had vanished kept its row forever, invisible to both compaction and deletion. No new plugin hook — `delete` stays the only asset-deletion entry point. ([`src/persistence.js`](src/persistence.js), [`src/types.js`](src/types.js))
- **`yhub_ydoc_v1` records whether each asset column holds a reference or the bytes themselves** — `gcDoc_is_reference` and friends, `NOT NULL DEFAULT true`. `onlyReferences: true` then leaves inline blobs in postgres instead of reading them out to discard them, which is what a purge of a non-`main` branch used to do (`S3PersistenceV1` only offloads `main`, so other branches store their assets inline). Existing rows read as `true` — "may be a reference" — so they are fetched and checked exactly as before: no backfill, and the `ALTER` is metadata-only. **Re-run `npm run start:init`.** ([`src/persistence.js`](src/persistence.js), [`bin/init-db.js`](bin/init-db.js))
- **Per-method `accessPurpose` on api endpoints.** A method may override its endpoint's purpose (`delete: { accessPurpose: 'admin', handler }`), so a destructive method can be gated more tightly than the reads beside it — setting it on the endpoint would silently change the purpose every existing caller of the other methods is authorized against. The built-in `ydoc` endpoint uses it for `delete`. ([API docs](API.md#authorization-and-purpose), [`src/api.js`](src/api.js))
- **`bin/init-db.js` now creates every table y/hub needs.** It previously guarded all of its DDL on `yhub_ydoc_v1` being absent, so a table added in a later release would never have been created on an existing deployment. It remains the only thing in y/hub that runs DDL — servers, workers, and the test harness never create tables, so schema changes stay an explicit operator step. ([`bin/init-db.js`](bin/init-db.js))

### Bug Fixes

- **Security: the api response cache could serve one document's content for another.** `cachedGet` built its Redis key by joining raw arguments with `:`, and the first three are always `org`/`docid`/`branch` — so `org='a:b',docid='c'` and `org='a',docid='b:c'` produced a byte-identical key, and a `changeset`/`activity` response (including the full ydoc under `?ydoc=true`) could be served across that boundary. Arguments are now escaped. ([`src/stream.js`](src/stream.js))
- **A docid could match foreign rooms when listing quarantine streams.** `encodeURIComponent` leaves `*` unescaped, and `org`/`docid` come verbatim off the url, so a docid like `draft*` widened the Redis glob `getQuarantineStreams` builds. Redis key components are now percent-encoded with `uriEncode`, which escapes `*` along with the rest of `!'()` — every other glob metacharacter (`?`, `[`, `]`, `\`, `^`) was already escaped — so no room name can widen a pattern. Key enumeration also uses `SCAN` rather than `KEYS`. Note that this changes the redis key spelling for rooms whose org/docid/branch contain any of `!'()*`: their in-flight stream entries are orphaned by the upgrade and trimmed away, so persist before deploying if that applies to you. ([`src/stream.js`](src/stream.js))
- **`stopWorker` never stopped the worker.** `startWorker` looped on `this._ctx` while `stopWorker` mutated `this._workerCtx` — a different object — so the loop was unstoppable and the re-entrancy guard in `startWorker` was permanently false. ([`src/index.js`](src/index.js))
- **`assetIdFromString` threw on `id:contentids:v1`**, which had no case and fell through to the unknown-type error. ([`src/types.js`](src/types.js))

### Documentation

- `DEPLOYMENT.md` and `README.md` documented tables that do not exist (`yhub_updates_v1`, `yhub_attributions_v1`, and a `yhub_ydoc_v1` with the wrong columns). They now describe the real schema and point at `npm run start:init`.

## [0.5.0]

### Breaking Changes

- **Error codes now encode retry semantics on both APIs — new [Errors](API.md#errors) section in the API docs.** WebSocket close codes `4400`-`4499` are permanent — don't reconnect until the app acts; today only `4401` 'permission revoked', now also exported from `@y/hub` as `wsCloseAuthRevoked` — `4500`-`4599` are reserved for transient yhub errors, and standard codes are used where they fit (`1011` internal error, `1013` try again later), all transient: clients reconnect with backoff unless `code >= 4400 && code < 4500`. REST: retry `5xx` and `429`, treat any other `4xx` as permanent. Behavior changes:
  - An auth plugin failure during a websocket re-check now disconnects with the transient code `1013` (`'auth recheck failed'`) instead of `4401` — a temporarily unreachable auth backend no longer looks like a revoke, so clients that stop on `4401` (per the documented guidance) recover automatically once the backend is back. Signal denial from `getAccessType` by returning `null`, not by throwing. ([`src/server.js`](src/server.js))
  - The backpressure disconnect now sends close code `1013` — previously it sent `400`, which is not a legal websocket close code (RFC 6455 allows 1000-4999), so clients actually observed an abnormal `1006` close. ([`src/server.js`](src/server.js))
  - A websocket upgrade with insufficient access is rejected with `403 Forbidden` instead of `401 Unauthorized`, matching the REST endpoints (`401` = unauthenticated, `403` = no access). ([`src/server.js`](src/server.js))
- **`changeset`/`activity` responses are now served as `application/x-lib0any` instead of `application/octet-stream`.** Bodies are byte-identical — the cached pre-encoded lib0-any payload was always x-lib0any content mislabeled as opaque bytes. Decode by content type as documented and nothing changes; the label now also makes the two endpoints eligible for json transcoding (below). ([`src/builtin-api.js`](src/builtin-api.js))
- **Malformed `ydoc` PATCH / `rollback` / `prune` bodies now answer the framework's `400 { error: 'invalid body: ...', code: 'invalid-body' }`** instead of the handler-crafted `'Invalid request body'` / `'error consuming request'` messages — the built-ins declare their bodies via the new `$body` spec (below). Semantic checks keep their messages: a PATCH with neither `update` nor `awareness` still answers `'Invalid request body'`, rollback/prune without a filter keep their `'... requires at least one filter ...'` errors. ([`src/builtin-api.js`](src/builtin-api.js))

### New Features

- **Auth plugins can signal a temporary auth-backend outage: throw `apiError(503, ...)`.** A branded `apiError` thrown from `readAuthInfo`/`getAccessType` propagates its status and message on rest requests and the websocket upgrade instead of the fail-closed `401`, telling clients the failure is transient. Unbranded errors keep rejecting with `401`. `503 Service Unavailable` joined the known status lines. ([`src/api.js`](src/api.js), [`src/server.js`](src/server.js), [`src/types.js`](src/types.js))
- **Opt-in json encoding for the rest api.** lib0-any stays the default; json is strictly per-request. Responses: `Accept: application/json` (the literal media type — `*/*` does not opt in) serves object results — error bodies and the pre-encoded changeset/activity responses included — as `application/json` with `Uint8Array`/`Buffer` values as base64 strings (any nesting depth), `undefined` as `null` (key preserved), and `Date` as epoch millis; string, raw-byte, and `Response` returns are unaffected. Request bodies: `Content-Type: application/json` on endpoints that declare `$body` — `s.$uint8Array` fields accept base64 strings and arrive in the handler as real `Uint8Array`s. ([API docs](API.md#json-encoding), [`src/api.js`](src/api.js))
- **Declarative request bodies for custom api endpoints: `$body`.** A non-`get` method may declare its body like `$query` — a shape object or any prebuilt schema: `post: { $body: { text: s.$string, attachment: s.$uint8Array.optional }, handler }`. The framework awaits the body, decodes it by content type, and passes the validated value as **`req.body`** (typed by the spec via `createApiEndpoint`) — json bodies are coerced via `s.coerce` (base64 strings become `s.$uint8Array` values), lib0-any bodies express exact types and are validated unchanged; invalid bodies answer `400 { error, code: 'invalid-body' }` without invoking the handler. Methods without `$body` are unchanged (`req.body` is `undefined`; `req.bytes()`/`req.any()` remain). The built-in `ydoc` PATCH, `rollback`, and `prune` endpoints are implemented on it. ([API docs](API.md#request-body-body), [`src/api.js`](src/api.js), [`src/types.js`](src/types.js), [`src/builtin-api.js`](src/builtin-api.js))
- **The worker `docUpdate` event now carries the room.** The event object passed to `worker.events.docUpdate` includes a `room` property alongside the merged `DocTable` fields, so a single callback can tell which document was compacted. ([`src/index.js`](src/index.js), [`src/types.js`](src/types.js))
- **New export `encodedAny(bytes)`: mark handler-returned bytes as pre-encoded lib0-any.** They are served as `application/x-lib0any` without re-encoding and transcode to json on `Accept: application/json` like an object result — unlike a plain `Uint8Array` return, which stays opaque `application/octet-stream`. Use it for cached `encodeAny` payloads; the built-in changeset/activity endpoints respond this way. ([API docs](API.md#return-values), [`src/api.js`](src/api.js))

### Dependencies

- **Bumped `lib0` to `^1.0.0-rc.25`** for base64→`Uint8Array` coercion in `s.coerce`, which lets one compiled `$body` coercer accept both json (base64 strings) and lib0-any (native bytes) bodies. ([`package.json`](package.json))

## [0.4.0]

### Breaking Changes

- **All routes moved under the api prefix with name-first order `/{apiPrefix}/{name}/{version}/...`; the old top-level routes are removed.**
  | old | new |
  |---|---|
  | `GET`/`PATCH /ydoc/{org}/{docid}` | `GET`/`PATCH /api/ydoc/v1/{org}/{docid}` |
  | `POST /rollback/{org}/{docid}` | `POST /api/rollback/v1/{org}/{docid}` |
  | `POST /prune/{org}/{docid}` | `POST /api/prune/v1/{org}/{docid}` |
  | `GET /changeset/{org}/{docid}` | `GET /api/changeset/v1/{org}/{docid}` |
  | `GET /activity/{org}/{docid}` | `GET /api/activity/v1/{org}/{docid}` |
  | `ws://{host}/ws/{org}/{docid}` | `ws://{host}/api/ws/v1/{org}/{docid}` |

  Custom endpoints swap segments too: `/api/{version}/{name}/...` → `/api/{name}/{version}/...` (yhub versions per-endpoint, so an endpoint's versions now group under its name). The old top-level routes answer uws' default `404`. WebSocket clients update the provider `serverUrl` (`ws://{host}/api/ws/v1`); the `branch`/`gc`/`customAttributions` query params are unchanged. Note for browser apps: `y-websocket` derives its BroadcastChannel name from `serverUrl + '/' + roomname`, so cross-tab channel identities change with the URL — tabs on the old and new URL won't BC-sync with each other during a rollout. ([API docs](API.md), [`src/api.js`](src/api.js), [`src/server.js`](src/server.js))
- **The built-in rest endpoints are now ordinary default endpoints, implemented on the custom-endpoint framework.** ([`src/builtin-api.js`](src/builtin-api.js)) Consequences:
  - Their names are taken at `v1`: a custom endpoint named `ydoc`/`rollback`/`prune`/`changeset`/`activity`/`ws` at `v1` (same url depth) throws the duplicate-endpoint error at startup; other versions (e.g. `name: 'ydoc', version: 'v2'`) are free.
  - Query parameters are validated via `$query` specs: junk values that previously fell back to defaults (`?gc=xyz`, `?from=abc`, an empty `?from=`) now answer `400 { error, code: 'invalid-query' }`; numbers follow `Number()` semantics instead of `parseInt` (`'5abc'` → 400, `'1e3'` → 1000); repeated query keys resolve last-wins. Undeclared attributes (e.g. an auth token in `?yauth=`) still pass through.
  - The object-returning responses (`GET`/`PATCH /api/ydoc/v1`, `rollback`, `prune`) are served as `application/x-lib0any` instead of `application/octet-stream` — bodies byte-identical, decode by content type. `changeset`/`activity` keep returning `application/octet-stream`.
  - Internal failures during patch/rollback/prune (e.g. a compute error after a valid body) now answer `500 Internal server error` instead of a misleading `400`; body-shape errors keep their 400 messages.
  - Bug fix: multi-chunk request bodies are now copied out of uws' neutered buffers by the shared framework body reader.
- **Custom api endpoint methods are now `{ $query?, handler }` objects.** `get: async req => ...` becomes `get: { handler: async req => ... }` — startup throws `"get.handler must be a function"` on the old bare-function form. The method object is the extension point for per-method options: `$query` today, per-method permissions and body schemas later. ([API docs](API.md#endpoint-definition), [`src/api.js`](src/api.js), [`src/types.js`](src/types.js))
- **`req.query` on custom api endpoints is now a plain object, not `URLSearchParams`.** Read attributes as properties: `req.query.get('q')` → `req.query.q`. Values are raw strings unless declared in the method's `$query` (below); repeated keys now resolve last-wins (previously `.get()` returned the first). Note that the type system cannot flag stale `.get(...)` calls — `req.query` is `{ [key: string]: any }` without a `$query` spec — so grep for `query.get`. ([API docs](API.md#the-request-object), [`src/api.js`](src/api.js), [`src/types.js`](src/types.js))

### New Features

- **Declarative query attributes for custom api endpoints: `$query`.** A method may declare its supported query attributes as a shape object — values are lib0 schemas, literals, or arrays of those (= unions): `get: { $query: { limit: s.$number.optional, order: ['asc', 'desc'] }, handler }` (a prebuilt `s.$object(..)` / `s.$partial(..)` works too). Query values arrive as url strings and are coerced against each attribute's schema via lib0's new `s.coerce` (numeric strings → numbers, `'true'`/`'false'` → booleans, literals match their string form, unions/optionals descended), then validated **before the request object is created**: invalid or missing required attributes answer `400 { error, code: 'invalid-query' }` naming the attribute (e.g. `invalid query: [limit] "abc" doesn't match number`), without invoking the handler. Undeclared attributes pass through as raw strings. Doc-scoped endpoints may declare `branch` to constrain the requested branch (e.g. `branch: 'main'`) — the server default `'main'` is validated when `?branch` is omitted; undeclared `branch` passes through. Typing follows suit: with `createApiEndpoint`, `req.query` is typed by the method's `$query` spec (e.g. `req.query.limit: number|undefined`), and `{ [key: string]: any }` without one. ([API docs](API.md#query-attributes-query), [`src/api.js`](src/api.js), [`src/types.js`](src/types.js))
- **Configurable api prefix: `server.apiPrefix`.** Rename the `/api` namespace to match your product's URL scheme — e.g. `apiPrefix: 'collaboration'` serves every endpoint — built-in, custom, and the websocket route — under `/collaboration/{name}/{version}/...`. Default remains `'api'`. The prefix must be a single bare path segment; there is no reserved-name list — with everything living under the prefix, former built-in route names (even `ydoc` or `ws`) are valid prefixes. ([API docs](API.md#custom-api-endpoints), [`src/api.js`](src/api.js), [`src/types.js`](src/types.js))

### Dependencies

- **Bumped `lib0` to `^1.0.0-rc.23`** for `s.coerce`, which powers the `$query` coercion. ([`package.json`](package.json))

## [0.3.1]

### New Features

- **Custom API endpoints (`server.api`).** Define your own rest endpoints — served from the same process and guarded by the same auth plugin as the built-in endpoints — via a new config section. `server.api` is an **array of endpoint definitions** (so multiple sources — your app, later: plugins — contribute endpoints by concatenation), mounted under `/api/{version}/{name}/...`, a namespace **contractually reserved for integrator endpoints**: y/hub will never register a built-in route under `/api/*`. ([API docs](API.md#custom-api-endpoints), [`src/api.js`](src/api.js), [`src/types.js`](src/types.js))
  - **Endpoint definition:** `{ name, version = 'v1', scope = 'doc', path, accessPurpose, get/post/put/patch/delete }`. `name` and `version` are single path segments, so every request has the fixed shape `/api/{version}/{apiname}/...` — easy for proxies to inspect positionally, and route overlap is structurally impossible. One `name` may serve several routes with distinct url depths (a collection route plus an item route via `path: '/:commentId'`); duplicate `(name, version)` at the same depth throws at startup, as do invalid names, non-string versions/purposes, reserved path-param names (`org`/`docid`/`branch`), and endpoints without handlers.
  - **Scopes:** `'doc'` → `/api/{version}/{name}/{org}/{docid}` (default), `'org'` → `/api/{version}/{name}/{org}`, `'global'` → `/api/{version}/{name}`.
  - **Authorization is automatic:** `get` requires `'r'` access, all other methods require `'rw'`. The customization point is the endpoint's `accessPurpose`, forwarded to the auth callbacks as a trailing `purpose` argument — one auth plugin can grant `rw` for purpose `'comments'` even on read-only docs, or return `null` for purpose `'moderation'` unless the user is an admin, making an endpoint private. Purpose is advisory: a purpose-unaware plugin simply applies plain doc access.
  - **Handlers** are plain async functions receiving a snapshot request object: the `yhub` instance (`req.yhub.getDoc(req.room, ...)`, `stream`, `persistence`, `computePool`, `agentTask`), `room`/`org`/`docid`/`branch`, `params` (named `path` segments), `query` (`URLSearchParams`), lowercased `headers`, `authInfo`, `accessType`, a live `aborted` flag (check between expensive steps and return early — aborted connections are never responded to), and body readers `bytes()` / `any()` (lib0-any-decoded).
  - **Return values:** a `Response` is written as-is (full-control escape hatch, e.g. JSON for third-party consumers), `null`/`undefined` → `204 No Content`, a string → `text/plain`, a `Uint8Array` → raw `application/octet-stream`, and anything else is lib0-any-encoded as **`application/x-lib0any`** — a dedicated content type that keeps the wire self-describing (clients decode by content type: `x-lib0any` → `decodeAny`, `text/*` → text, else raw bytes).
  - **Errors:** throw `apiError(status, message, extra?)` (new export) to respond with a status code and an any-encoded `{ error: message, ...extra }` body — use `extra` for machine-readable fields like `{ code: 'comment-not-found' }`. Only branded `apiError`s expose their message; any other exception (including foreign errors carrying a `status`) is logged and produces a generic `500` without leaking internals.
  - **Scope-aware typings.** `ApiEndpoint`/`ApiRequest` are scope-discriminated unions, so handlers are typed by their endpoint's `scope` even as plain object literals: doc-scoped handlers see a non-null `req.room`, org-scoped handlers see `req.org` only. For endpoints defined in separate modules, the new **`createApiEndpoint(name, opts)`** helper (exported next to `createAuthPlugin`) provides the same typings and preserves the literal endpoint name for future typed clients.
- **Kick users when permissions change: `yhub.recheckAuth(room, { users?, forceDisconnect? })`.** **Only start using this feature after *all* servers and workers run this yhub version** — older processes cannot read a room stream that contains an `auth:check:v1` entry and stall on it until the entry is trimmed. Distributes an `auth:check:v1` directive on the room's Redis stream; every server re-evaluates `auth.getAccessType(authInfo, room)` for its matching connections and disconnects them with the new close code **`4401` (`'permission revoked'`)** when the access type changed — including `rw` → `r` downgrades: the client reconnects and resyncs at its new access level (updating write access in place would silently drop the client's subsequent edits). Fails closed on auth plugin errors. `users` selects connections: `null` = all, a string matches by `userid`, a plain object matches connections whose authInfo contains all of its top-level properties (deep-equality per property). `forceDisconnect: true` skips the re-check and just drops the sessions — reconnects re-authenticate immediately, so revoke access in the auth backend first. Pending directives are applied to connections that were being set up concurrently (re-checked once in the open handler; never force-kicked, so a re-authorized user can't be kick-looped by a stale entry). No built-in REST route — expose a purpose-guarded [custom endpoint](API.md#custom-api-endpoints) calling `req.yhub.recheckAuth(...)`. Internally, the worker's compaction guard now allowlists content message types (`ydoc:update:v1`/`prune:v1`), so directive-only streams are trimmed without persisting. ([API docs](API.md#yhubrecheckauthroom-opts), [`src/server.js`](src/server.js), [`src/index.js`](src/index.js))
- **Auth plugin: org/global access callbacks and the `purpose` argument.** `getAccessType(authInfo, room, purpose)` gains an optional trailing `purpose` parameter (`null`-ish for all built-in endpoints and WebSocket connections — compare loosely with `purpose == null`; existing plugins keep working unchanged). Two new optional callbacks authorize the non-doc scopes: `getOrgAccessType(authInfo, org, purpose)` and `getGlobalAccessType(authInfo, purpose)` — **fail-closed**: when missing, endpoints of that scope deny all access (403). `readAuthInfo` is now typed to allow returning `null` (→ 401), matching its long-standing runtime contract. ([API docs](API.md#authorization-and-purpose), [`src/types.js`](src/types.js))

### Bug Fixes

- **REST error responses now carry their actual HTTP status codes.** uws locks the response status to `200 OK` once the first header is written; the shared error/preflight helpers wrote the CORS headers *before* `writeStatus`, so every REST error (`400`/`401`/`403`/`500`) was actually delivered as HTTP `200` with an error body, and the CORS preflight as `200` instead of `204`. All response writers now write the status first. **Note for clients:** error detection via `response.ok` now works; clients that decoded error bodies out of `200` responses keep working (bodies are unchanged). Error responses are now also served as `application/x-lib0any` (previously `application/octet-stream`). ([`src/api.js`](src/api.js), [`src/server.js`](src/server.js))
- **CORS unblocked for PUT/DELETE and custom headers.** `Access-Control-Allow-Methods` now includes `PUT` and `DELETE`, `Access-Control-Allow-Headers` includes `Authorization`, and the `OPTIONS` preflight reflects the request's `Access-Control-Request-Headers` — so browser calls using those methods or custom headers (e.g. `x-request-id`) no longer fail preflight. ([`src/api.js`](src/api.js), [`src/server.js`](src/server.js))

### Development

- **Local MinIO now uses host ports 9010 (S3 API) / 9011 (console).** The default 9000/9001 are commonly taken by other MinIO instances on dev machines, so `compose.yaml` remaps them. Update your `.env`: `S3_PORT=9010`. ([`compose.yaml`](compose.yaml), [`.env.template`](.env.template))

## [0.3.0]

### Breaking Changes

- **Changeset & activity delta rendering moved to `Y.AttributionsRenderer`; the diffing renderer (`Y.createDiffRenderer`) is gone.** Deltas now render the document **as it was at `to`** — a point-in-time baseline (`renderedContent` = insertions − deletions ≤ `to`) with the `from`/`to`/`by`/`withCustomAttributions`-filtered attributions overlaid — instead of diffing a `prevDoc`/`nextDoc` pair. Response changes: `GET /changeset?ydoc=true` now returns a single `ydoc` (a partially garbage-collected document at `to`; deleted content outside the attribution window is gc'd, in-range deletes kept restorable) instead of `prevDoc`/`nextDoc`. `GET /activity` now always returns `{ activity: [...] }` (previously a bare array) — the top-level shape is stable — and gains `ydoc=true` (adds a shared `ydoc`, with each entry carrying a `renderedContent` IdSet) and `attributions=true` (per-entry attribution `ContentMap`). Render client-side with `Y.createAttributionsRenderer` on a `gc: false` doc — see [Rendering with AttributionsRenderer](API.md#rendering-with-attributionsrenderer). ([`src/compute-worker.js`](src/compute-worker.js), [`src/compute.js`](src/compute.js), [`src/server.js`](src/server.js))
- **`events.docUpdate` config callback signature changed.** Following the `@y/y` upgrade (its `Attributions` class was removed), the second argument passed to a configured top-level `events.docUpdate` is now a `ContentMap` (`{ inserts, deletes }` IdMaps) instead of a `Y.Attributions` instance. ([`src/types.js`](src/types.js))

### Dependencies

- **Bumped `@y/y` to `^14.0.0-rc.24` and `lib0` to `^1.0.0-rc.22`.** Adapts to the renamed Renderer API (`Y.TwosetRenderer` → `Y.AttributionsRenderer`) and `Y.createContentIdsFromDoc`'s new required `insertsContainDeletes` argument. Import-API consumers that share `@y/y` types with yhub should upgrade in lockstep. ([`package.json`](package.json))

## [0.2.26] - 2026-06-24

### Bug Fixes

- **Awareness-only rooms are no longer persisted as empty documents.** The compaction guard decided whether there was anything to store by comparing the last persisted clock against `lastClock` — the id of the room stream's last entry *of any type*. Because `awareness:v1` messages live on the same stream, they advanced `lastClock`, so a room that only ever received awareness updates (presence/cursors, no document edits) would be persisted on every compaction as an empty Yjs document — a wasteful `yhub_ydoc_v1` row plus S3 assets, keyed at the awareness clock. The guard now compares against the last *content* clock: the newest `ydoc:update:v1` **or** `prune:v1` message, with awareness excluded. Awareness-only streams take the trim-only path and are never persisted (they are still trimmed, and the stream is deleted once its entries age past `minMessageLifetime`); prune directives still trigger compaction. ([`src/index.js`](src/index.js))

### Internal

- **Compaction skips the document fetch + merge when there is nothing new to persist.** The worker previously called `getDoc` — which pulls the persisted ydoc blobs from S3/Postgres and runs both `mergeUpdates` passes — *before* it could tell whether anything had changed, so every self-re-enqueued compaction cycle on a live room paid that cost just to discover there was nothing to do. The worker now does a cheap pre-check first: it pulls the Redis stream and the persisted clock (`persistence.retrieveDoc(room, {})` — a single `SELECT t`, no S3) concurrently, computes the last content clock, and on the no-op path trims **without** fetching or merging the document. `getDoc` gained an optional `cachedMessages` so the persist path reuses the stream already pulled instead of reading Redis a second time. ([`src/index.js`](src/index.js))

## [0.2.25] - 2026-06-22

### New Features

- **History pruning API.** `POST /prune/{org}/{docid}` and the import-API method `yhub.pruneDoc(room, filters)` permanently compact *churned* history — content that was both inserted **and** deleted within a filtered range. Filters mirror `/rollback` (`from`/`to` unix timestamps, `by`, `contentIds`, `withCustomAttributions`); only content whose insertion *and* deletion both fall in the range is pruned. The matched content is garbage-collected from the non-GC document and removed from the contentmap, so it no longer appears in the [activity](API.md#activity) or [changeset](API.md#changeset) APIs and no longer occupies storage — while live content (inserted but never deleted) and the current visible document state are untouched. Pruning the span between two activity entries effectively *merges* them; pass `{ from: 0, to: Number.MAX_SAFE_INTEGER }` to compact a document's entire history. **Irreversible:** the prune is distributed as a `prune:v1` directive on the Redis stream and baked into persistence on the next compaction (store-before-trim, so there is no lossy window). Internally adds a `computePruneSet` compute task (the strict intersection — `Y.intersectSets` — of the in-range insertions and deletions) and threads an optional serialized `IdSet` through `mergeUpdates` to drive `Y.gcIdSet`. ([API docs](API.md#prune), [`src/server.js`](src/server.js), [`src/index.js`](src/index.js), [`src/compute.js`](src/compute.js), [`src/compute-worker.js`](src/compute-worker.js), [`src/y-utils.js`](src/y-utils.js), [`src/types.js`](src/types.js))

### Bug Fixes

- **`stream.getMessages` debug logging no longer assumes every message carries an `update`.** The retrieval debug log read `m.update.byteLength` for every message; the new `prune:v1` directive has no `update`, so this would throw whenever debug logging was enabled and a prune directive was on the stream. The log now narrows by message type. ([`src/stream.js`](src/stream.js))

### Internal

- **Migrated to `@y/y`'s Renderer API** (now `^14.0.0-rc.20`). The attribution-manager constructors were replaced by renderers: changeset/activity delta rendering uses `Y.createDiffRenderer(prevDoc, nextDoc, { attrs })` consumed via `toDelta({ renderer })` / `toDeltaDeep({ renderer })` (previously `Y.createAttributionManagerFromDiff` passed positionally), and `Y.TwosetRenderer` replaces `Y.TwosetAttributionManager`. The rollback undo option `ignoreRemoteMapChanges` was renamed to `ignoreRemoteAttributeChanges`. ([`src/compute-worker.js`](src/compute-worker.js))

## [0.2.22] - 2026-06-05

### New Features

- **Per-room compaction disable API.** Three new methods on `Stream` for operationally freezing a room's Redis stream (e.g. for inspection or maintenance) without taking the room offline:
  - `stream.disableCompaction(room)` — atomically removes the room's pending compact task from the worker queue and adds the room to the `{prefix}:compaction_disabled` set. While disabled, workers never pick up the room and writes don't enqueue new compact tasks (the `addMessage` script checks the set), so the room's stream is neither persisted nor trimmed; live update distribution to connected clients is unaffected.
  - `stream.enableCompaction(room)` — removes the room from the disabled set and re-enqueues a compact task if the room's stream exists. No-op for rooms that aren't disabled.
  - `stream.getDisabledCompactionRooms()` — lists all rooms with disabled compaction.

  ([`src/stream.js`](src/stream.js))
- **`redis.clientOptions` config.** Additional options passed through to the node-redis client, e.g. `{ pingInterval: 10000 }` for keepalive PINGs. y/hub still controls `url`; `redis.socket` is merged into the final socket config; `clientOptions.scripts` are merged with y/hub's Lua scripts. ([API docs](API.md#configuration), [`src/stream.js`](src/stream.js), [`src/types.js`](src/types.js))

### Bug Fixes

- **A late-completing worker can no longer spawn a duplicate compact-task chain.** When a worker runs longer than `taskDebounce`, its compact task is reclaimed by another worker; both eventually finish and call `trimMessages` with the same task id. The XACK guard already prevented a duplicate *re-enqueue*, but the stream trim and the delete-when-empty ran unconditionally — so the late worker could DEL the room stream key while the reclaiming worker's successor task was still pending, and the next write (`EXISTS == 0`) would enqueue a second compact task. The result was two concurrent task chains for the same room: redundant compactions and recurring duplicate-key errors on persist (the hazard described in the `quarantine()` comment). `trimMessages` now gates all stream mutations (trim, delete, successor re-enqueue) on winning the XACK; a late completion is a pure no-op. ([`src/stream.js`](src/stream.js))

## [0.2.21] - 2026-06-03

### New Features

- **Experimental native merge via yrs (`@y-crdt/yn`).** y/hub can optionally delegate `mergeUpdates` to [y-crdt/yn](https://github.com/y-crdt/yn) — a thin Node.js binding over [yrs](https://github.com/y-crdt/y-crdt), the Rust port of Yjs — instead of running it in JavaScript. **Off by default and not production-ready**; intended for benchmarking the merge hot path. Enable with `USE_Y_NATIVE=1` (or `--use-y-native`), read via `lib0/environment.hasConf`. Server and worker evaluate the flag independently. Only the three `Y.mergeUpdates` call sites are affected — the inline fast path ([`src/compute.js`](src/compute.js)), the worker-thread merge task ([`src/compute-worker.js`](src/compute-worker.js)), and the WebSocket sync fan-out ([`src/server.js`](src/server.js)); everything else (sync protocol, attribution metadata, delta/changeset computation, awareness, snapshots, undo) continues to run on `@y/y`. When the flag is off, behavior is unchanged. Caveats: `@y-crdt/yn` exposes only `applyUpdates(gc, updates)` (no v2 update encoding), and protocol compatibility between yrs and `@y/y` 14's attribution-laden updates is **not verified**. See the [README](README.md#experimental-native-merge-via-yrs-y-crdtyn) for details. ([`src/y-utils.js`](src/y-utils.js))

### Internal

- **Consolidated `mergeUpdates` and `mergeUpdatesAndGc`.** The compute pool's two merge entry points are now a single `mergeUpdates(gc, updates, logContext)` where `gc` selects whether deleted content is garbage-collected. The shared merge implementation lives in [`src/y-utils.js`](src/y-utils.js) and is used by both the main thread and the worker pool, so the native/JS switch applies uniformly. ([`src/compute.js`](src/compute.js), [`src/compute-worker.js`](src/compute-worker.js))

## [0.2.19] - 2026-04-22

### New Features

- **`yhub.agentTask(room, opts, handler)`** — new import-API method for running LLM agent tasks against a room. The handler receives a freshly hydrated `Y.Doc` (gc'd snapshot of the room's current state) and an `Awareness` instance bound to it; edits to either are streamed live to all connected clients with attribution. Options: `author` (user-id, mapped to `insert`/`delete` content attributes), `displayedAuthor` (awareness `user.name`, defaults to `author`, never recorded in the contentmap), `promptBy` (sugar for `customAttributions: [{ k: 'promptBy', v: promptBy }]`), `customAttributions` (full `Array<{ k, v }>` matching the WS/REST shape), and `clearAwareness` (seconds — `0` = clear immediately on exit, `false` = leave in place; errors always clear immediately). The returned promise resolves only after the awareness disconnect has been broadcast. Errors from the handler or from stream forwarding are surfaced to the caller. ([`src/agents.js`](src/agents.js), [API docs](API.md#yhubagenttaskroom-opts-handler))
- **`PATCH /ydoc/{org}/{docid}` awareness support.** Body shape is now `{ update?, awareness?, customAttributions? }` with both `update` and `awareness` optional (at least one required). `awareness` carries bare `encodeAwarenessUpdate(...)` bytes — the same format the WS path puts on the stream — and is distributed to all connected clients through the same Redis channel. `customAttributions` only applies to `update`. ([API docs](API.md#patch-apiydocv1orgdocid), [`src/server.js`](src/server.js))
- **`GET /ydoc/{org}/{docid}?awareness=true`.** Returns `{ doc, awareness? }` with `awareness` as the merged room awareness in bare-bytes format — round-trippable through PATCH and directly consumable by `applyAwarenessUpdate`. Omitted when the room has no awareness state. Default response shape (no flag) is unchanged. ([API docs](API.md#get-apiydocv1orgdocid), [`src/server.js`](src/server.js))

### Bug Fixes

- **Strip phantom local client in `mergeAwarenessUpdates`.** The y-protocols `Awareness` constructor seeds its own `clientID` via `setLocalState({})`, which leaked as a phantom empty-state client to every consumer of the merged bytes (WS initial sync, GET `/ydoc?awareness=true`). The merger now removes its own clientID before encoding, so the `byteLength > 3` "empty awareness" check on the WS initial-sync path is now actually correct. ([`src/protocol.js`](src/protocol.js))

### New Features

- **Configurable activity grouping.** The `GET /activity` endpoint accepts two new query parameters: `groupMaxGap` (maximum gap in milliseconds between consecutive changes by the same user that still merges them into one entry, default `1000` — previously hardcoded) and `groupMaxDuration` (maximum total span in milliseconds of a grouped entry, default unlimited). Both only apply when grouping is enabled.

## [0.2.18] - 2026-04-22

### New Features

- **Stream quarantine API.** Three new methods on `Stream` for operationally isolating a room whose updates repeatedly fail to compact, without taking the room offline:
  - `stream.quarantine(room)` — atomically renames the live Redis stream to `{prefix}:quarantine_room:{org}:{docid}:{branch}:{qid}` and inserts a NOP entry into the (now empty) live key. The NOP uses a non-`m` field so every read path ignores it; its purpose is to keep the live key non-empty so a subsequent write doesn't enqueue a duplicate compact task alongside the pre-quarantine one. Returns the generated `qid`, or `null` if there is no live stream to quarantine.
  - `stream.getQuarantineStreams(room)` — returns the list of qids currently parked for a room. `stream.getAllQuarantineStreams()` returns `{room, qid}` pairs across every room.
  - `stream.unquarantine(room, qid)` — re-injects every message from the quarantined stream back into the live stream via the standard `addMessage` path (re-enqueueing the compact task if the live stream had been drained) and deletes the quarantine key. Returns the number of messages re-injected. The read + re-inject + delete is batched in a single `MULTI/EXEC`; quarantined streams are read-only by convention, so nothing writes between the XRANGE and the DEL.

## [0.2.12] - 2026-03-18

### Breaking Changes

- **Switched to Pino logging.** All logging now uses [Pino](https://github.com/pinojs/pino) instead of `lib0/logging`. Log output is structured JSON by default; use `pino-pretty` for human-readable output during development. All npm scripts now pipe through `pino-pretty`.
- **`redis.tlsCaCert` replaced by `redis.socket`.** The `redis.tlsCaCert` config field has been replaced with a generic `redis.socket` object that is merged into the Redis client socket config. See [node-redis socket options](https://github.com/redis/node-redis/blob/master/docs/client-configuration.md#socket-options) for available options.
- **`decodeContentMaps` API change.** The `decodeContentMaps` function signature/return type has changed.

### Improvements

- **Bumped Yjs to rc.2.** Updated `@y/y` to `^14.0.0-rc.2` and `lib0` to `^1.0.0-rc.5`.
- **Better error handling in WebSocket open handler.** Errors during the WebSocket `open` callback are now caught and handled gracefully instead of crashing the connection.
- **Improved worker failure logging.** Worker failures now produce more detailed log output for easier debugging.
- **Reduce log verbosity.** Avoid logging large objects and binary data in stream and worker logs. Log counts and summaries instead.

### Bug Fixes

- **Fixed rollback.** Resolved a rollback bug introduced alongside the Yjs rc.2 upgrade.

## [0.2.10] - 2026-03-06

### New Features

- **Redis TLS support (`tlsCaCert`).** Added an optional `redis.tlsCaCert` config field that accepts a PEM-encoded CA certificate string for TLS connections (`rediss://`).

### Performance

- **Compute worker thread pool.** All CPU-intensive Yjs operations (merge, rollback, changeset, activity, patch) are now offloaded to a pool of worker threads, keeping the main event loop free for I/O. Workers are created lazily up to `maxPoolSize` (defaults to `cpus - 1`). Stale workers running longer than 30 minutes are automatically terminated and replaced. Dead workers (e.g. from uncaught exceptions) are detected and recycled.
- **Smart `mergeUpdates`.** Small merges (≤ 5kb or single update) run synchronously to avoid worker overhead; larger merges are offloaded to a worker thread.

### Bug Fixes & Reliability

- **Fix `unsafePersistDoc` attribute names.** Content attribute names (`insert`/`insertAt`/`delete`/`deleteAt`) were incorrect. (Thanks @PabloSzx — #43)
- **Catch all floating promises.** Added `.catch()` handlers to previously unawaited promises in the Redis stream, S3 persistence, worker startup, and HTTP request handlers, preventing silent failures.
- **Fix worker hang on `--inspect`.** Worker threads no longer inherit `--inspect` flags from the parent process, which caused them to fail when binding to the same debugger port.
- **Fix dead worker recovery.** Workers that crash from uncaught exceptions are now correctly marked as dead before draining the task queue, preventing tasks from being sent to terminated threads.

### New Features

- **Activity API: `contentIds` filter.** Pass a base64-encoded `Y.ContentIds` to restrict activity results to changes that touch a specific set of Yjs content (e.g. a single YType attribute). Encode via `buffer.toBase64(Y.encodeContentIds(ids))`.

## [0.2.8] - 2026-02-27

- **`yhub.unsafePersistDoc`** — new import-API method to write and attribute a Yjs update directly to the database without going through Redis/WebSocket. Useful for server-side migration scripts.
- **S3 reliability fixes** — keepalive connections, automatic retry on transient failures, and graceful handling of nonexistent resources.
- **Rollback API** now uses the standard undo/redo model for KV (map) entries, matching the behaviour users expect from collaborative editors.
- **Faster update merging** — bumped `@y/y` dependency for more efficient Yjs update merging.

## [0.2.7] - 2026-02-23

- Fixed a remaining infinite-recursion crash in the activity API under certain document shapes.

## [0.2.6] - 2026-02-20

- **S3 multipart uploads** — large documents are now uploaded to S3 in parallel chunks, avoiding timeouts and memory pressure on the server.
- Fixed infinite recursion in the activity API when `delta=true` was requested on certain documents.

## [0.2.5] - 2026-02-17

- **KeyDB support** — KeyDB can now be used as a drop-in Redis alternative.
- **Activity API: `customAttributions` response field** — passing `customAttributions=true` now returns the list of custom attribution key-value pairs associated with each activity entry (deduplicated when grouping is enabled).

## [0.2.4] - 2026-02-17

- **Activity & WebSocket: filter by custom attributions** — the `/activity` endpoint and the WebSocket connection both now accept a `withCustomAttributions` query parameter (`key:value` pairs) to limit results to changes that carry matching attributions.

## [0.2.3] - 2026-02-16

This release focused on **performance** and the new **custom attributions** feature. Y/hub now avoids loading YDocs into memory during sync, making it possible to handle very large documents (300MB+) and thousands of concurrent WebSocket connections without breaking a sweat. REST API responses are now cached via Redis for efficient repeated access.

### Performance

- **Documents are never loaded into memory during sync.** Both WebSocket and REST endpoints now operate directly on binary-encoded updates, avoiding costly YDoc instantiation on every request. This drastically reduces memory usage and CPU overhead. ([`src/server.js`](src/server.js), [`src/index.js`](src/index.js))
- **Support for very large documents (300MB+).** Syncing huge Yjs documents works reliably for both WebSocket and REST clients.
- **Thousands of concurrent WebSocket connections.** Improved connection handling and error recovery allow the server to sustain high connection counts without degradation.
- **Smart caching for REST API responses.** The `/changeset` and `/activity` endpoints cache computed results in Redis. Cache TTL adapts to computation time: `cacheTtl + computeTime * 2`. Configurable via [`redis.cacheTtl`](src/types.js) (default: 5 seconds). ([`src/stream.js`](src/stream.js))
- **Optimized WebSocket initial sync.** The server now sends `syncStep1` after retrieving the document, improving sync reliability and reducing round-trips. The WebSocket provider timeout has been increased accordingly.

### Custom Attributions

Custom key-value attributions can now be attached to changes and used to filter rollbacks and changesets. See the [API documentation](API.md) for full details.

- **PATCH /ydoc** - Accepts an optional `customAttributions` field (`Array<{ k: string, v: string }>`) in the request body. Custom attributions are stored alongside standard attributions as `insert:<key>` / `delete:<key>` attributes. ([API docs](API.md#patch-apiydocv1orgdocid), [`src/server.js`](src/server.js))
- **POST /rollback** - Two new optional body fields:
  - `customAttributions` - attach custom attributions to the rollback (undo) changes themselves.
  - `withCustomAttributions` - filter which changes to undo by matching custom attribution key-value pairs. ([API docs](API.md#rollback), [`src/server.js`](src/server.js))
- **GET /changeset** - New `withCustomAttributions` query parameter using `key:value,key:value` format to filter changesets by custom attributions. ([API docs](API.md#changeset), [`src/server.js`](src/server.js))
- **Rollback safety.** The rollback endpoint now returns a `400` error when called without any filter (`from`, `to`, `by`, `contentIds`, or `withCustomAttributions`), preventing accidental full-document reverts.

### Bug Fixes & Reliability

- **Fixed S3 persistence race condition** when handling concurrent file transfers. ([`src/plugins/s3.js`](src/plugins/s3.js))
- **Fixed task cleanup ordering** in the worker by sorting redis clock values correctly before determining the last persisted clock. ([`src/persistence.js`](src/persistence.js))
- **Improved WebSocket error handling.** Client message processing is now wrapped in try/catch, and connections are properly cleaned up on errors. ([`src/server.js`](src/server.js))
- **Handle unacknowledged worker tasks.** Ghost tasks in the Redis worker stream are now detected and cleaned up automatically. ([`src/stream.js`](src/stream.js))

### Dependencies

- Bumped `redis` client to `^5.10.0`.
- Bumped `@y/protocols` to `^1.0.6-3`.
