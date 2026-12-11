# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

y/hub (`@y/hub`) is a scalable WebSocket backend for Yjs collaborative editing. It uses Redis for real-time update distribution and supports PostgreSQL + S3 for persistent storage. Licensed AGPL-3.0 or proprietary.

## Commands

### Lint
```bash
npm run lint           # standard + tsc --skipLibCheck
```

### Running Locally
```bash
npm run start          # Provision the dev environment, then run server + worker
npm run dev:up         # Only provision: allocate ports, write .env, start the dbs, init them
npm run dev:down       # Stop the dev containers (keeps the data volumes)
npm run dev:release    # Stop, drop the volumes, and release the port block
```

Server and worker can also be run individually:
```bash
npm run start:server
npm run start:worker
```

**Every worktree gets its own dev environment.** `scripts/dev-env.js` derives a block of 16
host ports from a hash of the worktree path (range 4416-4927, claimed in
`~/.cache/yhub/dev-ports/`), writes them into the managed section at the bottom of `.env`, and
starts a compose project named after the worktree. The servers of the test suite get 32 ports
per worktree in a range of their own (20000-21023): `TEST_PORT` is the first, and a test that
starts a hub takes one of the others with `utils.testHubPort(n)`. Several worktrees can
therefore run their databases and test suites at the same time without sharing anything.
Anything you write *above* the managed marker in `.env` is preserved.

### Testing
`npm test` provisions the dev environment first (via the `pretest` hook), so no manual setup is
needed. Tests run against the database `TEST_POSTGRES_DATABASE` and the bucket `TEST_S3_BUCKET`,
with servers on ports derived from `TEST_PORT`, so they never touch your dev data.

The tables must already exist. `npm run dev:up` (which `pretest` calls) runs `bin/init-db.js`,
so a release that adds a table is picked up automatically on the next run. Nothing creates them
implicitly: not the test harness, not the server, not the worker. `dev:up` also runs
`bin/migrate-redis.js`, for the dev prefix and the suite's `yhub:testing` and
`yhub:testing:shutdown`: yhub does not start on a redis volume that still holds the keys of 0.11.

```bash
npm test               # Run all tests
npm test -- --filter "\[12/"   # Re-run a single test
npm run test:cluster   # Run all tests against a redis cluster (three primaries in one container)
npm run test:sentinel  # Run all tests against a primary, a replica and three sentinels (one container)
```

`npm run test:cluster` is the same suite with `TEST_CLUSTER=true`: `dev:up` then also starts the
`valkey-cluster` compose service, and the shared test hub connects with `redis.mode: 'cluster'`.
`npm run test:sentinel` does the same with `TEST_SENTINEL=true`, the `valkey-sentinel` service and
`redis.mode: 'sentinel'`. Both use the same postgres and bucket as `npm test`, so the three must
not run at the same time. The nodes of both services ask for a password, which the suite gives in
the url.

Two test runs *within the same worktree* still share a redis prefix and postgres table and must
stay serial. Across worktrees they are fully independent.

The suite runs with `redis.minMessageLifetime: 3000`, because every test waits until the streams
of the one before it are trimmed. A server needs 20 seconds with its 5-second pub/sub ping, so
`tests/utils.js` lowers `stream.pingInterval` on the hubs it creates. A test that creates a
stream or hub by another way and subscribes with it sets `utils.pingInterval` too.

Tests use `lib0/testing` (not Jest/Mocha). The test runner is `tests/index.js` which imports all test modules. There is no built-in way to run a single test file — all suites run together. To debug:

```bash
npm run debug:test     # Tests with --inspect-brk
```

Environment variables needed for tests: the `YHUB_REDIS_*`, `YHUB_POSTGRES_*` and `YHUB_S3_*` connections, `TEST_POSTGRES_DATABASE`, `TEST_S3_BUCKET`, and for the cluster and sentinel runs `TEST_REDIS_CLUSTER_PORT_0` / `TEST_REDIS_SENTINEL_PORT_2` (the node passwords are the fixtures of `compose.yaml`). `npm run dev:up` writes all of them. See `.env.template`.

**When writing or running tests, use the `lib0-testing` skill** for guidance on the `lib0/testing` and `lib0/prng` APIs, test structure, fuzz/property-based testing patterns, and runner setup.

## Architecture

