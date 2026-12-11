# y/hub :tophat:
> y-websocket compatible backend using Redis for scalability. **This is beta
> software!**

y/hub is an alternative backend for y-websocket. It only requires a redis
instance (Redis 7.0 or later, or Valkey 7.2 or later; a single node, a cluster or sentinels)
and a storage provider (S3 or Postgres-compatible).

* **Memory efficient:** The server doesn't maintain a Y.Doc in-memory. It
streams updates through redis. The Yjs document is only loaded to memory for the
initial sync.
* **Scalable:** You can start as many y/hub instances as you want to handle
a fluctuating number of clients. No coordination is needed.
- **Auth:** y/hub works together with your existing infrastructure to
authenticate clients and check whether a client has read-only / read-write
access to a document.
- **Database agnostic:** You can persist documents in S3-compatible backends, in
Postgres, or implement your own storage provider.

### Licensing

y/hub is dual-licensed (either [AGPL](./LICENSE) or proprietary).

Please contact me to buy a license if you intend to use y/hub in your
commercial product: <kevin.jahns at pm.me>

Otherwise, you may use this software under the terms of the AGPL, which requires
you to publish your source code under the terms of the AGPL too.

## Architecture

y/hub is designed as a distributed system with the following components:

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│   Clients   │────▶│   Server    │────▶│    Redis    │
│ (y-websocket)│◀────│  (WebSocket)│◀────│  (pub/sub)  │
└─────────────┘     └─────────────┘     └─────────────┘
                           │                   │
                           │                   ▼
                           │            ┌─────────────┐
                           │            │   Worker    │
                           │            │ (background)│
                           │            └─────────────┘
                           │                   │
                           ▼                   ▼
                    ┌─────────────┐     ┌─────────────┐
                    │  PostgreSQL │     │     S3      │
                    │  (metadata) │     │   (blobs)   │
                    └─────────────┘     └─────────────┘
