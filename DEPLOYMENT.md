# Y/Hub Deployment Guide

This guide covers setting up y/hub infrastructure for production.

## Required Services

| Service    | Purpose                     |
|------------|-----------------------------|
| Redis      | Real-time message passing   |
| PostgreSQL | Document metadata storage   |
| S3         | Document blob storage       |

Any S3-compatible storage works: AWS S3, Cloudflare R2, or a self-hosted store such as RustFS or
VersityGW. MinIO's community edition is archived and its Docker images were removed in September 2026.

---

## 1. Set Up Redis

Provision Redis 7.0 or later, or Valkey 7.2 or later: a single node, a cluster
(see [Redis Cluster](#redis-cluster)), or a primary with replicas that sentinels watch
(see [Redis Sentinel](#redis-sentinel)). y/hub uses Redis streams, Lua scripts and sharded pub/sub
for real-time updates.

y/hub speaks RESP3 with Redis, and exits at start if Redis refuses it. Every supported Redis and
Valkey speaks it. A proxy between y/hub and Redis must speak it too.

**Environment variable:**

```bash
YHUB_REDIS_URL=redis://:password@localhost:6379
YHUB_REDIS_PREFIX=yhub
```

The prefix must not contain `{`: every key carries a hash tag (`{prefix}:doc:{<org>}:...`).

### Eviction policy

Configure Redis / Valkey with the `volatile-lru` eviction policy:

```
maxmemory-policy volatile-lru
```

y/hub sets an expiry only on cached HTTP API responses, on awareness, which
clients send again every 15 seconds, and on presence: the connections of a
document (`<prefix>:presence:{<org>}:...`, see
[`yhub.getPresence`](API.md#yhubgetpresenceorg-opts)), which the servers write
again every 15 seconds. Update streams, task queues and the org indexes are
written without a TTL, so `volatile-lru` reclaims memory from the cache, from
awareness and from presence while leaving them untouched.

`<prefix>:presence_docs:{<org>}`, the list of an org's documents with
connections, has no TTL either. The workers empty it: about a minute after the
last websocket of an org closed, the org has no such key (see
[Run the Worker](#7-run-the-worker)).

Do **not** use `allkeys-lru`, `allkeys-lfu`, or `allkeys-random` — these evict
update streams, which causes **data loss**.

### Memory sizing

Redis is not just a cache — it is the authoritative store for updates that have
not yet been persisted. Client updates are appended to a stream, and the worker
only trims a stream after it has merged and written the document to S3 and
PostgreSQL. Anything evicted or lost before that point is gone.

Size the instance so that all transient updates fit in memory at peak load,
with headroom. If Redis cannot hold them, `volatile-lru` will start failing
writes once the cache is exhausted (which surfaces as errors) rather than
silently dropping streams — but the safe configuration is enough memory for the
full working set.

Persistence (AOF/RDB) is recommended as well, so that a Redis restart does not
discard updates that the worker has not yet persisted.

### Redis Cluster

Set `redis.mode: 'cluster'` (`YHUB_REDIS_MODE=cluster` for the bin scripts). `YHUB_REDIS_URL` then
names one node of the cluster, and y/hub discovers the others. To start while that node is
unreachable, name several: an array of urls in `redis.url`, separated by commas in `YHUB_REDIS_URL`.
y/hub asks them one after the other until one answers. The user, the password and `rediss:` of the
first url apply to every node. Servers and workers must all be configured the same way.

Every key that belongs to an org carries the hash tag `{<org>}`, so all of an org's documents live
in one slot, and with it on one shard. The orgs spread over the shards. The global indexes - which
orgs changed, and which orgs have compaction tasks - live in the slot of the tag `{orgs}`.

What to know before running on a cluster:

* **One org is at most one shard.** This fits many orgs of similar size. A single org that
  outgrows a shard cannot be split.
* **Every org needs the `{orgs}` shard.** While that shard has no primary, no org is listed and no
  worker picks one, so nothing is compacted, on any shard.
* **Set `cluster-require-full-coverage no`.** With the default (`yes`), a shard without a primary
  makes every other shard refuse commands too. With `no`, the documents of the other shards are
  still written and read meanwhile. A y/hub process that is connected keeps trying to reach the
  shard for as long as it has no primary, and uses it again when it has one.
* **A failover can lose the last writes of a node** (replication is asynchronous). y/hub notices
  what a server was promised and can no longer read: it closes that document's sockets with
  `1013`, the clients reconnect, and a client that holds the lost updates sends them again. A lost
  task listing is repaired by the worker's cleanup, which scans for task queues in the background
  (about 2.8 hours per million keys with 10 idle workers); until then that org's updates stay in
  Redis, readable but not compacted.
* **After trouble with any node, a server pulls every document it has open**, and after a pub/sub
  outage longer than `redis.minMessageLifetime` it closes all of its sockets, whichever shard was
  affected. The clients reconnect and sync again.
* **Move slots with `CLUSTER MIGRATESLOTS`** (Valkey 9). A classic reshard
  (`redis-cli --cluster reshard`) moves a slot key by key, and while it does, writes that touch
  several keys of the slot fail with `TRYAGAIN`. y/hub does not retry those: the websocket that
  wrote is closed with `1011` and its client reconnects.
* **A primary whose host or network fails without closing its connections** stays unreachable for
  a y/hub process until the node answers again or the operating system gives the connections up,
  although the cluster fails over within seconds. This is a limit of the redis client
  (node-redis); restart the affected processes if it lasts.
* **A process that starts while a primary is down does not come up** ([redis/node-redis#3592](https://github.com/redis/node-redis/issues/3592),
  closed upstream on 2026-11-25; node-redis 6.4.0 does not have the fix). It reaches no shard, and
  a server does not open its port. It comes up if that primary returns at its address. After a
  failover to a replica it does not, and it exits only after 1,000 failed connection attempts:
  about 43 minutes if the connections are refused, hours if they time out. Its supervisor then
  starts it again. A startup probe on the server's port does so sooner.

### Redis Sentinel

For one primary with replicas that sentinels watch. Set `redis.mode: 'sentinel'` and
`redis.sentinelName` to the name the sentinels call the master (`YHUB_REDIS_MODE=sentinel` and
`YHUB_REDIS_SENTINEL_NAME` for the bin scripts). `YHUB_REDIS_URL` then names one sentinel. y/hub
asks it for the master and for the other sentinels, sends every command to the master, and follows a
failover by itself. Servers and workers must all be configured the same way.

```js
redis: {
  mode: 'sentinel',
  url: 'redis://:secret@sentinel.example.com:26379',
  sentinelName: 'mymaster',
  prefix: 'yhub'
}
```

What the url means:

* **Host and port: one sentinel** (port 26379 if none is given). It must answer when a process
  starts; from then on y/hub knows every sentinel. To start while that sentinel is down, name
  several: an array of urls in `redis.url`, separated by commas in `YHUB_REDIS_URL`, which y/hub
  asks in the order given. A name that resolves to all of them, such as a Kubernetes Service, works
  too.
* **User, password and database: those of the Redis nodes,** as in the other modes. With several
  urls they are those of the first.
* **`rediss:`** turns on TLS for the sentinels and the nodes alike.

`redis.sentinelOptions` is passed to the Redis client's `createSentinel`:

* **Sentinels that ask for a password of their own** get it from
  `sentinelOptions.sentinelClientOptions` (`YHUB_REDIS_SENTINEL_PASSWORD` for the bin scripts).
* **Sentinels that hand out addresses y/hub cannot reach** (another network, NAT) need
  `sentinelOptions.nodeAddressMap`.

What to know before running with sentinels:

* **y/hub reads from the master only.** Replicas are there for the failover, not for load.
  `sentinelOptions.replicaPoolSize` would make the Redis client send plain reads to the
  replicas. That is not fully supported, and y/hub logs a warning at start when it is set.
  Replication is asynchronous, so a replica can be behind the master. Two known issues follow
  from that, and neither is solved:
  * **Clients are disconnected.** The master announces a write, and the server reads the
    document from a replica that does not have the write yet. The server reads once more, at
    once. If the write is still missing, it closes that document's sockets with `1013`, and
    the clients reconnect and sync again.
  * **A client can miss a write until the document's next one.** When a server starts to
    follow a document, and after trouble on its Redis connection, it reads the document without
    an announcement to compare with. If the replica is behind at that moment, the read returns
    too little and nothing shows it. The server's clients get the missing write together with
    the next write to the document.

  None of our tests and failover runs read from replicas.
* **A failover costs connected clients a pause, and usually nothing else.** Writes wait while
  there is no master and go on once a replica is promoted. In our runs the pause was the
  sentinels' `down-after-milliseconds` plus about 3 seconds (5 and 13 seconds with 2 and 10), no
  websocket was closed, and no update was lost.
* **A failover can lose the last writes of the primary** (replication is asynchronous). y/hub
  notices what a server was promised and can no longer read: it closes that document's sockets
  with `1013`, the clients reconnect, and a client that holds the lost updates sends them again.
  A lost task listing is repaired by the worker's cleanup.
* **After a failover, a server pulls every document it has open.** If the failover took longer
  than `redis.minMessageLifetime`, it closes all of its sockets instead, and the clients sync
  again.
* **A pub/sub connection that breaks by itself is not noticed** (a limit of the redis client,
  node-redis). The few notifications that are published until it is back are lost. A document
  that was written in that moment reaches the clients of that server with its next write.
* **y/hub pings the sentinels it is connected to.** It hears of a new master from one sentinel.
  If that sentinel stops answering together with the primary, for example on a host that froze,
  y/hub drops it after about 4 seconds and asks another one. In our two runs every process was
  on the new master within 13 seconds, and no websocket was closed. The ping (every second) and
  the timeout (3 seconds) are `pingInterval` and `socket.socketTimeout` in
  `sentinelOptions.sentinelClientOptions`. Change them together: without the ping, the timeout
  closes a connection that is only idle.
* **A primary without persistence must not restart by itself.** It would come back empty before
  the sentinels notice, and its replicas would copy the empty state. This is Redis's own advice
  for replication; y/hub cannot detect it.
* **For the migration from 0.11,** `bin/migrate-redis.js` connects to `YHUB_REDIS_URL` as a single
  node. Point it at the master.

### Upgrading from 0.11

The Redis keys changed, and the two layouts do not work together. The upgrade is stop-the-world.
A server or worker of the new release does not start on a Redis that still holds the keys of 0.11:
it says that the migration is due, and exits.
What PostgreSQL and S3 hold needs no migration. What only Redis holds moves to the new keys with
`bin/migrate-redis.js`: the updates that no worker has persisted yet, the quarantines, the
documents with compaction off and the index of `GET /updated/v1`.

**`bin/migrate-redis.js`** reads the Redis connection like the servers do (`YHUB_REDIS_URL` or its
parts, see [`.env.template`](.env.template)) and `YHUB_REDIS_PREFIX`:

```bash
npm run start:migrate-redis                     # in a checkout of this repository, reads .env
node node_modules/@y/hub/bin/migrate-redis.js   # where @y/hub is installed as a dependency
```

It renames the document streams and quarantines, moves the tasks into per-org queues, drops
awareness from the streams, rewrites the stamps of the updated-orgs index (a cursor of
`GET /updated/v1` stays valid) and drops the response cache. It logs what it moved and exits with
0. It exits with 1 if it could not migrate a key, which happens when a key of the new layout
exists for the same document. It logs both keys, and the new release does not start until a later
run migrated every key. A second run finds nothing to do, and a run that broke off can be run
again.

The migration ends by writing the version of the key layout to `{prefix}:layout:{orgs}`. Every
server and worker compares that version when it starts, and starts only on the layout it reads
and writes. On an empty Redis the first process writes the version. A later release that changes
the Redis keys says so in its changelog, ships its migration, and raises the version.

**If the migration fails, every update that is not yet persisted in PostgreSQL and S3 may be
lost.** Take a snapshot of Redis before it (for example with `BGSAVE`): restored, it lets you start
0.11 again.

#### Migrate (suggested)

1. Stop every server and worker of the old release.
2. Run `bin/migrate-redis.js` once.
3. Start the new release. If you lowered `YHUB_REDIS_MIN_MESSAGE_LIFETIME`, set it to at least 20000
   for the servers first: with less, every reconnect to Redis closes a server's websockets.

#### Persist first, then migrate (longer downtime)

The workers of 0.11 can persist every active stream before the migration, so that it no longer
moves updates that exist only in Redis:

1. Stop every server of the old release, and keep its workers running.
2. Wait until `XLEN <prefix>:worker` answers 0. A worker then has persisted and removed every
   stream of a document with compaction on. That takes about two `taskDebounce`, or one
   `taskDebounce` plus `minMessageLifetime` if that is longer.
3. Stop the workers, and run `bin/migrate-redis.js` once. What it moves then is the quarantines,
   the streams of documents with compaction off (no worker persists those) and the index of
   `GET /updated/v1`.
4. Start the new release, as above.

The standalone Docker image runs the migration by itself each time it starts, before y/hub. A
`/data` volume that 0.11 wrote needs nothing else.

The migration runs in place, on the single node the old release used. To move a deployment onto a
cluster, upgrade first, let the workers compact every document (no `{prefix}:doc:*` key is left),
and then start on the empty cluster: what is persisted lives in PostgreSQL and S3.

---

## 2. Set Up PostgreSQL

Create a PostgreSQL database, then create the tables with `npm run start:init`
(`bin/init-db.js`) — it is idempotent, so re-running it is safe. See
[STORAGE-ARCHITECTURE.md](./STORAGE-ARCHITECTURE.md#postgresql-table-layout) for the schema.

Servers and workers never run DDL themselves, so the credentials they run with need no DDL rights
— but it also means **`npm run start:init` has to be re-run when upgrading to a release that adds
a table**, before the new version starts. Releases that add one say so in the changelog; a missing
table surfaces as `relation "..." does not exist` on the first request that needs it.

**Environment variable:**

```bash
YHUB_POSTGRES_URL=postgres://user:password@host:5432/database
```

---

## 3. Set Up S3 Bucket

Create an S3 bucket for storing document blobs. The bucket name is configurable.

**Environment variables:**

```bash
YHUB_S3_REGION=eu-central-1          # AWS S3: the bucket's region; other stores: default us-east-1
YHUB_S3_ACCESS_KEY=your-access-key   # unset: the AWS SDK's credential chain (IAM roles, profiles)
YHUB_S3_SECRET_KEY=your-secret-key
YHUB_S3_BUCKET=yhub
# only for a store other than AWS S3:
# YHUB_S3_ENDPOINT=https://s3.example.com
# YHUB_S3_FORCE_PATH_STYLE=false     # default: path-style urls for any endpoint but AWS S3
```

yhub talks to the store through `@aws-sdk/client-s3`. A variable left unset is left to the SDK:
`AWS_REGION`, `AWS_ENDPOINT_URL_S3`, and its default credential chain apply. See
[the S3 plugin](README.md#s3-persistence-s3persistencev1) for retries and timeouts.

---

## 4. Configure Authentication

Authentication runs in-process — there is no separate auth server. Your
application issues the client a token (a JWT or a session cookie), and the auth
plugin you pass to y/hub verifies it and answers permission questions per
document:

1. The client fetches a token from your application and connects to y/hub with it.
2. `authenticate(yhub, req)` verifies the token and returns the user's `authInfo`.
3. For each document the client opens, y/hub calls
   `getDocumentPermissions(yhub, [docRef], authInfo)` — return `{ resource, permissions }`
   for each docRef, in order: that user's permission object, or `null` to deny.

### Implement the auth plugin

Build the plugin with `createAuthPlugin` from `@y/hub` and pass it as `auth`
to `createYHub()`:

```javascript
import { createAuthPlugin } from '@y/hub'

/**
 * The permission object of one access row - null denies.
 */
const documentPermissions = access => access == null
  ? null
  : {
      type: 'permissions:document:v1',
      ydoc: access.write ? 'cru-' : '-r--', // positional crud mask: create/read/update/delete
      awareness: '-ru-',                    // r = receive awareness, u = broadcast own
      history: { from: 0 },                 // from-ray, unix ms; 0 = full history
      delete: [],                           // deletion kinds granted by name, e.g. ['soft']
      endpoint: { '*': access.write ? 'crud' : '-r--' }  // rest endpoints + the websocket route ('ws'), '*' = fallback
    }

const Auth = createAuthPlugin({
  authenticate: async (yhub, req) => {
    // Verify the JWT (or session cookie) the client sent - read the request before the first
    // await. Return an object with at least { userid } - the permissions receive it as
    // `authInfo`. Return null for an anonymous caller (the permissions then get authInfo = null);
    // throw apiError(401, ...) to reject a bad credential, apiError(503, ...) for a temporary
    // auth-backend outage. Any other throw answers 503.
    const token = readToken(req)
    const { payload } = await jwt.verifyJwt(authPublicKey, token)
    return { userid: payload.yuserid }
  },
  // One function per scope, each optional - one you leave out keeps the AuthPlugin default: it
  // throws, so the routes of its scope answer 500. A getter receives a list of resources and
  // answers { resource, permissions } for each - the permission object, or null to deny - in the
  // same order, none skipped; the permission type is forced to match its scope. Denial is a
  // value, never a throw; a throw means infrastructure failure.
  // No public documents here: an anonymous caller (authInfo = null) is denied.
  getDocumentPermissions: async (yhub, docRefs, authInfo) => {
    if (authInfo === null) return null // null for the whole list: none of them
    const rows = await checkUserAccessMany(authInfo.userid, docRefs) // one query, positionally aligned
    return docRefs.map((docRef, i) => ({ resource: docRef, permissions: documentPermissions(rows[i]) }))
  }
  // The batch check (filterAuthorizedDocuments - e.g. `GET /updated` lists only the documents the
  // caller may read) defaults to asking getDocumentPermissions about the whole page: one query.
}, { timeout: 10000 }) // every call is abandoned after this many ms (503 / websocket 1013)
```

Schemas, sanitizers, and permission combinators are exported from
`@y/hub/permissions`. The batch check costs what `getDocumentPermissions` costs:
one permission lookup per document is correct but slow for many documents — see
[Batch checks](./API.md#batch-checks-filterauthorizeddocuments). Prefer
`createAuthPlugin` over extending `AuthPlugin` by hand: its methods bound every
call by the timeout, check every answer and normalize the permissions — safety
guards a hand-written class skips (see
[Extending AuthPlugin](./API.md#extending-authplugin)).

### Issue tokens from your application

Your application authenticates the user however it already does (session,
OAuth, etc.) and hands the client a signed token to present to y/hub. If you
use JWTs, generate a keypair:

```bash
npx 0ecdsa-generate-keypair --name auth
```

The private key stays with your application's token endpoint; `authenticate()`
needs only the public key.

```javascript
// GET /auth/token — served by your application, not by y/hub
app.get('/auth/token', async (req, res) => {
  // Authenticate the user with your existing auth system
  const userId = req.session.userId

  const token = await jwt.encodeJwt(authPrivateKey, {
    iss: 'your-app-name',
    exp: time.getUnixTime() + 60 * 60 * 1000,  // 1 hour expiry
    yuserid: userId  // unique user identifier, read back by authenticate()
  })

  res.send(token)
})
```

---

## 5. Full Environment Configuration

[`.env.template`](./.env.template) lists every variable yhub reads, named after the part of yhub
it configures: `YHUB_*` for what the server and the worker share, `YHUB_SERVER_*` for the server
(`YHUB_SERVER_WS_*` for its websocket messages), `YHUB_WORKER_*` for the worker. A production setup
typically sets:

```bash
YHUB_REDIS_URL=rediss://:password@redis.example.com:6379
YHUB_REDIS_PREFIX=yhub
YHUB_POSTGRES_URL=postgres://yhub:password@db.example.com:5432/yhub?sslmode=require
YHUB_S3_REGION=eu-central-1
YHUB_S3_ACCESS_KEY=...        # unset: the AWS SDK's credential chain (IAM roles, profiles)
YHUB_S3_SECRET_KEY=...
YHUB_S3_BUCKET=yhub
PORT=4400
YHUB_SERVER_CORS_ORIGIN=https://app.example.com

# Authentication — read by your application (token endpoint + auth plugin),
# not by y/hub itself
AUTH_PUBLIC_KEY=...
AUTH_PRIVATE_KEY=...
```

We recommend one url per connection, with the host, the port and the credentials in it -
percent-encode a password with special characters (`encodeURIComponent`). yhub takes the
credentials out of the url before it logs it or keeps it. The parts fill in what a url leaves out:
`_PORT` its port, `_USERNAME` and `_PASSWORD` its credentials - a way to keep the password in a
secret of its own. Without a url, `_HOST`, `_PORT`, `_USERNAME` and `_PASSWORD` make one. A part
that disagrees with the url stops yhub.

**Kubernetes:** set `enableServiceLinks: false` in the pod spec of yhub's servers and workers.
Kubernetes otherwise sets `<SERVICE>_PORT=tcp://<ip>:<port>` in every pod for every Service of the
namespace, and a Service named `yhub-redis`, `yhub-postgres` or `yhub-s3` sets a variable that yhub
reads (`YHUB_REDIS_PORT`, ...). yhub refuses such a value at startup and says so.

yhub ignores the variables of earlier releases (`REDIS`, `POSTGRES`, `S3_YHUB_BUCKET`, ...): rename
them when upgrading, see the CHANGELOG. An unrenamed `S3_YHUB_BUCKET`, for one, turns S3
persistence off.

---

## 6. Initialize Database and Buckets

After configuring your environment, run:

```bash
npm run start:init
```

This creates the PostgreSQL tables and S3 bucket if they don't exist.

---

## 7. Run the Worker

The worker handles persistence and cleanup:

```bash
npm run start:worker
```

Run at least one worker instance. Multiple workers can run in parallel for
higher throughput.

The workers also keep the record of who is connected to which document
([`yhub.getPresence`](API.md#yhubgetpresenceorg-opts)) right. An org with an open
websocket has one `presence` task in its queue `<prefix>:task:{<org>}`, and every
`YHUB_WORKER_TASK_DEBOUNCE` a worker checks the org with it: it removes the
connections that a server left behind when it died, and forgets the documents
that emptied more than `YHUB_REDIS_MIN_MESSAGE_LIFETIME` ago. So an org costs one
visit per `YHUB_WORKER_TASK_DEBOUNCE` for as long as one websocket to it is open,
also when nothing is written. Once everybody left, the worker removes the record,
the task and the queue: with the defaults of the bin scripts (10 s and 60 s)
about one and a half minutes after the last close, and about two and a half
after a server died. While no worker runs, the record stays. It lists
documents, not users: who is connected expires by itself after 60 seconds.

**Upgrade the workers before the servers.** Only a server of this release
enqueues a `presence` task. A worker of 0.12.0 does not know the type: it leaves
the task in the queue and logs `found unknown task type, leaving it for another
worker` every `YHUB_WORKER_TASK_DEBOUNCE`, once per org with an open websocket,
until a worker of this release takes the task. Where one process runs both
(`bin/yhub.js`), that lasts as long as the rolling upgrade.

**Going back to 0.12.0:** stop the servers of this release first, and its workers
once no key matches `<prefix>:presence_docs:*`. A worker of 0.12.0 never removes
that key, nor the `presence` task, and logs the warning above for as long as the
task exists.

---

## 8. Run the Server

The server handles WebSocket connections:

```bash
npm run start:server
```

Multiple server instances can run behind a load balancer. Ensure the load
balancer supports WebSocket upgrades.

---

## 9. Shut Down Gracefully

`bin/server.js`, `bin/worker.js` and `bin/yhub.js` shut down on `SIGTERM` (what orchestrators
send) and `SIGINT` (Ctrl-C), calling [`yhub.destroy`](API.md#yhubdestroyopts):

* The worker stops claiming tasks and waits for the running ones, keeping their leases alive so
  no other worker reclaims them meanwhile.
* The server stops accepting connections and closes every websocket with `4503` (server shutting
  down). That code is transient: clients reconnect, and land on another instance.
* Then the redis, postgres and compute-pool resources are released and the process exits by
  itself, with code 0.

Both waits are bounded by `YHUB_SHUTDOWN_DRAIN_MS` (default 15 000) and run at the same time. That
is an upper bound for slow compactions: closing the websockets takes milliseconds, and the process
exits as soon as the running tasks are done. A task that is still running when the time is up is
claimed by another worker within twice `YHUB_WORKER_TASK_DEBOUNCE`. Pressing Ctrl-C a second time
kills the process at once.

The S3 plugin deletes superseded objects 10 seconds after a compaction replaced them. Those
pending deletes keep the process alive until they have run, so the process can stay up for that
long after the drain.

Give the process time to finish before it is killed. In the worst case a worker takes
`YHUB_SHUTDOWN_DRAIN_MS` plus a little over 10 seconds: the delete delay, and the retries of a
delete that hit a transient S3 error. That is about 26 seconds with the defaults. A server without a
worker exits within milliseconds, unless a hard deletion just queued S3 deletes.

* Kubernetes: the default `terminationGracePeriodSeconds` of 30 covers the defaults. Raise it by
  as much as you raise `YHUB_SHUTDOWN_DRAIN_MS`.
* Docker: the default stop timeout of 10 seconds is too short for a worker. Set
  `stop_grace_period: 30s` in compose (the bundled `compose.yaml` does), or pass
  `docker stop -t 30`. An image can't set this itself.

A process killed with `SIGKILL` drops its connections without a close frame. Its tasks are
claimed again within twice `YHUB_WORKER_TASK_DEBOUNCE` and nothing is lost, but any pending S3
deletes are orphaned.