### Components
- **Server** (`src/server.js`, `bin/server.js`) — uWebSockets.js WebSocket server. Accepts client connections, streams updates through Redis, serves initial sync by merging persisted + cached data. Stateless after initial sync.
- **Worker** (`src/worker.js`, started by `YHub.startWorker`, `bin/worker.js`) — Background process that finds the orgs with tasks, claims tasks, merges pending updates, persists to S3/PostgreSQL, and trims Redis streams. With an org's `presence` task it checks who is still connected. It leaves alone what a newer release wrote: a task of an unknown type, and a stream that holds a message of an unknown type.
- **Stream** (`src/stream.js`) — The public `yhub.stream`, and the document stream itself: one redis stream per document for what must be replayable (updates, prunes, tombstones, auth checks). It composes the modules in `src/redis/`.
- **Redis layer** (`src/redis/`) — Design in `proposals/document-stream.md`. Nothing outside `src/redis/` and `src/stream.js` knows a key name or a line of Lua; each module owns the Lua for its keys and exports it as `scripts`, which `stream.js` registers. Internal functions take the `Stream` and are marked `@internal`.
  - `keys.js` — the key layout and its version. Every key of an org carries the hash tag `{<org>}`, the org indexes carry `{orgs}`, so yhub runs on a Redis Cluster. Redis holds the version in `layout:{orgs}`; `createStream` refuses the keys of another layout, and those of 0.11 until `bin/migrate-redis.js` ran. A release that renames a key or changes what one holds raises `layoutVersion` and ships a migration.
  - `client.js` — the only module that knows `redis.mode`: it builds a `RedisInstance` for a single node, a cluster or a master behind sentinels - the client, its `primaries()`, and the transport of its subscriptions. On a cluster and with sentinels `redis.url` may be a list of urls to ask first. It asks for RESP3 on every connection, and yhub exits if redis refuses it or the credentials of the url.
  - `global.js` — every call on the `{orgs}` slot: the updated-orgs index, `next_task_id`, which lists the orgs that have tasks, and the layout version.
  - `org-tasks.js` — every call on one org's task queue `task:{<org>}`: a `compact` task per document, and one `presence` task while the org has a presence index.
  - `awareness.js` — awareness: a hash + zset per document that hold the current state, stamped with the writer's `userid`.
  - `presence.js` — who is connected (`yhub.getPresence`, design in `proposals/presence-index.md`): a zset of connections per document that expires, renewed by the servers' heartbeat, and the org's index `presence_docs` of the documents with connections, which the worker empties. A server lists every websocket of an authenticated user unless it connected with `presence=false`.
  - `pubsub.js` / `pubsub-managed.js` — sharded pub/sub transports that report when notifications may have been lost: for a single node, and for a client that owns its subscriptions (cluster, sentinel).
  - `subscriptions.js` — `DocSubscriptions`: every write publishes its clock, a server pulls what a notification announces (once more if the pull ends below the announced clock), and closes a document's sockets with 1013 when it fell behind.
  - `migrate.js` — the one-time migration from the 0.11 key layout (`bin/migrate-redis.js`).
- **Persistence** (`src/persistence.js`) — PostgreSQL layer. Stores metadata (state vectors, content maps, S3 references) in `yhub_ydoc_v1` table.
- **Permissions** (`src/permissions.js`, exported as `@y/hub/permissions`) — typed permission objects per scope (document/branch/org/global), positional CRUD masks, normalization, the union/intersect merge algebra, and the containment check `hasPermissions(granted, required)`; its throwing REST form `checkPermissions` (in `src/api.js`, exported from `@y/hub`) gates every rest handler. Design docs in `proposals/permissions.md` + `proposals/naming.md`.
- **Auth plugin** (`src/auth.js`) — the plugin is a subclass of the exported class `AuthPlugin`, configured as top-level `conf.auth` (required with `server`) and instantiated at startup as `yhub.auth`. Its methods: `authenticate`, `get{Global,Org,Branch,Document}Permissions`, `filterAuthorized{Orgs,Branches,Documents}`. The defaults: `authenticate` answers anonymous, the getters throw `methodUnimplemented` (a route of that scope is a 500), the filters ask their getter. The getters other than global take a list and answer `{ resource, permissions }` per resource, in order. `createAuthPlugin(def, { timeout })` builds the subclass, defining a method only for each def member (which receives `yhub` first); those methods check the length and every resource, normalize the permissions, and bound every call by the timeout (503 / ws 1013). `createAuthPlugin` is the preferred way, and our own code (bin, benchmarks, tests, doc examples) only uses it; a hand-written subclass is a documented alternative, called as written, with no guards (only `testAuthPluginSubclass` exercises it). yhub's own gates and custom endpoints call `yhub.auth` directly.
- **Compute Pool** (`src/compute.js`, `src/compute-worker.js`) — Worker thread pool for CPU-intensive Yjs operations (merging updates, garbage collection, changesets).
- **Plugins** (`src/plugins/`) — Pluggable storage backends. Currently only `s3.js` (S3PersistenceV1, on `@aws-sdk/client-s3`; its `client` option is the SDK's `S3ClientConfig`, `bin/env-conf.js` `s3ClientConfFromEnv` maps the `YHUB_S3_*` env vars to it).

### Key entry points
- `src/index.js` — Main module. Exports `YHub` class and `createYHub()` factory.
- `src/types.js` — Type definitions and schema validators using `lib0/schema`.
- `src/protocol.js` — Binary WebSocket protocol encoding/decoding.
- `bin/yhub.js` — CLI entry point that starts both server and worker.

### Configuration
yhub's own entry points (`bin/`) read environment variables (or the equivalent `--kebab-case` cli
parameters); the library itself takes a config object and reads none. `.env.template` is the
reference that lists every variable - a new variable goes in there, and the docs link to it instead
of listing variables.