```

### Components

Redis is used as a "cache" and a distribution channel for document updates.
Normal databases are not fast enough for handling real-time updates of
fast-changing applications (e.g. collaborative drawing applications that
generate hundreds of operations per second). Hence a redis-cache for temporary
storage makes sense to distribute documents as fast as possible to all peers.

A persistent storage (e.g. S3 or Postgres) is used to persist document updates
permanently. You can configure in which intervals you want to persist data from
redis to the persistent storage. You can even implement a custom persistent
storage technology.

The y/hub **server component** (`/bin/server.js`) is responsible for accepting
websocket-connections and distributing the updates via redis streams. Each
document is represented as a redis stream. The server component assembles updates
stored redis and in the persistent storage (e.g. S3 or Postgres) for the initial
sync. After the initial sync, the server doesn't keep any Yjs state in-memory.
You can start as many server components as you need. It makes sense to put the
server component behind a loadbalancer, which can potentially auto-scale the
server component based on CPU or network usage.

The separate y/hub **worker component** (`/bin/worker.js`) is responsible for
extracting data from the redis cache to a persistent database like S3 or
Postgres. Once the data is persisted, the worker component cleans up stale data
in redis. You can start as many worker components as you need. It is recommended
to run at least one worker, so that the data is eventually persisted. The worker
components coordinate which document needs to be persisted through one task
queue per org (`{prefix}:task:{<org>}`) and an index of the orgs that have tasks
(`{prefix}:next_task_id:{orgs}`).

Authorization runs in-process: you pass an auth plugin (built by
`createAuthPlugin` from your functions) as `auth` to the configuration, and
yhub calls it as `yhub.auth`. `authenticate` establishes who is asking — e.g.
by verifying a JWT your app issued — `getDocumentPermissions` (and its org,
branch and global siblings) answers what that user may do with specific
documents, and `filterAuthorizedDocuments` which of many documents hold one
requirement, in one call (by default answered from `getDocumentPermissions`).
See [GETTING-STARTED.md](./GETTING-STARTED.md) for examples.

## How Documents Are Stored

y/hub uses a hybrid storage approach optimized for both real-time performance
and durability.

### Real-time Layer (Redis)

When a client sends an update:
1. The update is appended to the document's Redis stream (`{prefix}:doc:{<org>}:{docid}:{branch}`)
2. The same call publishes the stream id on the document's channel. Every server that has the
   document open pulls the stream up to that id and sends the update to its clients
3. A task is queued for the worker to persist the update

Awareness is not on that stream. Redis holds its current state per document, and each
state is stamped with the `userid` of the connection that wrote it. Next to it, Redis holds which
users are connected to which documents
([`yhub.getPresence`](./API.md#yhubgetpresenceorg-opts)).

Every key of an org carries the Redis Cluster hash tag `{<org>}` (the braces are part of the key),
so y/hub runs on a single node and on a cluster alike. See
[DEPLOYMENT.md](./DEPLOYMENT.md#redis-cluster).

### Persistence Layer (PostgreSQL + S3)

The worker periodically:
1. Reads pending updates from Redis streams
2. Merges them with the existing document state
3. Stores the merged update blob in S3
4. Stores metadata (state vector, content map, S3 reference) in PostgreSQL
5. Cleans up old updates from both storage layers

### Database Schema

Tables are created by `npm run start:init` — see
[STORAGE-ARCHITECTURE.md](./STORAGE-ARCHITECTURE.md#schema-creation) for the full layout and when
to re-run it.

```sql
-- Document versions. One row per compaction; rows are additive and merged on retrieval.
CREATE TABLE yhub_ydoc_v1 (
    org         text,           -- Organization/namespace
    docid       text,           -- Document identifier
    branch      text,
    t           text,           -- The last persisted update clock: the redis stream id of the last
                                -- message that changed the document (update, prune or deletion)
    created     INT8,           -- Unix ms, derived from `t` - the clock `GET /updated` reports
    gcDoc       bytea,          -- Garbage-collected update (or an S3 reference)
    nongcDoc    bytea,          -- Full-history update (or an S3 reference)
    contentmap  bytea,          -- Attribution content map
    contentids  bytea,          -- Accepted content ids, pruned ones included
    PRIMARY KEY (org, docid, branch, t)
);

-- One row per deleted document. See `yhub.deleteDoc`.
CREATE TABLE yhub_ydoc_tombstones_v1 (
    org         text,
    docid       text,
    branch      text,
    deleted_at  INT8    NOT NULL, -- Unix ms
    hard        boolean NOT NULL, -- content erased immediately and irreversibly
    purged_at   INT8,             -- Unix ms the content was erased; NULL while it still exists
    by          text,
    PRIMARY KEY (org, docid, branch)
);

-- Named versions: annotated points in the history of a document. See API.md#versions.
CREATE TABLE yhub_ydoc_versions_v1 (
    org         text,
    docid       text,
    branch      text,
    t           INT8,             -- Unix ms, the point in the history (an activity `to`)
    name        text    NOT NULL,
    custom      bytea   NOT NULL, -- the client's data, lib0-any encoded
    published   boolean NOT NULL DEFAULT false, -- reserved for future use
    published_at INT8,            -- Unix ms (redis TIME) of the publication, NULL while unpublished
    published_by text,
    created_at  INT8    NOT NULL, -- Unix ms (redis TIME)
    updated_at  INT8    NOT NULL, -- Unix ms (redis TIME)
    created_by  text,
    updated_by  text,
    PRIMARY KEY (org, docid, branch, t)
);
```

### Update Encoding

Updates stored in PostgreSQL reference S3 objects:

```javascript
// Stored in PostgreSQL (update column)
{ type: 's3:update:v1', path: 'org/docid-randomhex' }

// Stored in S3 at the path above
{ type: 'update:v1', update: Uint8Array }
```

## Configuration

The bin scripts (`bin/yhub.js`, `bin/server.js`, `bin/worker.js`) and the docker images are
configured with environment variables, or the equivalent `--kebab-case` cli parameters.
[`.env.template`](./.env.template) lists every one of them. The library reads none:
`createYHub(conf)` takes everything from its config object, and the log level is the exported
`logger.level` (`import { logger } from '@y/hub'`). For local development, `npm run dev:env` creates
a `.env` from `.env.template` and fills in the connection details of a dev environment that is
unique to your checkout (see [Local Development](#local-development)).

A variable is named after the part of yhub it configures: `YHUB_*` for what the server and the
worker share, `YHUB_SERVER_*` for the server (`YHUB_SERVER_WS_*` for its websocket messages), and
`YHUB_WORKER_*` for the worker. The server listens on `PORT`.

We recommend one url per connection (`YHUB_REDIS_URL`, `YHUB_POSTGRES_URL`, `YHUB_S3_ENDPOINT`),
with the host, the port and the credentials in it. A url without a port takes it from `…_PORT`.
Without a url, `…_HOST`, `…_PORT`, `…_USERNAME` and `…_PASSWORD` make one. A part that disagrees
with the url stops yhub. The credentials never stay in the url, so the url that yhub logs carries
none.

```bash
YHUB_REDIS_URL=redis://localhost:6379
YHUB_POSTGRES_URL=postgres://yhub:secret@localhost:5432/yhub
YHUB_S3_ENDPOINT=http://localhost:9000 # unset for AWS S3
YHUB_S3_ACCESS_KEY=yhub-dev-access-key
YHUB_S3_SECRET_KEY=yhub-dev-secret-key
YHUB_S3_BUCKET=yhub                    # S3 persistence is off while unset
PORT=4400
# YHUB_SERVER_CORS_ORIGIN=https://app.example.com
```

## Integration Guide

### 1. Set up infrastructure

```bash
npm run dev:up
```

This starts Valkey, PostgreSQL and RustFS in containers, creates the PostgreSQL
tables and the S3 buckets, and writes the connection details to `.env`. Ports are
allocated per checkout - see [Local Development](#local-development).

### 2. Generate token signing keys

```bash
npx 0ecdsa-generate-keypair --name auth
```

These keys are your application's JWT concern, not y/hub's: your app signs
tokens with the private key (step 4) and your auth plugin verifies them with the
public key (step 3). Store them wherever your app keeps its secrets — y/hub
itself does not read them.

### 3. Implement the auth plugin

Authorization runs in-process. Build an auth plugin with `createAuthPlugin` and
pass it as `auth` to `createYHub()`; yhub instantiates it as `yhub.auth`. Every
function receives the yhub instance first, and every one is optional — one you
leave out keeps the `AuthPlugin` default: an anonymous caller, a permissions
getter that throws (the routes of its scope answer 500), a batch check that asks
its getter. `authenticate` establishes who is asking — return anything
identifying the user, or `null` for an anonymous caller (throw a branded
`apiError(401, ...)` to reject a credential). One function per scope answers
what that user — `null` when anonymous — may do: `getDocumentPermissions`
receives a list of documents and answers `{ resource, permissions }` for each
— the permission object, or `null` to deny — in the same order, none skipped
(likewise `getOrgPermissions` and `getBranchPermissions`;
`getGlobalPermissions` answers one object). Denial is a value, never a throw —
a throw signals an infrastructure failure. Writing a document needs an
identity (attributions carry the userid); everything else works anonymously
when granted. `filterAuthorizedDocuments` is the batch check for requests
about many documents (`GET /updated` lists only the documents the caller may
read): given the documents and one requirement, it returns the ones that hold
it. By default it asks `getDocumentPermissions` about all of them at once;
define it only for a cheaper check (see
[Batch checks](./API.md#batch-checks-filterauthorizeddocuments)).

```javascript
import { createYHub, createAuthPlugin } from '@y/hub'
import * as jwt from 'lib0/crypto/jwt'
import * as ecdsa from 'lib0/crypto/ecdsa'