- **Named by subsystem.** `YHUB_*` for what server and worker share (connections, logging,
  shutdown), `YHUB_SERVER_*` for the server only, `YHUB_SERVER_WS_*` for its websocket messages
  only, `YHUB_WORKER_*` for the worker only. Exceptions: `PORT` (set by PaaS platforms; a Service
  named `yhub-server` would make Kubernetes set `YHUB_SERVER_PORT`) and `UWS_HTTP_MAX_HEADERS_SIZE`
  (read by uWebSockets.js). Dev and test tooling uses `DEV_*` / `TEST_*`, never `YHUB_*`.
- **A connection is a url plus parts**, read only through `connectionFromEnv` in `bin/env-conf.js`:
  `YHUB_<NAME>_URL` (`_ENDPOINT` for S3, which the SDK calls that) and/or `_HOST`, `_PORT`,
  `_USERNAME`, `_PASSWORD`. The url is the base, a part fills in what it leaves out, and a part that
  disagrees with it throws - neither silently wins. The docs recommend the url alone, with host,
  port and credentials; `_PORT` fills in a url without a port (how the dev `.env` writes each port
  once); the other parts are the alternative to a url. A new database gets an adapter next to
  `redisFromEnv` / `postgresFromEnv` / `s3ClientConfFromEnv`.
- **Credentials never stay in a url, nor in a property.** The helper strips them from the url (so
  the url may be logged) and the adapters hand them to the client only in a function: node-redis
  `credentialsProvider`, postgres.js `password: () => ...`, the S3 SDK's `credentials` provider.
  No error message contains a password or a whole url.
- **Never name a variable `YHUB_PORT*`, `*_SERVICE_HOST`, `*_SERVICE_PORT*` or `*_PORT_<n>_TCP*`**:
  Kubernetes sets those for every Service of a namespace. A `*_PORT` is only read with `parsePort`,
  which rejects a `tcp://...` value with the hint `enableServiceLinks: false`.
- **`src/` reads no environment variable.** The library takes everything from the config object of
  `createYHub(conf)` (the log level: the exported `logger.level`, which the compute threads take
  over when they start). `bin/` - and tests and benchmarks - read the environment through
  `bin/env-conf.js` and build the config. `testLibraryReadsNoEnv` enforces it. What third-party
  code reads itself (uWebSockets.js, the AWS SDK, postgres.js) is listed in `.env.template`.
- yhub ignores a renamed variable. Put the old name into `renamedEnv` in `scripts/dev-env.js`, so
  that `npm run dev:up` renames it in existing `.env` files.

### Code Style
- **Minimalistic and correctness-focused.** Keep code short, direct, and free of unnecessary abstractions. Don't add defensive code, extra error handling, or validation beyond what is needed. Prefer simple, correct implementations over clever or verbose ones.
- Pure JavaScript with JSDoc type annotations (no .ts files). TypeScript is used only for declaration generation (`emitDeclarationOnly`).
- Linted with [standard](https://standardjs.com/) (no semicolons, 2-space indent).
- ESM (`"type": "module"`) throughout. Node 26 required (`engines.node: ^26.0.0`), locally, in CI and in the Docker images. uws 20.69.0 has no binary for a later Node.
- Heavy use of `lib0` utilities (encoding, decoding, logging, promises, schemas).
- Schemas defined with `lib0/schema` (`s.$object`, `s.$union`, `s.$literal`, etc.) for runtime validation.

### Data Flow
1. Client connects via WebSocket → server authenticates via the auth plugin's `authenticate`, then authorizes the document via `yhub.auth.getDocumentPermissions`
2. Server sends initial sync (merged from PostgreSQL/S3 + Redis cache)
3. Client updates flow: Client → Server → Redis stream + notification on the document's channel → every server that follows the document pulls the stream → other clients
4. Worker picks a due org from `next_task_id` → claims tasks from the org's queue → merges updates → stores in S3 → updates PostgreSQL metadata → trims Redis