const authPublicKey = await ecdsa.importKeyJwk(JSON.parse(process.env.AUTH_PUBLIC_KEY))

// The classic read-write / read-only access levels expressed as permission objects.
const docPermissions = {
  rw: {
    type: 'permissions:document:v1',
    ydoc: 'cru-',         // positional crud mask, '-' denies: r = read/sync, u = write (c/d reserved, do nothing yet)
    awareness: '-ru-',    // r = receive awareness, u = broadcast own (c/d reserved)
    history: { from: 0, version: 'crud' }, // from-ray, unix ms (0 grants the full history), named versions within it
    endpoint: { '*': 'crud' } // rest endpoints + the websocket route ('ws'), '*' = fallback
  },
  r: {
    type: 'permissions:document:v1',
    ydoc: '-r--',
    awareness: '-ru-',
    history: { from: 0, version: '-r--' },
    endpoint: { '*': '-r--' }
  }
}

// The permissions of `authInfo` on each of docRefs - { org, docid, branch } triples - in one query.
const documentPermissions = async (docRefs, authInfo) => {
  // Check your database / business logic here.
  const access = await checkUserAccessMany(authInfo.userid, docRefs) // 'rw' | 'r' | null per docRef, positionally aligned
  return docRefs.map((docRef, i) => ({ resource: docRef, permissions: access[i] === null ? null : docPermissions[access[i]] }))
}

const Auth = createAuthPlugin({
  authenticate: async (yhub, req) => {
    // Verify the JWT your app issued (step 4). Read the request before the first await.
    const token = req.getQuery('yauth')
    const { payload } = await jwt.verifyJwt(authPublicKey, token)
    return { userid: payload.yuserid }
  },
  // { resource, permissions } for every document it is given, in order - the permission type is
  // forced to match the scope. No grants beyond documents here: the other getters are left out.
  // The batch check (filterAuthorizedDocuments) defaults to asking this getter.
  getDocumentPermissions: async (yhub, docRefs, authInfo) => await documentPermissions(docRefs, authInfo)
})

const yhub = await createYHub({ auth: Auth, /* redis, postgres, persistence, server, ... */ })
```

`createAuthPlugin` builds a subclass of `AuthPlugin` whose methods bound every
call by the timeout, check every answer and normalize the permissions — safety
guards you usually want. You can also extend `AuthPlugin` by hand, without them
(see [Extending AuthPlugin](./API.md#extending-authplugin)).

Destructive rights (`delete`, `history.rollback`, `history.prune`) are granted
by name and deliberately absent from a plain read/write mapping. The schemas and
combinators live in `@y/hub/permissions`; see
[GETTING-STARTED.md](./GETTING-STARTED.md) for complete examples.

### 4. Implement token generation

Clients need a JWT token to connect. Create an endpoint that generates tokens:

```javascript
import * as jwt from 'lib0/crypto/jwt'
import * as ecdsa from 'lib0/crypto/ecdsa'
import * as time from 'lib0/time'

const authPrivateKey = await ecdsa.importKeyJwk(JSON.parse(process.env.AUTH_PRIVATE_KEY))

app.get('/auth/token', async (req, res) => {
  // Authenticate the user first (session, OAuth, etc.)
  const userId = req.user.id

  const token = await jwt.encodeJwt(authPrivateKey, {
    iss: 'your-app-name',
    exp: time.getUnixTime() + 60 * 60 * 1000,  // 1 hour expiry
    yuserid: userId
  })

  res.send(token)
})
```

### 5. Connect from the client

```javascript
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'

// Get auth token from your backend
const authToken = await fetch('/auth/token').then(r => r.text())

const ydoc = new Y.Doc()
const provider = new WebsocketProvider(
  'ws://localhost:4400/api/ws/v1',
  'my-document',
  ydoc,
  {
    params: { yauth: authToken },
    // Or use WebSocket subprotocol:
    // protocols: [`yauth-${authToken}`]
  }
)

// Periodically refresh the auth token (it expires after 1 hour by default)
setInterval(async () => {
  provider.params.yauth = await fetch('/auth/token').then(r => r.text())
}, 30 * 60 * 1000)  // Every 30 minutes

// Use the document
const ytext = ydoc.getText('content')
ytext.insert(0, 'Hello, world!')
```

The provider reconnects automatically on any disconnect. Stop it when the server closes with a
permanent code (`4400`–`4499`, e.g. `4401` permission revoked) — see [API.md → Errors](API.md#errors).

### 6. Start the server

```bash
# Start both server and worker
npm start

# Or start them separately
npm run start:server
npm run start:worker
```

## Scaling

y/hub is designed for horizontal scaling:

1. **Multiple Server Instances**: Run multiple server instances behind a load
   balancer. Every write announces itself on the document's Redis pub/sub
   channel, and each instance pulls what was announced. An instance that fell
   behind closes the document's sockets with 1013, and the clients sync again.

2. **Multiple Workers**: Run multiple worker instances. Each one picks the org
   whose oldest task waited longest and claims tasks from that org's queue, and
   it renews the lease of the tasks it is running so that a long compaction is
   not picked up twice. A task whose worker dies is claimed again within twice
   `worker.taskDebounce`, so a task may run more than once — compaction results
   are idempotent.

3. **Redis Cluster**: Set `redis.mode: 'cluster'` (`YHUB_REDIS_MODE=cluster`). An org's keys
   live in one slot, so the orgs spread over the shards. See
   [DEPLOYMENT.md](./DEPLOYMENT.md#redis-cluster).

   **Redis Sentinel**: Set `redis.mode: 'sentinel'` (`YHUB_REDIS_MODE=sentinel`) for one
   primary with replicas that sentinels watch. See
   [DEPLOYMENT.md](./DEPLOYMENT.md#redis-sentinel).

4. **Database Scaling**: PostgreSQL and S3 can be scaled independently based on
   your needs.

### Missing Features

I'm looking for sponsors that want to sponsor the following work:

- Helm chart
- More exhaustive logging and reporting of possible issues
- More exhaustive testing
- Better documentation & more documentation for specific use-cases
- Support for Bun and Deno
- Perform expensive tasks (computing sync messages) in separate threads

If you are interested in sponsoring some of this work, please send a mail to
<kevin.jahns at pm.me>.

## Experimental: native merge via yrs (y-crdt/yn)

> :warning: **Highly experimental.** Off by default. Do not enable in production.

y/hub can optionally use [y-crdt/yn](https://github.com/y-crdt/yn) — a thin
Node.js binding (via [neon](https://neon-rs.dev/)) over [yrs](https://github.com/y-crdt/y-crdt),
the Rust port of Yjs — to perform `mergeUpdates` natively instead of in
JavaScript. This is intended for benchmarking the merge hot path; everything
else (sync protocol, attribution metadata, delta/changeset computation,
awareness, snapshots, undo) continues to run on `@y/y`.

**Scope.** Only the three `Y.mergeUpdates` call sites are affected:

- the inline fast path on the main thread (`src/compute.js`)
- the worker-thread merge task (`src/compute-worker.js`)
- the WebSocket sync fan-out (`src/server.js`)

When the flag is off, behavior is unchanged — `mergeUpdates` resolves to
`Y.mergeUpdates` (see `src/y-utils.js`).

**Caveats.**

- `@y-crdt/yn` exposes a single function (`applyUpdates(gc, updates)`). v2
  update encoding is not supported.
- Protocol compatibility between yrs and `@y/y` 14's attribution-laden updates
  is **not verified**. Updates may round-trip incorrectly. Test against your
  workload before drawing any conclusions.

### Run with native merge enabled

Set `useYNative: true` in the config. Server and worker each read their own config; set it for
both processes if you want native merges everywhere.

```javascript
const yhub = await createYHub({ ...conf, useYNative: true })
```

The bin scripts (`bin/yhub.js`, `bin/server.js`, `bin/worker.js`) set it from
`YHUB_USE_Y_NATIVE=1` (or `--yhub-use-y-native 1` on the CLI):

```bash
YHUB_USE_Y_NATIVE=1 node --env-file .env ./bin/yhub.js
```

# Quick Start (standalone Docker)

The fastest way to try y/hub. A single container runs PostgreSQL, Valkey
(Redis), and y/hub together — no external services required.

```bash
docker run -p 4400:4400 ghcr.io/yjs/yhub/standalone:latest
```

Data is stored inside the container and lost when it stops. To persist data
across restarts, mount a volume:

```bash
docker run -p 4400:4400 -v yhub-data:/data ghcr.io/yjs/yhub/standalone:latest
```

To let a browser app served from a different origin connect, set `YHUB_SERVER_CORS_ORIGIN`:

```bash
docker run -p 4400:4400 -e YHUB_SERVER_CORS_ORIGIN=https://app.example.com ghcr.io/yjs/yhub/standalone:latest
```

While `YHUB_SERVER_CORS_ORIGIN` is unset, cross-origin browser access is closed; same-origin
pages and non-browser clients always work. A comma-separated value becomes an
allowlist (wildcards like `https://*.example.com` included), and `'*'` opens the
api to every origin — fine for local evaluation, and the server logs a warning.
See [API.md → CORS](API.md#cors) for the full option set.

Connect a Yjs client to `ws://localhost:4400/api/ws/v1/my-org/my-doc` and start
collaborating.

> **Note:** The standalone container uses open authentication (any client can
> read/write any document). It is intended for development and evaluation. For
> production, use the full setup below with a proper auth plugin.

# Local Development

```sh
git clone https://github.com/yjs/yhub.git
cd yhub
npm i
npm start
```

`npm start` provisions the dev environment and then runs a server and a worker in
one process. Provisioning is handled by `scripts/dev-env.js`, which

- allocates a block of 16 free host ports for this checkout (range `4416`-`4927`,
  claimed in `~/.cache/yhub/dev-ports/`, derived from a hash of the checkout path),
- writes them into the managed section at the bottom of `.env`, creating that file
  from `.env.template` if it does not exist yet,
- starts Valkey, PostgreSQL and RustFS in a compose project named after the checkout, and
- creates the databases, tables and S3 buckets.

Because every checkout gets its own ports, its own containers and its own volumes,
several git worktrees can run their servers and test suites simultaneously without
sharing any state. Everything you write *above* the managed marker in `.env` -
the S3 keys, `YHUB_REDIS_PREFIX`, `YHUB_LOG_LEVEL` - is preserved when the ports are
regenerated.

```sh
npm run dev:up       # only provision (this is what npm start / npm test call)
npm run dev:down     # stop the containers, keep the data volumes
npm run dev:release  # stop, drop the volumes, release the port block
npm run dev:env -- --force  # re-derive the allocation
```

Note: if you want to use any of the docker commands, feel free to use podman (a
more modern alternative) instead.

The server and the worker can also be run as separate processes, in separate
terminals:

```sh
# run the server
npm run start:server
# run a single worker in a separate terminal
npm run start:worker
```

To run y/hub itself in containers as well, use the `app` compose profile:

```sh
docker compose --profile app up
```

## Plugins

### S3 Persistence (`S3PersistenceV1`)

Stores document blobs in any S3-compatible object store (AWS S3, Cloudflare R2, RustFS, etc.)
through [`@aws-sdk/client-s3`](https://www.npmjs.com/package/@aws-sdk/client-s3). Objects larger
than 5 MB are uploaded using S3 multipart upload, in parts of 5 MB.

**Usage**

Pass an `S3PersistenceV1` instance in the `persistence` array when calling
`createYHub()`:

```javascript
import { createYHub } from '@y/hub'
import { S3PersistenceV1 } from '@y/hub/plugins/s3'

const yhub = await createYHub({
  redis:    { url: 'redis://localhost:6379', prefix: 'yhub' },
  postgres: 'postgres://user:pass@localhost:5432/yhub',
  persistence: [
    new S3PersistenceV1({
      bucket: 'yhub',
      // the S3ClientConfig of @aws-sdk/client-s3, passed to `new S3Client(...)`
      client: {
        endpoint: 'http://localhost:9000',  // leave out for AWS S3, and set `region` instead
        credentials: { accessKeyId: 'yhub-dev-access-key', secretAccessKey: 'yhub-dev-secret-key' }
        // maxAttempts: 3,                         // the SDK's retries of a transient failure (default: 3)
        // requestHandler: { socketTimeout: 60000 } // ms a request's socket may stay silent, 0 disables (yhub's default: 60000)
      },
      // enable: false,          // stop persisting new assets, keep serving existing ones (default: true)
      // branches: ['main'],     // offload only the listed branches (default: every branch)
      // deleteVersions: false,  // versioned buckets: only place delete markers (default: erase versions)
      // deleteDelay: 10000,     // ms to defer an erase, keep >= 10000 (default: 10000)
    })
  ],
  server: { /* ... */ },
})
```

`client` is the
[`S3ClientConfig`](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/s3/) of the AWS
SDK and takes everything it takes. What it leaves out the SDK resolves as usual: the region from
`AWS_REGION`, the endpoint from `AWS_ENDPOINT_URL_S3`, the credentials from its default chain
(environment, profiles, IAM roles). A store that does not support the checksums the SDK sends by
default takes `requestChecksumCalculation: 'WHEN_REQUIRED'` and
`responseChecksumValidation: 'WHEN_REQUIRED'`.

For AWS S3 the region picks the endpoint, so the SDK needs it: `region` or `AWS_REGION`. Another
store only finds the region in the request signature, and nearly every one accepts `us-east-1`, the
region minio's client and most tools sign with when none is configured. So when `endpoint` is the
url of a store other than AWS S3, `region` defaults to `us-east-1` — `AWS_REGION` is not consulted
there, it describes AWS (EKS sets it in every pod). Set `region` for a store that checks it: Garage
expects its `s3_region` (`garage` by default), a MinIO with a configured site region expects that.

`forcePathStyle` chooses how a request names the bucket: in the path
(`https://store.example.com/yhub/key`) or in the host name (`https://yhub.store.example.com/key`).
AWS S3 does the latter by default; most other stores (RustFS, MinIO, Ceph, Garage) answer only the
former unless every bucket gets a dns entry. Like minio's client, the plugin therefore defaults
`forcePathStyle` to `true` when `endpoint` is a url of a store other than AWS S3 (a host outside
`amazonaws.com`), and leaves the SDK's `false` otherwise. A configured `forcePathStyle` wins — set
`false` for a store that wants host names, e.g. Alibaba OSS. An endpoint the SDK reads from
`AWS_ENDPOINT_URL_S3` is not seen by the plugin: set `forcePathStyle` with it.

The optional `branches` option restricts which branches are offloaded to S3: `true` (the
default) offloads every branch, an array offloads only the listed ones. Assets on branches
the plugin skips are stored inline in PostgreSQL instead.

`enable: false` loads the plugin without persisting: new assets store inline in PostgreSQL as if
no plugin were configured, while already-offloaded references keep resolving — and keep being
cleaned up as compaction supersedes them, so the bucket drains gradually. Useful to pause
offloading or migrate off S3 without losing access to existing documents.

On a bucket with versioning enabled, a plain delete only writes a delete marker — every stored
version would persist forever. `deleteVersions` controls this: `true` (the default) deletes the
object version recorded at store time, so compaction and hard deletes erase what they wrote;
`false` leaves the standard delete marker so deleted bytes can be restored or expired with bucket
lifecycle rules by the operator. Versions the plugin has no record of — objects written before
this feature, or duplicates left by a crashed or concurrent compaction — are not searched for and
deleted; expire them with lifecycle rules. Note that yhub drops its PostgreSQL rows on deletion
either way — `deleteVersions: false` preserves raw blobs for manual recovery (e.g. re-import via
`unsafePersistDoc`), not live documents.

Every S3 request — store, retrieve, and delete — is retried by the SDK if it fails with a
transient error (a dropped keepalive connection, a timeout, `500`/`502`/`503`/`504`, throttling
such as `429` or `SlowDown`), which matters most for the deferred delete: nothing observes its
result, so a failure there would orphan the object in the bucket. `client.maxAttempts` (default
`3`) and `client.retryStrategy` configure this. Anything that is not transient is never retried.
The SDK's retries end when the response begins: a download that breaks off after that is fetched
once more by the plugin, which logs a warning naming the object. Every failure the plugin gives up
on is logged with the object's key before the caller sees it.

A store that accepts a request but stops answering would otherwise hold it forever — and with it
the compaction or the initial sync that needs it. The SDK's `requestHandler.socketTimeout` aborts
a request whose socket sends or receives nothing for that many milliseconds, with a
`TimeoutError`: transient, so it is retried like above. The SDK has no such timeout by default,
yhub sets `60000` unless `client.requestHandler` is a handler instance. It bounds inactivity, not
the total duration — an upload or download that keeps making progress is never cut off, and S3
keeps a long CompleteMultipartUpload alive by sending whitespace. `0` disables the timeout.
Connecting is bounded by `requestHandler.connectionTimeout` (by default only by the operating
system).

Separately, `delete` does not erase the object immediately: it waits `deleteDelay` milliseconds
(default `10000`) so that a reader which already resolved the reference can still fetch the bytes.
**Keep this at 10 seconds or more.** A shorter window races those in-flight reads, and a client
that was legitimately handed a reference then fails to retrieve the document. Lower values exist
for tests, which set `0` to run the deferred path immediately. Raising it is safe — it only widens
the window in which a deleted object is still billable.

The default configuration loader maps the environment variables `YHUB_S3_ENDPOINT` (or
`YHUB_S3_HOST` and `YHUB_S3_PORT`), `YHUB_S3_REGION`, `YHUB_S3_FORCE_PATH_STYLE` (`true` or
`false`), `YHUB_S3_ACCESS_KEY` and `YHUB_S3_SECRET_KEY` to `client` (`endpoint`, `region`,
`forcePathStyle`, `credentials`), and `YHUB_S3_BUCKET` to `bucket` - see
[`.env.template`](./.env.template). An unset variable leaves its field to the defaults above.

**Required IAM permissions**

| Permission | When required |
|---|---|
| `s3:CreateBucket` | On first start (bucket auto-creation) |
| `s3:ListBucket` | Always |
| `s3:GetObject` | Always |
| `s3:PutObject` | Always |
| `s3:DeleteObject` | Always |
| `s3:DeleteObjectVersion` | Versioned buckets (with `deleteVersions`, the default) |
| `s3:AbortMultipartUpload` | Objects > 5 MB (to clean up an upload that failed) |

Minimal AWS IAM policy example:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "s3:CreateBucket",
        "s3:ListBucket",
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
        "s3:DeleteObjectVersion",
        "s3:AbortMultipartUpload"
      ],
      "Resource": [
        "arn:aws:s3:::yhub",
        "arn:aws:s3:::yhub/*"
      ]
    }
  ]
}
```

## API Documentation

See [API.md](./API.md) for the REST API documentation including:

- WebSocket endpoints
- Permissions
- History, changeset and activity APIs
- Rollback & prune
- Custom API endpoints
- CORS
- YHub import API

## Benchmarks

See [benchmarks/README.md](./benchmarks/README.md) for the cost model — what each
operation a y/hub connection performs actually costs, and how it scales — and
[benchmarks/RESULTS.md](./benchmarks/RESULTS.md) for measurements. Run them with
`cd benchmarks && npm start`.
