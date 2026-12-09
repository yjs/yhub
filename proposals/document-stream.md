# Document stream, awareness and sharded task queues

- Status: testing
- Created: 2026-11-21
- Last updated: 2026-12-09

All six steps of §10 are implemented and not released yet. §12 says where the code is, what it
decides beyond this plan, and what ran. The plan replaces the room stream, the global worker
queue and the `XREAD` subscription loop.

Already decided in review:
- **§1 as a whole:** the three changes and the `{<org>}` hash tag. `auth:check` stays on the
  document stream.
- **Floor:** Redis 7.0 / Valkey 7.2, for sharded pub/sub.
- **Upgrade:** stop-the-world.
- **Redis Cluster** is the goal, but running on one is not a requirement.
- **Orgs** are many and of similar size.
- **Timers:** as few as possible.
- **Task listing:** a server lists an org with its next flush, and a cleanup lists what a crash
  left out. There is no handshake (§5.2).
- **Task order:** orgs are served oldest task first. An org's score is the time at which its
  oldest waiting task began to wait (§5.4).
- **Scores:** every score is a time on the clock of the `{orgs}` node. A visit reports an idle
  time instead of an id, so no two clocks are compared, and there is no guard (§5.4).
- **Worker loop:** a worker runs its loop until it is stopped. When there is nothing to do, it
  waits and starts the loop again. It handles one org at a time. An atomic pick spreads the
  workers, and a picked org stays due. After the visit the worker writes the org's score with a
  plain `ZADD XX`, without a script (§5.4).
- **Worker wait:** a worker waits only when it probably has nothing to do: no org is due, or none
  of its slots is free, and then only until one is. Each wait lasts 50 % to 150 % of the interval,
  chosen at random, so that workers do not wake together (§5.4).
- **Slot wait and cleanup commit** stay as they are: the slot wait keeps its upper bound of one
  wait, and the commit keeps its compare. A slot wait without a bound could disturb the equal
  distribution of tasks, which is a best-effort goal (§5.4, §5.6).
- **Cleanup:** every 100th iteration of a worker starts with a batch of 1,000 keys on one
  primary, and the worker takes the primaries in turn (§5.6).
- **Unlisting:** only a visit unlists an org, not the completion that empties its queue (§5.5).
- **Subscribers that fell behind:** the server closes the document's sockets with 1013, and the
  clients sync again. There is no repair in place. After a pub/sub silence longer than
  `minMessageLifetime` it closes every subscribed document, without a read from Postgres (§6.1).
- **Hard deletion:** the worker trims a hard-deleted document with `minMessageLifetime`, like
  every other document, so every server reads the tombstone. The worker still discards every
  message of the document and persists nothing (§5.5).
- **Keys:** the kind comes first and the hash tag second, as in `<p>:task:{<org>}` (§2).
- **Awareness states** that are not JSON objects are stored as an empty object (§4.2).
- **Cluster client:** `redis` goes to the newest version, 6.x. yhub relies on its cluster client
  to follow failovers and slot moves. It opens no shard connections of its own and never
  refreshes the slot map itself. What the client lacks is raised upstream (§11.3).
- **`TRYAGAIN`** while a slot moves the classic way is not retried. DEPLOYMENT.md says so (§9).
- **Org names:** an org name is a nonempty string, on a single node too. One lib0/schema parses
  it wherever an org name comes in (§2).
- **Cluster subscriptions:** `DocSubscriptions` treats the server as a whole. A sign of trouble
  on any node marks every subscribed document dirty and starts one silence for the server
  (§6.3). This is a stopgap. Once node-redis has the fixes of §11.3, we evaluate whether it can
  go.

Decided with the implementation plan (2026-11-25):
- **A pull that fails on a single node** is not repeated by itself, as on a cluster (§6.3). The
  command connection's `ready` after a reconnect marks every subscribed document dirty. A pull
  that fails while the connection stays up waits for the document's next notification.
- **Ping interval:** a property of the stream next to `closeTimeout`, not a config option.
- **Migration:** in place, on the single node the old release used. Moving a live deployment's
  Redis data onto a new cluster is not covered: let the workers compact every document, then
  start on the empty cluster.
- **Module names:** `redis/global.js` holds every call on the `{orgs}` slot, and
  `redis/org-tasks.js` every call on one org's task queue.

Decided after the implementation (2026-12-01):
- **Ping interval:** 5 s, whatever the lifetime. A server therefore needs a `minMessageLifetime`
  of at least 20 s (§6.2). The test suite keeps its lifetime of 3 s and pings every 750 ms
  instead (§12).
- **No route check for an empty org name.** uWebSockets routes no path with an empty segment, so
  the check could not be reached. `$org` stays in the schemas (§2).
- **Step 6 is implemented:** every org has a learn stamp of its own, and the cursor of
  `GET /updated/v1` is `ms-seq` (§5.8).
- **The pulls share the command connection.** A server reads and writes through one connection,
  so that one read returns everything that was written in a short interval. That is the design
  (§6). A connection of its own for the pulls was tried and not adopted (§8.8).

Decided after the benchmark suite ran (2026-12-02):
- **A further subscriber starts a pull only when it lowers a known clock.** Before, every join
  of an open document was followed by a pull that returned nothing. The join storms of the suite
  found it (§6, §8.8).

Decided with Sentinel support (2026-12-02):
- **`redis.mode`** is `standalone` (the default), `cluster` or `sentinel`, and the redis config
  is one shape per mode. It replaces `redis.cluster`, which was never released (§6.4, §12).
- **With sentinels the url names one sentinel,** as it names one node on a cluster. Its user,
  password and database are those of the Redis nodes in every mode (§6.4).
- **Sentinel subscriptions are node-redis's,** as on a cluster. What its sentinel client does
  not report is raised upstream, with no workaround in yhub (§6.4, §11.3).
- **RESP3 is required.** yhub asks for it on every connection and exits at start if Redis
  refuses it (§6.2).
- **Subscriptions keep a connection of their own.** One connection for commands and
  subscriptions was tried: Redis closes a subscribed connection when more than 32 MB of replies
  wait for it (§6.2).
- **`RedisInstance`:** one class per mode holds the client, its primaries and the transport of
  its subscriptions. Nothing outside `redis/client.js` asks for the mode (§12).
- **A pull that ends below a promised clock is repeated once** before the document's sockets are
  closed (§6.1).
- **`quarantine` moves the stream with `RENAMENX`,** so that a transaction which the sentinel
  client sends twice keeps the quarantined stream (§9).
- **yhub pings its sentinel connections** once a second and drops one that was silent for 3 s.
  The client then asks another sentinel for the master (§6.4, §8.9).
- **Reading from replicas is not fully supported, and stays so.** `sentinelOptions.replicaPoolSize`
  is passed on to node-redis, and yhub logs a warning when it is set. What breaks is documented
  as two known issues. Supporting replica reads needs a solution for both (§6.4, §8.9, §9).

Decided in the release review (2026-12-02):
- **A promise ends with the pull that reaches it, unless that pull ended on content.** An auth
  check is trimmed without a trace, so a subscriber that joins after the trim closes nothing.
  Content keeps its promise, so a subscriber that joins below lost content still closes the
  document's sockets (§6.1).
- **A notification at or below the known clock promises nothing** (§6.1).
- **A document's first subscriber starts without a silence** (§6.1).
- **The migration moves a stream and enqueues its task in one script,** so a run that broke off
  is finished by the next one. The standalone image runs the migration each time it starts.
- **On a cluster, a connected process does not exit when a node stays unreachable.** It keeps
  trying, and its other shards work meanwhile. A process that is not connected yet still exits
  after 1,000 attempts, like the process of a single node (§9, §11.3).

Decided after the release review (2026-12-02):
- **`redis.url` may be a list** on a cluster and with sentinels: the nodes, or the sentinels,
  that the client asks first, one after the other, so that a process starts while some of them
  are unreachable. The user, the password, the database and TLS are those of the first url. A
  single node takes one url (§6.4, §12).
- **A Redis that refuses the credentials ends the process,** like one that refuses RESP3. yhub
  says which of the two it is (§6.2).
- **Node 26** is the one supported Node version: locally, in CI and in the images (§12).

Decided with the review of the release (2026-12-09):
- **The key layout has a version,** stored in `<p>:layout:{orgs}`, and every process compares it
  when it starts. It does not start on the keys of another layout, nor on those of 0.11, which
  stored no version. The migration deletes the queue of 0.11 last and then writes the version
  (§2, §10).
- **A worker leaves a stream alone that holds a message of a type it does not know,** and its
  task with it, as it leaves a task of an unknown type. A later release can then add a message
  type and run next to this one (§3, §5.5).

No question is open (§11.1). Four issues in node-redis limit the plan on a cluster and with
sentinels (§11.3).

## 1. Overview

There are three changes, and each makes sense without the others:

1. **The document stream carries only persistent content.** Awareness moves to a hash and a zset
   per document, which hold the current state instead of its history (§4.2–4.4).
2. **Servers stop polling.** Every write publishes a notification on the document's sharded
   channel, and the new module `DocSubscriptions` pulls what a notification announces (§6).
3. **Compaction tasks move from one global queue to one queue per org.** Workers find tasks through
   `next_task_id`, which lists the orgs that have tasks. A server lists an org with its next flush,
   a worker unlists it when its queue is empty, and a cleanup lists what a crash left out (§5).

Every key that belongs to an org carries the hash tag `{<org>}`, so every script that touches a
document runs on one slot. Only the org indexes, tagged `{orgs}`, live outside an org's slot.

## 2. Keys

`<p>` is the prefix. `<org>`, `<docid>` and `<branch>` are uri-encoded as today, so they cannot
contain braces. Keys follow the pattern `<p>:<kind>:{<tag>}…` that `doc_updated:{<org>}` and
`org_updated:{orgs}` already use. The prefix must not contain `{`.

**An org name is a nonempty string.** `{}` is no hash tag, so the keys of an org named `''` would
fall into different slots (§8.7). `types.js` gets a lib0/schema for an org name, `$org`, that
checks exactly this. Every schema that carries an org name parses it with `$org`: `$docRef`, the
asset ids, the task schema and the global `orgs` facet. This holds on a single node too, where
the name works today.

The websocket and REST routes need no check. uWebSockets matches no route for a path with an
empty segment, so `/api/ydoc/v1//doc` and the websocket route answer 404 before a handler runs
(checked on the implementation). An earlier version of this section asked the routes for a 400.
The first implementation had that check in both routes, two lines that no test could reach, and
they are removed.

**Per org, tag `{<org>}`:**

| Key | Type | Holds | Removed |
|---|---|---|---|
| `<p>:doc:{<org>}:<docid>:<branch>` | stream | The document stream (§3) | When the worker trims it empty, as today |
| `<p>:aw:{<org>}:<docid>:<branch>` | hash | clientid → `<clock>:<state json>` | TTL `outdatedTimeout` |
| `<p>:aw_updated:{<org>}:<docid>:<branch>` | zset | clientid → stamp of its last accepted change | TTL `outdatedTimeout` |
| `<p>:notify:{<org>}:<docid>:<branch>` | sharded channel | Notifications (§4.6) | — |
| `<p>:doc_updated:{<org>}` | zset | Unchanged | Unchanged |
| `<p>:task:{<org>}` | stream + group | The org's compact tasks | By the worker visit that finds it empty (§5.5) |
| `<p>:compaction_disabled:{<org>}` | set | The org's documents with compaction off | When empty |
| `<p>:quarantine:{<org>}:<docid>:<branch>:<qid>` | stream | Unchanged | Unchanged |
| `<p>:cache:{<org>}:<docid>:<branch>:…` | string | Unchanged | TTL |

**Global, tag `{orgs}`:**

| Key | Type | Holds | Removed |
|---|---|---|---|
| `<p>:org_updated:{orgs}` | zset | Unchanged ("last updated") | Never |
| `<p>:org_last_change:{orgs}` | hash | Unchanged | Never |
| `<p>:next_task_id:{orgs}` | zset | org → the time at which its oldest waiting task began to wait (§5.4) | When a visit finds the org's queue empty (§5.5) |
| `<p>:cleanup:{orgs}` | hash | The cleanup's scan cursor, one per primary (§5.6) | Never |
| `<p>:layout:{orgs}` | string | The version of this layout: `2` (below) | Never |

`room` disappears from the key names. [naming.md](./naming.md) §1 deferred that rename to a release
with a migration, and this is that release. `quarantine_room` becomes `quarantine`.

**The doc member.** Inside its org a document is named `<docid>:<branch>`, uri-encoded. This is
the member of `doc_updated` (as before), the member of `compaction_disabled`, and the payload of a
compact task. A task's org is the org of its queue.

**The layout version.** The layout has one version for all keys. This layout is version 2, and
the layout of 0.11, which stored none, was the first.
- **Who writes it:** the first process on an empty Redis (`SET NX`), and a migration at its end.
- **Who reads it:** every process when it starts, with the same call. A process starts only on
  its own version. On another layout it would not find what was written there, and nothing
  would show it.
- **The keys of 0.11** are recognized by their task queue `<p>:worker`. 0.11 creates it with its
  first task at the latest and never deletes it. A process that finds it does not start, and
  names the migration.
- **When it changes:** a release that renames a key or changes what a key holds raises the
  version and ships the migration. A release that only adds keys keeps it, because an older
  release does not miss what it never read.
- There is no check while a process runs, and so no timer.

## 3. The document stream

The stream holds four entry types:
- **Content** (`isContentMessage`): `ydoc:update:v1`, `prune:v1` and `ydoc:tombstone:v1`.
- **`auth:check:v1`**, which is not content but must be replayable: `initialSync` reads the auth
  checks, and a lost check would leave a revoked user connected.

**A type that a release does not know** is one that a newer release wrote. A server skips such a
message. A worker does not compact a stream that holds one (§5.5).

`awareness:v1` leaves the stream. As a result:
- **No awareness-only tasks.** A document with only presence never creates a stream, so it never
  creates a compact task.
- **Cheaper reads.** `getDoc` no longer reads or decodes presence.
- **Cheaper retention.** `minMessageLifetime` can be raised, because the stream no longer carries
  the presence churn.

## 4. Writing and reading a document

### 4.1 Content write (`addMessage`)

This covers websocket updates, PATCH, agents, prunes, tombstones and auth checks. It is one script
on the org's slot:
- **Keys:** the document stream, `doc_updated`, `task` and `compaction_disabled`.
- **Arguments:** the `doc_updated` member, the content flag, the message and the channel.

Steps:

1. **Task.** If the stream does not exist and the document's compaction is enabled, the write
   needs a task. The script creates the queue's group if it is missing (`XGROUP CREATE … MKSTREAM`,
   which creates the queue), `XADD`s a compact task and hands it to the pseudo-consumer `pending`,
   as today.
2. **Message.** `XADD` the message. For content, `ZADD GT` into `doc_updated`, as today.
3. **Notification.** `SPUBLISH` `{type:'stream:v1', clock:<id>}` on the channel and return the id.

Every write is one call, as today. The server then marks the org, and its next flush lists it
(§5.3).

### 4.2 Awareness write

The server first decodes the frame. For each non-null state it parses the JSON, sets `userid` to
the connection's userid (`null` when anonymous) and serializes it again. A state that is not a JSON
object, such as `setLocalState('online')` or an array, has nowhere to hold `userid`. The server
replaces it with an empty object. The client then still shows as present, with its `userid`, and
its own value is lost. Skipping the entry instead would leave the client's previous state in place
until it expires.

Then one script runs over the hash, the zset and the channel:

1. **Cleanup.** Remove the members stamped before `TIME − outdatedTimeout` from both keys.
2. **Accept rule (y-protocols).** An entry is accepted if its clock is higher than the stored one,
   or equal with null over non-null.
3. **On accept.** `HSET` `<clock>:<state>` and `ZADD` the stamp
   `max(TIME_ms × 1000, highest stamp + 1)`.
4. **Publish.** If anything was accepted, set the TTL of both keys to `outdatedTimeout`
   (`PEXPIRE`) and `SPUBLISH` `{type:'awareness:v1', clock:<stamp>}`. A rejected echo writes and
   publishes nothing.

**Stamp precision:**
- A zset score is a double, which is exact for integers up to 2^53. `ms × 1000` reaches that in
  the year 2255.
- More than 1,000 stamps in one millisecond on one key carry into the ms part. The stamps are
  still increasing.
- Lua's `tostring` rounds to 14 digits, so stamps leave the script through
  `string.format('%.0f', …)`.

**Why the accept rule matters:** `@y/websocket` re-sends every remote awareness update it applies,
so a room of n clients produces n − 1 echoes per tick.
- Today each echo is added to the stream and fanned out.
- Here an echo costs one rejected script call, about 4 µs measured.

### 4.3 Awareness removal and identity

When a websocket closes or an agent ends, the server runs the same script with a null state. The
clock is the stored clock + 1, read inside Redis, so `awarenessLastClock` goes away.

**Identity:**
- **`userid` is set on every write path:** the websocket, PATCH (the request's userid) and agents
  (`author`).
- **`username` follows later.** It is what a client renders next to a cursor. The same function
  will set it once the auth plugin provides it (a planned auth extension, not part of this plan).
- **Both are reserved top-level properties.** A client's own values for them are overwritten.
- **No impersonation.** A client can still overwrite another clientid's entry with a higher clock,
  but the entry then carries the writer's userid, so nobody can appear as another user.

### 4.4 Awareness read

One read script returns:
- the members stamped after a cursor (a delta), or the members within `outdatedTimeout` with nulls
  dropped (the full state),
- their values (`HMGET`),
- the head stamp (the highest score).

A subscriber may miss a removal for longer than `outdatedTimeout`. That does no harm: the client's
own `Awareness` drops remote states that were not renewed within `outdatedTimeout`.

### 4.5 Join (`initialSync`)

`getDoc` reads Postgres, the document stream and the awareness full state. It returns the stream
clock and the awareness head, and the new subscriber follows from both (§6).

### 4.6 Notifications

The payload is a JSON string built in Lua (`cjson.encode`) and validated with a lib0/schema union
in `types.js`:

- `{ type: 'stream:v1', clock: '<ms>-<seq>' }`
- `{ type: 'awareness:v1', clock: '<stamp>' }`

Pub/sub delivers at most once. §6 covers lost notifications.

## 5. Task queues

### 5.1 Shape

- **Per org:** `task:{<org>}` holds the org's compact tasks: one per live stream with compaction
  enabled. This is today's invariant of the global queue, now per org.
- **Global:**
  - `next_task_id` lists the orgs that have tasks. Each org is scored by the time at which its
    oldest waiting task began to wait (§5.4), and workers visit the oldest first. It may list an
    org that has no tasks, and after a crash it can miss one that has (§5.6).
  - `cleanup` holds the state of the cleanup (§5.6).

`next_task_id` keeps its name, although its score is a time and no longer an id. For a task that
nobody has claimed, it is the time at which the task was enqueued. On a single node that is the
ms of the task's id.

Three words are used below:
- An org is **listed** when it is a member of `next_task_id`.
- A **visit** is one claim script on an org's queue.
- A task **waits** while no worker works on it: nobody has claimed it yet, or its worker stopped
  renewing it.

**Invariant: without a crash, a task's org is listed, or a step that lists it is on its way.** That
step is the writer's flush (§5.3) or a worker's second look (§5.5). A crash can break the invariant
in two windows, and the cleanup restores it (§5.6).

### 5.2 Why a cleanup instead of a handshake

The task and the index sit in different slots, so no single call writes both. There are two ways
to live with that:

| | Prevent (the previous iteration) | Repair (this plan) |
|---|---|---|
| Listing | Before the org's first task, in a handshake of two extra round trips | After the task, with the server's next flush |
| Unlisting | Fenced by a per-org epoch that is kept forever | `ZREM`, then a second look at the queue |
| A crash between the two calls | Leaves at most an org listed without tasks | Can leave a task unlisted until the cleanup lists its org |
| A failover that loses a listing | The next write to the org, else a manual `bin` rebuild | The next write to the org, else the cleanup |
| Extra state | An epoch per org ever seen, and one per listed org | The cleanup's cursors |

A failover needs a repair either way. Once that repair runs by itself, the handshake buys only one
thing: no task waits for the cleanup after a server crash. That is not worth two round trips on
the first write to every idle org.

How the worker unlists still matters. I checked every interleaving of writers and workers on one
org (§8.3):

| Unlisting rule | Task lost without a crash | After a crash and one cleanup pass |
|---|---|---|
| `ZREM` when the queue is empty | Yes | Task lost |
| `ZREM` only if the score is unchanged | Yes | Task lost |
| `ZREM`, then look at the queue again (this plan) | No | No loss |

- **The loss without a crash (first two rows):**
  1. A worker finds the queue empty.
  2. A writer creates a task. Its flush runs `ZADD NX`, which does nothing: the org is still
     listed.
  3. The worker's `ZREM` removes the org. No worker visits it again.
- **The score check does not help.** `ZADD NX` never changes the score of a listed org, so the
  worker cannot see the writer. A writer must not move the score either: that would keep a busy
  org from becoming due.
- **The second look needs no extra state** (§5.5).

### 5.3 Listing

- **Mark.** Every `addMessage` marks its org in the process, and so does `enableCompaction`. Today
  only content messages mark it.
- **Flush.** `updateOrgsScript` takes `next_task_id` as a third key and runs
  `ZADD NX next_task_id min(t, TIME) org` for every org in a batch. The process's flush calls it
  at most `orgUpdatedFlushInterval` (1 s) after a mark, as today.
  - `t` is the ms of the org's last change in the batch, as today. It is at most one flush
    interval after the id of the org's first task.
  - `TIME` is the clock of the `{orgs}` node, which the script reads already. `t` is a time on the
    org's node. If that node's clock is ahead, `t` lies in the future of the `{orgs}` node, and
    the org would be due late by the difference. With the minimum, no score lies in the future.
  - An org marked only by non-content messages, such as `auth:check`, is listed with score 0,
    which means "visit now". Its last-change clock is not raised.
- **`NX`.** The flush only inserts. It never moves the score of a listed org.

Properties:
- **Every write stays one call.**
- **The listing can trail the task by a flush interval.** That costs nothing, because the task
  cannot be claimed before `taskDebounce`.
- **An org without tasks can get listed.** Three callers reach the script for an org without
  tasks: a write to a document with compaction disabled, `unsafePersistDoc`, and a worker whose
  task another worker completed meanwhile. Such a listing costs one visit, which unlists the org.
- **A process that dies before its flush** leaves the tasks it just created unlisted, if their org
  was not listed already. The cleanup lists the org (§5.6). A mark that `destroy` drops has the
  same effect.

`next_task_id` sits next to `last_updated`:

|  | `last_updated` (`org_updated`) | `next_task_id` |
|---|---|---|
| Member | `org:t` | org |
| Score | Learn stamp | The time at which the org's oldest waiting task began to wait |
| Inserted by | `updateOrgsScript`: the flush, the worker before a trim, `unsafePersistDoc` | The same script (`NX`), the second look and the cleanup |
| Score written by | The same script | The pick and the worker's write (§5.4) |
| Removed | Never | When a visit finds the org's queue empty |
| Read by | `GET /updated/v1` | Workers |

Both live in the same slot and hold one member per org.

### 5.4 Worker loop (replaces `claimTasks`)

A worker runs its loop until it is stopped, as today (`_claimTasks` loops while `ctx.shouldRun`).
Nothing in the loop ends it. When there is nothing to do, the worker waits and then starts the
next iteration, for as long as that lasts. A deployment that starts up without any changes keeps
every worker in that state: it looks for a due org about once per second until there is one.

A worker handles one org at a time. One **iteration** of its loop:

1. **Cleanup.** Every 100th iteration starts with a cleanup batch (§5.6), beginning with the
   first.
2. **No free slot:** wait until one is free, but one wait at most. If none came free, start the
   next iteration.
3. **Pick.** One script on `{orgs}` hands the worker a due org and the node's time. If no org is
   due: wait, then start the next iteration.
4. **Visit.** One claim script on the org's slot. It claims tasks and returns the idle time of the
   oldest waiting task.
5. **Write.** `ZADD XX next_task_id <score> org`, where the score is the pick's time minus that
   idle time. If the visit found no tasks, the worker unlists the org instead (§5.5).
6. **Work.** The claimed tasks start, and the next iteration follows at once.

**A worker waits only when it probably has nothing to do:**
- **No org is due.** Nothing can be claimed right now.
- **No slot is free.** The worker cannot take a task, and it goes on as soon as one of its tasks
  finishes. Today it sleeps a whole wait in that case, also when a slot comes free right away
  (§8.5). The wait keeps its upper bound of one wait.

After a visit that claimed nothing, the next iteration follows at once too, and the worker turns
to the next due org.

**The wait** is random. Its interval is today's, `min(1000, taskDebounce / 3)`, which is 1 s by
default, and each wait lasts between 50 % and 150 % of it, chosen uniformly ("Random wait"
below).

**The score** of an org is a time on the clock of the `{orgs}` node: the moment at which the
org's oldest waiting task began to wait. An org is **due** when its score is at most
`TIME − taskDebounce`. By then the task has idled for `taskDebounce`, which is when a visit can
claim it.

**Pick.** The script reads the member of `next_task_id` with the lowest score:
- If there is none, or its score is later than `TIME − taskDebounce`, no org is due, and the
  script returns nothing.
- Otherwise it raises the score to `TIME − taskDebounce` and returns the org and `TIME`.

The org stays due, but it now sorts behind every other due org. So the next worker is handed the
next org, and when only one org is due, the next worker is handed the same one.

**Visit.** The claim script on the org's queue:
- **No tasks:** delete the queue if it exists and return "empty".
- **Otherwise scan** the org's pending list once, in id order, with `XPENDING` in its extended
  form, in pages of 100. Every task is in that list, with its owner and its idle time: the time
  since it was enqueued, claimed or last renewed.
  - **Claimable:** a task idle for at least `taskDebounce`. The scan collects it while free slots
    remain.
  - **Waiting:** a claimable task that found no free slot, or a task that `pending` still owns
    and that is not claimable yet. The scan remembers the first one.
  - **In progress:** every other task. The scan skips it.
  - The scan ends at the end of the list, or earlier once the slots are full and a waiting task is
    known.
- **Claim** the collected tasks with `XCLAIM`.
- **Return** the tasks and the idle time of the first waiting task, or 0 when every remaining task
  is in progress.

**Write.** The worker subtracts the idle time from the pick's time and writes the result with
`ZADD XX`, which writes only if the org is still listed. There is no script and no compare. When
two workers race, the last write wins.

What the score does:
- **It follows the org's oldest waiting task.** The pick's time minus the task's idle time is the
  moment the task began to wait. The org is due `taskDebounce` later, which is when the task can
  be claimed.
- **It lives on one clock.** An idle time is a duration, so it means the same on every node. The
  pick's time and every comparison come from the `{orgs}` node. An id is a time on the org's
  node, and the loop never compares one with the `{orgs}` clock. Clock skew between nodes
  therefore costs no visits (§8.5).
- **The pick spreads the workers.** Between a pick and its write, the org sorts last among the due
  orgs.
- **The write restores the order.** When claimable tasks remain, the written score is lower than
  the pick's, and the org goes back to the place of its oldest waiting task. Orgs are therefore
  served oldest task first, as the global queue serves them today.
- **It is the pick's time when no task waits.** The org is then due again `taskDebounce` later.
  That visit claims the task of a worker that died, moves the score to a successor task, or finds
  no tasks and unlists the org. A visit that claims nothing writes the score too. Otherwise an org
  whose tasks are all in progress would stay due.
- **Tasks of a failed worker keep the org due.** When a visit leaves such tasks behind, because
  the worker's slots were full, their idle time is at least `taskDebounce`, so the written score
  is due at once.

**A worker's score can be early, but never late.** The time is read at the pick and the idle time
at the visit, 1 to 2 ms later. So an org can be due that much before its task can be claimed. A
visit in that gap claims nothing and writes the score again. A worker that stalls between its
pick and its visit widens the gap, and the price is one such visit (§8.4).

**Why every outcome of a race is safe.** Every value that is written is safe by itself:
- The pick writes `TIME − taskDebounce`, so the org is due.
- A worker's score is never later than its pick's time. So an org with tasks is due again at most
  `taskDebounce` after any visit, and that visit finds the tasks of a worker that died.
- A worker's score is due as soon as a waiting task of its visit can be claimed. A claimable task
  that the visit left behind makes it due at once. Otherwise it is due when the oldest task that
  nobody has claimed has idled for `taskDebounce`.
- A task that is enqueued after the visit can be claimed only later than that.

So whichever write wins, an org is due when a task that nobody has claimed can be claimed. A late
write can only put an older score over a newer one. The org is then due once too early: that
visit claims nothing and writes the exact score. Only the flush can list an org late, by up to
one flush interval (§5.7). The simulation audits this under adversarial delays (§8.5).

**Random wait.** A picked org stays due. When no other org is due, a worker that picks before the
write, within 2 ms or so, is handed the same org. With a fixed wait this happens all the time:
workers that visited an org together wait the same second and wake together again. A wait of 50 %
to 150 % of the interval spreads them, and it still lasts the interval on average (§8.5). It
applies to both waits of this loop: no free slot and no due org. The lease renewal keeps its
fixed interval, and the error backoff its 3 s.

The scan replaces `XAUTOCLAIM`, whose single call examines only 10 × `COUNT` entries (§8.4).

Unchanged:
- **Renewal:** `XCLAIM JUSTID` with min idle 0, now one call per org queue. A task is now
  identified by its org and its id, because an id is unique only within its queue.
- **Abandoning a task** after `taskTimeout`.
- **`_runTask`**, including `writeOrgsUpdated` before the trim.

### 5.5 Completion and unlisting

**Completion** stays as it is today, except for hard-deleted documents (below). `trimMessages`
acks and deletes the task. If `acked == 1`, it trims the stream and then either deletes the empty
stream or enqueues the successor task. Two other paths remove tasks:
- **`disableCompaction`.** It now scans only the org's queue, not every task.
- **Discarding an undecodable task,** a plain `XACK` + `XDEL`.

None of the three deletes a queue or changes `next_task_id`. A queue that they leave empty is
deleted by the org's next visit.

**A stream with a message of an unknown type** is not compacted. Merging the document without
that message and then trimming the stream would delete it. `runTask` returns after it read the
stream: nothing is persisted, nothing is trimmed, and the task stays pending. A visit hands it to
a worker again after `taskDebounce`, as it does with a task of an unknown type (§5.4). A worker of
the release that wrote the message completes it.

**Unlisting.** Only a visit that finds no tasks unlists an org:
1. The visit deletes the queue (§5.4).
2. The worker runs `ZREM next_task_id org` in place of the write.
3. **Second look:** `EXISTS task:{<org>}` on the org's slot.
4. If a queue is back, `ZADD NX next_task_id 0 org`. Score 0 means "visit now", and that visit sets
   the real score.

**Why this loses no task without a crash.** Take the last `ZREM` of an org, and a task that exists
afterwards. A successor task counts as the task it follows, because the queue is never empty in
between.
- **Created before the visit:** the visit would have found it, so there would be no `ZREM`.
- **Created between the visit and the second look:** the look finds the queue and lists the org.
- **Created after the second look:** its writer's flush runs after the `ZREM` and lists the org.

**Why only on a visit.** The completion that empties a queue could unlist the org at once.
Leaving it to the next visit keeps one place that deletes queues and unlists orgs, and the three
paths above stay as they are. It costs one more visit per drained org (§8.4). It also keeps a
drained org listed for `taskDebounce`, so a document that is edited again meanwhile needs no new
listing.

**Crashes.**
- A worker that dies before its `ZREM` leaves an org listed without tasks. The next visit unlists
  it.
- A worker that dies between its `ZREM` and the listing of step 4 can leave a task unlisted
  (§5.6).

**Hard-deleted documents** are trimmed like every other document, with `minMessageLifetime`.
Today `_runTask` trims them with a lifetime of 0. The tombstone entry can then be gone a second
after the deletion, and a server that pulls later never sees it (§6.1).
- **Every message is still discarded.** A trim that leaves entries enqueues the successor task,
  as for any document. The stream is gone at most `minMessageLifetime` + `taskDebounce` after its
  last message, plus a second (the trim counts in whole seconds) and the time a task waits for a
  worker. With the default settings that is one more task at most.
- **Nothing is persisted.** `_runTask` only trims a hard-deleted document, and `store` refuses
  it, as today.
- **The content from before the deletion** is cleared at once, as today (`clearMessages`).
- §8.6 has a run of both variants.

### 5.6 Cleanup

The cleanup lists every org that has a queue but is not listed. Every 100th iteration of a
worker's loop starts with a batch (§5.4):

1. **Primary.** The worker takes the next primary. It goes through the primaries in turn, one per
   batch, and starts at a random one.
2. **Read** that primary's cursor. `cleanup:{orgs}` holds one `SCAN` cursor per primary.
3. **Scan.** Run `SCAN <cursor> MATCH <p>:task:{*} COUNT 1000` on that primary. The cursor walks
   keys, so a batch is 1,000 keys, among which it finds the queues.
4. **Commit.** One script on `{orgs}` runs `ZADD NX next_task_id 0 org` for every queue found, and
   stores the new cursor if the old one is still in place.

**Why one cursor per primary.** `SCAN` walks the keys of one node, and a cursor means something
only on the node that returned it. So the hash has one field per primary, named by its node id.
A single node has one cursor. A primary that is new, for example after a failover, starts at 0.

**Why one primary per batch.** A batch then costs the same on a cluster of any size: one read, one
`SCAN` and one commit. And the time of a pass depends on the number of keys, not on the number of
primaries that hold them.

Properties:
- **It only adds.** It reads an org's slot and writes `{orgs}` in separate calls, so a removal
  would bring the race of §5.2 back. A stale listing costs one visit, which unlists the org.
- **It scans the queues, not the org indexes.** An org enters `org_updated` and `org_last_change`
  through the same flush that lists it. A new org whose first flush died is in neither.
- **A batch that dies is repeated.** The cursor is stored together with the listing. A worker
  that dies in between leaves it unchanged, and the next batch on that primary scans the same
  range.
- **Two workers can scan the same range.** The second commit finds the cursor moved and leaves
  it. Its listing changes nothing.
- **A leftover empty queue is listed too.** The visit that follows deletes it and unlists the org.
- **Its pace follows the workers.** A worker that is idle or full starts an iteration about every
  second, so it takes a batch about every 100 s. That is 10 keys per second and worker. A pass
  over every primary then takes (keys / (10 × workers)) seconds: 2.8 hours per million keys with
  10 workers, and 17 minutes with 100. This assumes that the primaries hold about the same number
  of keys. A primary that holds more takes longer, in proportion. A busy worker takes a batch
  every 100 org steps (§8.4).
- **It reaches every queue within two passes.** `SCAN` returns every key that exists from the
  start to the end of a pass. A queue that is created during a pass, or that moves to another
  primary during it, can be missed once.

What it repairs:
1. **A server that died before its flush** (§5.3), within `orgUpdatedFlushInterval` after it
   created a task for an unlisted org.
2. **A worker that died between its `ZREM` and the listing after the second look** (§5.5), while a
   writer's new task and its flush both fell between that worker's visit and its `ZREM`.
3. **A failover that lost writes** (§9).
4. **An inconsistent change made by hand.**

The model check finds no other crash that loses a listing (§8.3).

The org indexes need no check of their own. Once the org is listed, the worker writes the org's
last change before it trims (`_runTask`, as today), and that repairs a lost flush of `org_updated`
and `org_last_change` too. Later the same pass can check more, for example `doc_updated:{<org>}`
against `org_last_change`, or a live stream that has no task.

### 5.7 Guarantees

**Without a crash, every task is handled.** The invariant of §5.1 holds under every interleaving
the model check covers (§8.3).

**After a crash or a failover,** a task's org is listed again by the next write to the org, or
within two cleanup passes. Until then the document's updates stay in its stream: readable, but not
compacted. The model check confirms that one pass that starts after the last crash leaves no task
unlisted.

**No task waits forever.** A listed org is due by the time its oldest unclaimed task can be
claimed, and at most `taskDebounce` after its last visit:
- the flush lists the org at most one flush interval after its first task, with a score that is
  not in the future,
- the pick leaves the org due,
- a worker's score is due as soon as a waiting task of its visit can be claimed, and it is never
  later than the pick's time (§5.4),
- a task enqueued after a visit can be claimed only later than that.

So a worker with a free slot claims the task:
- **A never-claimed task** is claimed within `taskDebounce` plus a wait after it was enqueued. A
  wait is 1.5 s at most by default. The first task of an unlisted org can take one flush interval
  longer.
- **A task of a dead worker** is claimed within 2 × `taskDebounce` after its last renewal. Today it
  is `taskDebounce` plus a wait.

**Under overload,** orgs are served oldest task first.

**Clock skew** between nodes does not enter these bounds. Idle times are measured on the org's
node and scores on the `{orgs}` node, and the loop never compares the two. A time crosses nodes
in one place only, the flush, which caps it with `min(t, TIME)` (§5.3):
- An org whose node is ahead is listed with the time of the flush, which is up to one flush
  interval after its task.
- An org whose node is behind is listed early by the skew. That costs one visit that claims
  nothing, and the visit writes the exact score (§8.5).

The model check covers loss, not timing. The timing is simulated (§8.5).

### 5.8 Learn stamps in `org_updated`

`updateOrgsScript` also writes the index behind `GET /updated/v1`, and step 6 changes its stamps.
Before, a call stamped all of its orgs with one millisecond. A page could not end inside a flush,
so `limit` was soft.

- **Stamp.** `max(TIME_ms × 1000, latest stamp + 1)`, as for awareness (§4.2), and one more for
  each further org of the call. Every org has a stamp of its own, and every stamp is higher than
  all earlier ones.
- **Never below `t`.** A stamp is at least `t × 1000`, as before. A stream clock can run ahead of
  the `{orgs}` node, and the org-level listing shows a change only once the clock has passed it.
  The orgs that follow in the same call are stamped after it.
- **Cursor.** `since` and `next` are `ms-seq`, with `seq` below 1,000. A plain ms is read as
  `ms-0`, so a cursor that an earlier release handed out stays valid.
- **`limit` is exact.** A page is one range read with `LIMIT`. The second read of the
  millisecond at the cut goes away.
- **`next` still never names the millisecond of the read.** It is capped at the last stamp of
  the millisecond before it, `TIME_ms × 1000 − 1`. The reason is unchanged: the org-level
  listing ends before the current millisecond.
- **Carry.** More than 1,000 orgs stamped in one millisecond carry into the ms part, as in
  §4.2. The stamps then run ahead of the clock by 1 ms per 1,000 orgs, and the cap holds `next`
  back until the clock has passed them.
- **Migration.** The stamps that exist are ms. The migration multiplies them by 1,000 and gives
  the orgs that shared one consecutive stamps, in the old order. It recognizes an old stamp by
  its size: below 10^14, which as a new stamp would be a time before 1973. A run that goes on
  where an earlier one broke off stamps after what that one wrote. A cursor from before the
  upgrade lists the orgs that shared its millisecond again, and misses none.

`yhub.stream.getUpdatedOrgs` takes and returns the same strings. `GET /updated/v1/{org}` keeps
its cursor in ms and its soft limit.

## 6. `DocSubscriptions` (replaces `_runSub`)

For each subscribed document it keeps the local subscribers, the known and the expected stream
clock, and the known and the expected awareness stamp.

- **First local subscriber:** `SSUBSCRIBE`, and on the ack mark the document dirty.
- **Further local subscriber:** the known clock drops to the subscriber's clock if that is lower,
  and only then the stream is pulled. The same holds for the awareness stamp. A subscriber at or
  above the known clocks starts no pull (see below).
- **Notification:** a clock past the known one raises the expected clock and marks the document
  dirty. A stream clock at or below the known one was read already and promises nothing (§6.1).
- **Drain loop:** one loop takes the dirty set and issues one pull per document, never a second
  pull while one is in flight. It fans out with today's per-subscriber cursor filter, and runs
  again while documents are dirty. The implementation keeps these rules with one run per
  document instead of one loop over all of them, so that a document whose shard does not answer
  holds up no other document (§12).
- **Stream pull:** `XREAD` from the known id, without `BLOCK`. It goes through the connection
  that carries the server's writes, behind the writes sent before it. One pull therefore returns
  everything that was written in a short interval, and the subscribers get it as one batch.
- **Awareness pull:** the read script of §4.4 from the known stamp. The returned head becomes the
  known stamp.
- **Last local subscriber leaves:** `SUNSUBSCRIBE`.

**Why the pulls share the command connection.** A server is meant to receive all writes of a
short interval in a single request. That is the design of the architecture, and one batch is
what it looks like under a burst. A second connection that only the stream pull uses was tried
and not adopted (§8.8). The cost is that a batch has no upper bound (§9).

**Why a further subscriber pulls only below a known clock.**
- **Below a known clock,** the server has pulled and handed out entries that the subscriber has
  not seen. A pull from the subscriber's cursor reads them again.
- **At or above the known clocks,** what the subscriber lacks is not pulled yet. The notification
  that announces it starts a pull, and that pull serves every subscriber from its own cursor.
  0.11.0 read nothing more for such a subscriber either: its loop went on from the known clock.
- **The first subscriber that follows awareness** always pulls awareness. While no subscriber
  follows it, an awareness notification starts no pull, so one may have gone by unused.
- **Before (until 2026-12-02)** every further subscriber marked its document dirty. Every join
  of an open document was then followed by an `XREAD` and an awareness read that returned
  nothing, and by a pass over the document's subscribers. When 500 users joined five documents,
  that was 5 % of the server's CPU (§8.8).
- **What that pull did on the side:** it read the document once more. So it made up for a
  notification that was lost shortly before the join, and it repeated a pull that had failed.
  §6.1 relies on neither.

### 6.1 Subscribers that fell behind

A server has fallen behind on a document when stream entries were gone before it read them. Its
clients then miss updates. The server does not repair that in place: it closes the document's
sockets with 1013, the transient close code, and the clients connect and sync again.

A server notices it in two ways:

- **Two pulls end below a promised clock.** A notification promised a clock, and a pull that
  started after it ends below that clock. The server pulls the document again, at once and from
  the same clock, and hands out nothing of the pull that fell short. If the repeat reaches the
  clock, nothing else happens. If it ends below the clock too, the entries were trimmed before
  this server read them, or a failover lost them, and the server closes the document's sockets.
- **Pub/sub was silent for longer than `minMessageLifetime`.** The pub/sub connection was down,
  so the server heard no notification, and a worker may have trimmed entries that the server
  never heard of. The server closes the sockets of every subscribed document. It reads nothing,
  neither from Redis nor from Postgres.

**How long a promise lasts (since 2026-12-02).** A notification promises the clock it names,
unless the server has read that clock already: a notification and a pull travel on two
connections, so a pull can read an entry before its notification arrives. The pull that reaches
a promise ends it, unless that pull ended on content:
- **Content keeps its promise.** An update, a prune or a tombstone is in the stream until the
  persisted document holds it, and a subscriber then starts at or past it. So no subscriber
  starts below content that the server read, unless the content was lost. One that does lowers
  the known clock, and its pull ends below the promise twice: a failover lost the content after
  this server read it. The server closes the document's sockets, and the clients that hold the
  content send it again.
- **An auth check does not.** It is trimmed without a trace: the persisted document stays at its
  last content clock, which is below the auth check. A subscriber that joins after the trim
  starts below a clock that the server read, and nothing is missing.
- **Before,** a promise never ended. A subscriber that joined a document after its auth check
  was trimmed closed every socket of the document on that server.

**Why the pull is repeated (since 2026-12-02).** A notification and the read that follows it
travel on two connections. While a failover is under way, the two can be on different nodes for
a moment, and the node that is read may not have the entry yet. The repeat is immediate, so
there is no timer. It only covers a race that is over within one read. Entries that a failover
lost never arrive, and the close follows one read later than before.

**How the silence is measured.** A silence is the time in which notifications may have been lost.
It starts when the server sent the last ping that was answered (§6.2). For a document it ends
when a pull that follows the new subscription returns. If the connection is replaced again
before that, the earlier start stays. A document's first subscriber starts without a silence:
it read the document just now, and the silence concerned the subscribers that left. So the limit
is checked when a pull returns:
- **The new connection is up within the limit:** every document is marked dirty and pulled, as
  after a first subscription. A pull that returns within the limit has missed nothing. A pull
  that returns later closes its document's sockets.
- **The new connection is up later:** the limit has passed for every document. The server closes
  them all and sends no pull.

**Why `minMessageLifetime` is the limit.** A worker trims an entry only when it is older than
`minMessageLifetime`. An entry that the server did not hear of was written after that ping was
sent (§6.2). So a pull that returns within `minMessageLifetime` of the ping has read every such
entry, whatever its type: content, a tombstone or an auth check. That includes the tombstone of
a hard deletion, which today can be trimmed at once (§5.5). Both sides are durations. The server
measures one on its own clock and the entry's node measures the other, so no two clocks are
compared.

**Why closing is enough.** A client that connects again is authorized again. `initialSync` exists
and is tested: it refuses a deleted document, and it sends a client what the client missed, from
Postgres and the stream. A client that may write answers with what the server lacks, and that
brings back updates that a failover removed from Redis.

**Why the server reads nothing.** In the first case the entries were trimmed or lost, and both
call for a sync. After a trim the clients miss persisted updates, a deletion or an auth check.
After a loss they hold updates that the server must get again. In the second case a read from
Postgres would show which documents lost content or were deleted. It would not show a trimmed
auth check, because the worker trims an `auth:check` without persisting anything. Every type of
entry would need a rule of its own, and a sync needs none.

**The price** is a reconnect for every client that this server holds on the document. After a
long silence that is every client of the server at once, also on documents that did not change.
On a cluster it is every document of the server, whichever shard was silent (§6.3).
After a Redis outage of that length, every server does it at the same time (§9).

### 6.2 Pub/sub liveness

There is one interval, 5 s, on the pub/sub connection of `DocSubscriptions`:
- **Previous ping unanswered:** drop the connection and open a new one.
- **Otherwise:** note when the answered ping was sent, and ping again.

**A server needs a `minMessageLifetime` of at least 20 s,** four intervals. A silence starts at
the last answered ping, and on a cluster it ends with an answered round (§6.3), so it lasts up to
two intervals when nothing was lost. With a shorter lifetime, every reconnect and every first
subscription to a shard counts as a silence that lasted too long, and the server closes its
sockets. With a lifetime of 3 s, as in the test suite, that happened 20 times in one run of the
suite on a cluster, two of them with a document open. The documentation states the minimum.
Nothing checks it: a worker has no subscriptions and can run with less.

The first implementation pinged every `min(5 s, minMessageLifetime / 4)` instead. That is gone:
the interval is 5 s always. Only the test suite pings faster (§12).

Whenever the connection is replaced, by this rule or by node-redis after an error, the channels
are subscribed again, and every document is marked dirty or closed (§6.1). node-redis subscribes
again by itself and reports it with `ready`.

The noted time is where the silence of §6.1 starts. Redis sends a connection its notifications
and its answers in order, so every notification that was published before Redis handled the ping
arrives before the answer. Only an entry that was written after the ping was sent can go unheard.
The noted time is up to one interval earlier than the real loss, which errs toward closing.

I checked three things on the dev Valkey. A subscribed node-redis connection answers `PING`. The
answer comes after a notification that was published before it. And after its connection is cut,
node-redis subscribes again by itself, while a notification published in between is lost.

All of this describes one connection to one node, which `DocSubscriptions` opens itself. On a
cluster the connections are the cluster client's, and §6.3 has the rule. With sentinels they are
the sentinel client's (§6.4).

**Why the subscriptions have a connection of their own.** With RESP3 a subscribed connection can
run commands, so one connection could carry both. That was tried on the dev Valkey on
2026-12-02 and not adopted. Redis counts a connection that holds a subscription as a pub/sub
client and applies `client-output-buffer-limit pubsub` to every reply on it. By default that is
32 MB at once, or 8 MB that wait for 60 s. A plain connection has no limit.

| Connection | Reply | Result |
|---|---|---|
| RESP3, not subscribed | 40 MB | arrived |
| RESP3, subscribed | `PING`, 10 MB | arrived |
| RESP3, subscribed | 40 MB | Redis closed the connection |

A pull can be larger than 32 MB: one returned 36.7 MB in the benchmark suite (§8.8), and one
update can be as large as `maxDocSize`. On a connection of its own, a subscription sees only
notifications. Also, node-redis's cluster client and sentinel client open their own subscription
connections whatever the protocol, so only a single node could have shared.

**RESP3 is required (since 2026-12-02).** yhub asks for RESP3 on every connection, and
`redis.clientOptions.RESP` does not change that. No feature of yhub needs RESP3. It is the
protocol this release has run on: node-redis 6 asks for it by default, so the test suite in
its three modes, the cluster runs, the failover runs and the benchmarks used it. RESP2 ran
once, the suite on a single node (§12). A Redis, or a proxy in front of it, that does not speak
RESP3 answers the handshake's `HELLO 3` with an error. node-redis hands that error to the
reconnect strategy, where yhub logs it and exits. Without the check the process would try 1,000
more times. The requirement was meant to allow the single connection above. That reason is
gone, and the two others remain: one protocol to keep tested, and a clear end at start. It
excludes no supported server, since every Redis and Valkey that has sharded pub/sub speaks
RESP3.

**Refused credentials end the process too (since 2026-12-02).** The handshake carries the
credentials of the url. Redis answers `NOAUTH` when it asks for a password and the url has
none, and `WRONGPASS` for a wrong user or password. The strategy logs which it is and exits:
trying again cannot help. The text of `NOAUTH` names `HELLO`, and the first check took every
error that does for a server without RESP3, so a missing password was reported as that. The
check now reads the error's code. A wrong password was tried 1,000 times before.

### 6.3 On a cluster

On a cluster the sharded subscriptions are the cluster client's (node-redis 6.x). It holds one
connection per primary. It moves a subscription when its slot moves or its node becomes a
replica, and it reads the slot map again when a connection keeps reconnecting (§8.7). yhub
cannot replace one of those connections, and it does not track which document sits on which
node. `DocSubscriptions` treats the server as a whole instead:

- **Ping.** Every interval it pings every shard connection. That is one round. It reaches the
  connections through `cluster.masters`. A round is answered when every ping of it was answered,
  and a connection that is not ready counts as unanswered. The server notes when it sent the
  last answered round.
- **A sign of trouble** is one of three things: a round that was not answered, or one of the
  cluster client's events `node-reconnecting` and `node-ready`. `node-ready` reports a connection
  that is new or back. If no silence is running, a sign does two things:
  - a silence starts for the whole server, at the last answered round,
  - every subscribed document is marked dirty.

  A sign during a silence changes neither. It only moves the end.
- **The end of the silence** is the first answered round that was sent after the last sign. The
  rule of §6.1 applies then. Within `minMessageLifetime`, every subscribed document is marked
  dirty again, and a pull that returns later closes its document's sockets. Past the limit, the
  server closes them all and sends no pull.

An unanswered ping drops nothing, because the connections are node-redis's. A pull that fails is
not repeated by itself: the round that ends the silence marks its document dirty again. The
promised clock is checked on every pull, as on a single node.

**Why an answered round is the end.** A ping travels behind everything that node-redis sent on
that connection before it, the `SSUBSCRIBE` for a moved channel included. Once every shard
connection has answered, those subscriptions are in place, and a pull that starts now misses
nothing. `node-ready` alone does not say that: node-redis subscribes a moved channel after it.
I take the order from the code of 6.4.0. It has not run.

**The price** against a rule per shard:
- **More pulls.** A sign of trouble on one node pulls every subscribed document of the server,
  twice. By the burst of §8.1 a pull costs about 10 µs, so 50,000 documents take about half a
  second each time, through the drain loop.
- **More closes.** After a silence longer than `minMessageLifetime` on one shard, the server
  closes every socket, not only that shard's. There are two ways to get there. If the shard had
  no primary for that long, the other shards refused commands meanwhile anyway, unless the
  cluster runs with `cluster-require-full-coverage no`. If node-redis stayed on a primary that
  had stopped answering (§11.3), the other shards were fine, and their clients reconnect
  without need.
- **A shard's first subscription** opens a connection, which reports `node-ready` too. That
  costs the two rounds of pulls. It happens when a server holds no document of that shard, so
  mostly on servers with very few documents.

**What it does not see** is a subscription that moves onto a connection that already exists
(§11.3).

**This is a stopgap** for two things that node-redis does not do (§11.3): it does not leave a
primary that stops answering, and it reports no move of a subscription. It also leans on the
`pubSub` field of `cluster.masters`, which is in the client's types and not in its
documentation. Once node-redis has both fixes, we evaluate whether this section can go: the
ping on its connections, and the rule that treats the server as a whole.

### 6.4 With sentinels

With `redis.mode: 'sentinel'` there is one primary, and sentinels promote a replica when it
fails. yhub uses node-redis's sentinel client (6.4.0). `redis.url` names one sentinel, and the
client learns the master and the other sentinels from it. A list of urls names several: the
client asks them in the order given until one answers, so a process starts while the first one
is down (since 2026-12-02). A cluster takes a list of its nodes the same way, and its client
starts at a random one. Every command goes to the master, and
the client follows a failover by itself (§8.9). Replicas are not read: yhub reads clocks that it
just wrote.

**Reading from replicas is not fully supported, and stays so (decided 2026-12-02).** node-redis
reads from replicas when `replicaPoolSize` is above 0 (its default is 0), and
`redis.sentinelOptions` passes that option on. yhub does not overrule it. It logs a warning at
start (`createRedis`). The two known issues below are not solved.
- **What moves to the replicas:** the commands that node-redis's table marks as reads, such as
  the `XREAD` of a pull. A script stays on the master, and so does a transaction that holds a
  write, a script or `TIME`.
- **Known issue 1: a replica that is behind an announced clock closes sockets.** The pull ends
  below the clock that the notification promised. It is repeated once, at once, which gives the
  replica about one round trip. If the repeat ends below the promise too, the document's
  sockets are closed with 1013 (§6.1). yhub cannot tell a replica that is behind from a
  failover that lost the entry. §8.9 has how often a replica was behind.
- **Known issue 2: a pull without a promise misses an entry in silence.** Two pulls follow no
  notification: the one after a subscription, for what was written before it, and the one
  after a sign of trouble (§6.2). If the replica is behind at such a pull, the pull returns too
  little, and there is no promise to compare it with. The server's clients miss the entry
  until the document's next notification. On the master this cannot happen.
- **Both were replayed** against `DocSubscriptions` with a pull that reads a replica which is
  behind (2026-12-02, the probe is not in the tree). yhub itself did not run with replica
  reads.
- **What a solution needs.** Only the master can say whether an entry is late or gone. So the
  repeat of a short pull would have to read the master, and so would every pull without a
  promise. Waiting before the repeat needs a timer and a guess at its length, and does not
  help with issue 2. None of this is designed.
- **The worker loses nothing by it.** It trims a stream up to the last entry that it read, so
  an entry that the replica did not have yet stays, and the stream keeps its task. I take that
  from the code. Nothing ran with replica reads.
- **A cluster has no such option in yhub:** `useReplicas` is an option of the cluster client,
  and `redis.clientOptions` are the options of its node connections.

**The url** means the same in every mode: its host and port are where yhub asks first, and its
user, password and database are those of the Redis nodes. With sentinels the host is a sentinel,
and the sentinels' own credentials go into `redis.sentinelOptions`, which is passed to
`createSentinel`. `rediss:` turns on TLS for the sentinels and the nodes alike.

**The subscriptions are the sentinel client's,** as they are the cluster client's on a cluster.
The transport is the one of §6.3, with other signs and another ping:

| | Cluster | Sentinels |
|---|---|---|
| Subscribes through | the cluster client | the sentinel client |
| A round pings | every shard's pub/sub connection | the master, through the sentinel client |
| Signs of trouble | `node-reconnecting`, `node-ready`, an unanswered round | `reconnecting`, `ready`, `client-error`, an unanswered round |
| The silence ends with | the first answered round sent after the last sign | the same |

- **`reconnecting`** says that the master changed, and **`ready`** that the connections to the
  new one are up. The client subscribes again before it reports `ready`. I take that order from
  the code of 6.4.0, and §8.9 shows the events.
- **`client-error`** reports an error on a connection to the master or to a sentinel. A master
  connection that breaks is the sign that the pub/sub connection may have broken with it.
- **The silence starts at the last answered round,** as on a cluster. For a master that died
  that is before its death, which errs toward closing: a failover that takes longer than
  `minMessageLifetime` closes every socket with 1013, as a long outage does on a single node.
- **No new timer in the transport.** The round uses the ping interval of §6.2.

**The sentinel connections are pinged (since 2026-12-02).** node-redis hears of a new master
from one sentinel. If that sentinel stops answering together with the master, the client stays
on the old master until one of the two answers again (§8.9, run 4). So yhub sets two options of
node-redis on its connections to the sentinels: `pingInterval` at 1 s and `socketTimeout` at
3 s. A sentinel that answers nothing is dropped after about 4 s, and the client asks another
one.
- **Both are defaults** in `sentinelClientOptions`, and `redis.sentinelOptions` overrides them.
- **They belong together.** Without the ping, the timeout closes a connection that is only idle.
- **They are two timers,** both node-redis's, and only in this mode (§7).
- **A dropped sentinel connection is a sign of trouble** (`client-error`), so the server pulls
  every document. A process whose event loop stands still for more than 3 s should drop the
  connection too. I have not measured that.

**What it does not see.** The sentinel client keeps its pub/sub connection to itself, so the
ping travels on the command connection instead. That leaves three things:
- **The pub/sub connection alone breaks,** and node-redis opens it again. Notifications that
  were published meanwhile are lost without a report. The update reaches the server's clients
  with the document's next notification. If a worker trims the entries before that, those
  clients miss them until they sync again, and §6.1 does not see it. §8.9 has the numbers.
- **An answered round does not prove that the subscriptions are in place again.** After a
  failover `ready` proves it. After a reconnect to the same master nothing does.
- **A command connection that is backed up counts as trouble.** A ping waits behind the
  commands that were sent before it. If it waits longer than one interval, the round counts as
  unanswered, and the server pulls every document, which adds to the load. On a cluster the
  ping travels on the pub/sub connections, which carry nothing else. This follows from where
  the ping travels. I have not measured how much load it takes.

**This is a stopgap too,** for what node-redis's sentinel client does not report (§11.3, item
4). It goes when §6.3 goes.

**The cleanup** (§5.6) keeps one cursor, as on a single node. After a failover it continues on
the new master. `SCAN` promises nothing across nodes, so a pass that spans a failover may miss a
queue, and the next pass finds it.

## 7. Time

| | |
|---|---|
| New timer | The ping interval (§6.2) |
| New timers with sentinels | node-redis's ping (1 s) and socket timeout (3 s) on the sentinel connections (§6.4) |
| New comparisons against existing settings | Pub/sub silence against `minMessageLifetime`; due orgs against `taskDebounce` |
| Awareness | `outdatedTimeout` only, inside Redis: the read window, the cleanup on write and the key TTL |
| Removed | The `BLOCK 200` loop and the 50 ms idle wait |
| Kept | The worker's wait (now 50 % to 150 % of its interval at random, and cut short by a free slot, §5.4), lease renewal, `taskTimeout` and 3 s error backoff; `orgUpdatedFlushInterval` |

The listing rides on the existing flush. The unlisting and the cleanup batch ride on the worker's
existing loop. A subscriber that fell behind is noticed when a pull returns or when the pub/sub
connection is replaced (§6.1). None of them adds a timer.

## 8. Measurements

These ran against the dev Valkey 9.1 over loopback, in one process, single runs. Read them as
orders of magnitude. The model check (§8.3) and the simulation (§8.5) run in memory. §8.7 ran
against a local cluster.

### 8.1 Fan-out

| Open docs on one server | 1,000 | 10,000 | 50,000 |
|---|---|---|---|
| Today: one update until delivered | 0.79 ms | 4.82 ms | 29.2 ms |
| Proposed: one update until notified and pulled | 0.42 ms | 0.42 ms | 0.45 ms |
| Today: burst (1,000 / 2,000 / 2,000 docs change at once) | 5.4 ms | 26.5 ms | 46.8 ms |
| Proposed: the same burst | 10.9 ms | 20.9 ms | 23.6 ms |
| Proposed: subscribe to every channel again | 3.4 ms | 19.9 ms | 88 ms |

- **Crossover.** It lies around 1,000–2,000 open docs per server. Below that, today's loop is as
  fast or faster in bursts, because one `XREAD` batches every changed document.
- **Load on Redis today.** At 10,000 docs, one wake-up of the blocked `XREAD` costs 4.96 ms inside
  Redis, and the idle call costs 1.62 ms, five times a second.

### 8.2 Awareness

Twenty clients sent 2,400 updates, about 60 s of presence:

| | Today (stream) | Proposed (hash + zset) |
|---|---|---|
| Full-state read | 1.63 ms, 557 KB to merge | 0.19 ms, 4.7 KB |
| Memory in Redis | 619 KB | 6 KB |
| Accepted write | 2.2 µs (bare `XADD`) | 8.5 µs |
| Rejected echo | Written and fanned out | About 4 µs, nothing published |

### 8.3 Model check of the task queues

The check is a breadth-first search over every interleaving of one org:
- **Actors:** up to four writers (each a write to a document, followed by its flush), up to four
  workers making two or three visits each, and one cleanup pass.
- **Steps:** each step is one atomic Redis call.
- **Successor tasks:** one or two completions may leave one.
- **Crashes:** a writer can die before its flush, and a worker before any of its steps.
- **Cleanup pass:** it starts at any point after the last crash, while writers and workers are
  still running.
- **Not modeled:** the clock, the compaction toggles and failover. The score is modeled only for
  the second rule, which compares it. `SCAN` is one look at the queue.

| Unlisting rule | Without crashes | Crashes, then one cleanup pass |
|---|---|---|
| `ZREM` when the queue is empty | Task lost in 8 steps | Task lost |
| `ZREM` only if the score is unchanged | Task lost in 10 steps | Task lost |
| This plan (§5.5) | No loss | No loss |

The first two rules lose a task with two writers on one document and two workers. A cleanup pass
does not save them: their race needs no crash, so it strikes again after the pass.

The largest runs of this plan:

| | Writers on docs | Workers | Successors | States |
|---|---|---|---|---|
| Without crashes | a, a, b | 4 | 1 | 6,752,087, no loss |
| Without crashes | a, b, a, b | 3 | 2 | 2,515,725, no loss |
| Crashes, then one cleanup pass | a, b, a | 3 | 1 | 8,276,735, no loss |
| Crashes, then one cleanup pass | a, b | 3 | 2 | 2,021,091, no loss |

**Which crashes lose a listing.** There are two, and §5.6 names both: a writer that dies before
its flush, and a worker that dies between its `ZREM` and the listing after the second look. With
worker crashes allowed everywhere else, the check finds no loss (4,070,403 states with three
writers and three workers).

**The pick and the worker's write** (§5.4) use `XX`. They never add or remove a member, so they
do not change this check. A pick is the step in which a worker reads the index.

### 8.4 Claiming

- **A blind spot in today's claim.** `XAUTOCLAIM` examines only 10 × `COUNT` pending entries. With
  250 tasks in progress ahead of 50 claimable ones, a call with `COUNT` 1, 5, 10 or 25 claimed
  nothing, and one with `COUNT` 30 claimed 30. A worker in a large fleet with few free slots can
  therefore claim nothing today. In the same setup, the scan of §5.4 claimed exactly the free
  slots and returned the idle time of the next claimable task.
- **The flush** listed an org with `t`. When `t` was 30 s ahead of the node's clock, it listed the
  org with `TIME`, and for a mark without content it listed it with 0. It left the score of a
  listed org alone.
- **The visit and the write** ran as expected, with a `taskDebounce` of 300 ms:
  - an org that the flush listed was not due before its task could be claimed. Polled every ms,
    the task was claimed 301 ms after its id, and no visit before that claimed nothing,
  - for an org listed with 0, a visit to a fresh task claimed nothing, and the written score was
    within 1 ms of the task's id,
  - with three claimable tasks and one free slot, a visit claimed the oldest. The written score
    was within 1 ms of the id of the second, so the org stayed due,
  - with every task in progress, a visit returned 0, and the score was the pick's time,
  - tasks of a dead worker were claimed once they had idled for `taskDebounce`. With three such
    tasks and two free slots, the third kept the org due,
  - the write script of §4.1 creates the group with the queue,
  - a visit that finds no tasks deletes the queue, and the next enqueue creates it again.
- **The pick** ran through its cases:
  - with two due orgs and one that is not due, six picks returned the two due orgs in turn,
  - a pick returned nothing for an empty index, and when no org was due,
  - 20,000 concurrent picks over 100,000 due orgs returned 20,000 different orgs.
- **An early score** cost one visit:
  - a worker that stalled for 200 ms between its pick and its visit wrote a score 200 ms before
    the task's id. The org was due early. One visit claimed nothing and wrote a score within 1 ms
    of the id,
  - two workers raced on one org, and the late write put the older score over the newer one. The
    org was due once too early. That visit claimed nothing and wrote the exact score,
  - a write to an org that was unlisted meanwhile wrote nothing.
- **An org listed without tasks** was unlisted by one org step, both without a queue and with a
  queue that held only a pending entry. That also held with 50 workers at once. Through 20
  workers in a row that died between pick and visit, the org stayed due, and the next worker
  unlisted it. When a task arrived between a visit and its `ZREM`, the second look listed the org
  again.

**Cost of a visit.** This is the Redis time of a claim script that finds no claimable task:

| Tasks in progress | 1 | 3 | 10 | 50 |
|---|---|---|---|---|
| Scan (§5.4) | 3.8 µs | 4.2 µs | 6.8 µs | 21 µs |
| For comparison: an `XAUTOCLAIM` loop plus `XPENDING … 1 pending` | 4.7 µs | 4.2 µs | 4.5 µs | 15 µs |

The scan pays for building the `XPENDING` reply in Lua, which `XAUTOCLAIM` skips. With up to 3
tasks in progress, one connection managed about 140,000 visits per second. An org costs about 60
bytes in the index.

**Cost of the pick and the write.** This is their Redis time with 100,000 listed orgs:

| | Redis time |
|---|---|
| Pick | 5.7 µs |
| Write (`ZADD XX`) | 0.5 µs |

**Cost of unlisting.** A visit to an org without a queue costs 2.2 µs. The `ZREM` and the `EXISTS`
of the second look cost about 0.1 µs each.

**Cost of the cleanup.** The keyspace held one million keys: 5,000 orgs, each with a queue, a
`doc_updated` zset and 198 document keys. A batch reads the cursor, runs one
`SCAN … MATCH <p>:task:{*} COUNT 1000` and commits:

| Part of a batch | Redis time |
|---|---|
| Read of the cursor | 1.2 µs |
| `SCAN` of 1,000 keys | 183 µs |
| Commit of the 5 queues it finds on average | 24 µs for new orgs, 19 µs for listed ones |

- **A pass** took 999 batches and listed all 5,000 orgs. A key costs about 180 ns. With
  `COUNT 100` it costs 220 ns, in 9,812 batches of 23 µs.
- **A waiting worker** takes one batch per 100 s. 100 such workers run one batch per second, which
  is 0.02 % of a core.
- **A busy worker** takes one batch per 100 org steps. At 10,000 org steps per second across all
  workers that is 100 batches per second: 1.8 % of a core for the scans, spread over the
  primaries, and 0.2 % of the `{orgs}` node for the commits.
- **Many small orgs.** With one queue in three keys, a batch found up to 363 queues. Its commit
  cost 419 µs for new orgs and 262 µs for listed ones.
- **Cursors.** A primary without a stored cursor started at 0. A late commit by a second worker
  left the cursor alone.

### 8.5 Simulation of the worker loop

The simulation runs the pick, the visit and the write as separate events at millisecond
resolution, with `taskDebounce` at 120 s and waits of 0.5 s to 1.5 s. A server lists an org up to
one second after its first task. The wait of a task is the time between "can be claimed" and
"claimed".

**Audits.** Every 250 ms the simulation checks two things:
- every org with a task that nobody has claimed is listed and due, at the latest one flush
  interval after the task could be claimed,
- no score lies in the future.

Both held at every audit of every run below, with and without clock skew. That includes 13
adversarial runs with:
- delays of up to 200 s between pick, visit and write,
- picks by several workers in the same millisecond,
- eight workers that die holding tasks, and 1 % of all picks and visits followed by the worker's
  death.

In 12 of those runs a never-claimed task waited 0.4 s at p95 at most, and a dead worker's task
120.2 s at most. In the other one the delays kept the workers stalled about half of the time, and
tasks waited for a worker: 38 s at p95.

**The loop against an earlier iteration,** which read the oldest due orgs, shuffled them and wrote
the scores once per round:

| Scenario | This plan | Earlier iteration |
|---|---|---|
| A backlog across 600 orgs plus one hot org: wait | p95 567 s, max 618 s | p95 1,225 s, max 1,603 s |
| Sustained overload, orgs alike: wait | p95 1,059 s, max 1,117 s | p95 1,093 s, max 1,172 s |
| One hot org alone, 20 workers: wait | median 434 s | median 444 s |

- **Backlog.** The shuffle served the due orgs in random order. The pick and the write serve them
  oldest task first, which halves the long waits.
- **One hot org.** Several workers still drain a single org together.

**Waiting for a slot.** 3,000 tasks in 1,000 orgs become claimable at once and run 50–300 ms each,
with 4 workers of 4 slots:

| A full worker | All tasks claimed after |
|---|---|
| waits for a free slot (this plan) | 34 s |
| sleeps a whole wait (today) | 187 s |

**The random wait,** with spare capacity and 300 orgs:

| | Fixed wait | Wait ± 10 % | Wait ± 50 % (this plan) |
|---|---|---|---|
| 12 workers: visits per claimed task | 5.7 | 1.8 | 1.8 |
| 12 workers: wait at p95 | 0.8 s | 0.2 s | 0.2 s |
| 100 workers: visits per claimed task | 4.2 | 2.3 | 2.3 |
| 100 workers: wait at p95 | 0.2 s | under 0.1 s | under 0.1 s |

With a fixed wait, workers that visited an org together wake together again and are handed the
same org. Most of their visits then claim nothing. The earlier iteration had the same effect: 6.8
visits per claimed task with 12 workers. A spread of ± 10 % already removes the effect, and ± 50 %
measures the same.

**Clock skew.** A third of the orgs sit on a node whose clock is behind the `{orgs}` node, and a
third on one whose clock is ahead. 12 workers, spare capacity:

| Skew | Visits per claimed task | Wait at p95 | Longest wait |
|---|---|---|---|
| None | 1.8 | 0.2 s | 0.6 s |
| 500 ms | 2.0 | 0.5 s | 0.8 s |
| 30 s | 2.0 | 0.7 s | 1.2 s |
| 150 s | 2.0 | 0.7 s | 1.3 s |

- **The cost does not grow with the skew.** An org whose node is behind costs one visit that
  claims nothing. One whose node is ahead is listed with the time of the flush, up to a second
  after its task (§5.7).
- **No task was claimed before it had idled for `taskDebounce`.**
- **With more load** (600 orgs, about 60 % of the capacity in use), a claimed task cost 1.3 visits
  and waited 0.3 s at p95, with a skew of 0, 500 ms and 150 s alike.
- **For comparison: scores that are the ms of an id,** as in the round before. They depend on two
  clocks. With 500 ms of skew they cost 3.8 visits per claimed task, although a guard made a
  worker wait when it was handed the same org twice. With 150 s of skew a task waited 152 s at
  p95.

**Tasks per worker.** Spreading the tasks equally over the workers is a best-effort goal. No
worker died in these runs:

| Scenario | Workers | Fewest tasks | Mean | Most tasks |
|---|---|---|---|---|
| Spare capacity, 1 h | 100 | 10 | 20.5 | 32 |
| Spare capacity, 2 h | 12 | 318 | 350 | 369 |
| About 60 % of the capacity in use, 1 h | 12 | 2,038 | 2,100 | 2,156 |
| A backlog plus one hot org | 12 | 382 | 394 | 408 |
| Sustained overload | 8 | 344 | 352 | 357 |

With spare capacity, the worker that wakes first takes the task. The spread is then that of a
random draw: with 100 workers the standard deviation was 4.0 at a mean of 20.5. With load, the
shares differ by a few percent.

**Orgs listed without a queue.** In two hours, about 4,400 times an org was listed while its queue
held no task, more than half of them injected with score 0. Such an org stayed listed for 120 s
at most. That is a drained org waiting `taskDebounce` for its last visit. It was picked 3 times
at most, and 7 times in the adversarial runs.

These are single runs with fixed seeds.

### 8.6 Hard deletion

One run with the real worker, the test Postgres and the dev Valkey, with `taskDebounce` 1 s and
`minMessageLifetime` 3 s. A document was persisted, written again and then hard-deleted. After
the deletion, 8 more updates went straight to the stream, one every 400 ms. That is what a
connection writes that never saw the tombstone.

| | Lifetime 0 (today) | `minMessageLifetime` (this plan) |
|---|---|---|
| A pull 1.5 s after the deletion, from the clock known before it | Nothing: the stream was gone | The tombstone |
| Stream gone after the last write | 0.9 s | 4.0 s |
| Trims since the deletion | 4 | 8 |
| Rows persisted | 0 | 0 |

The right column swaps the one argument from outside, by wrapping `stream.trimMessages`. No file
of the repository was changed.

### 8.7 On a cluster

A local Valkey 9.1.2 cluster: three primaries with one replica each, all on one host. The calls
went through node-redis `createCluster`, which step 5 names. What ran are prototypes of the plan's
scripts, not yhub, because the plan is not implemented. These are single runs.

**The Redis side works.**
- **Slots.** The nine per-org keys of §2 share a slot for every org name I tried: with spaces,
  braces, non-ASCII characters, and the name `orgs`. The four `{orgs}` keys share one too. The
  exception is the empty org name. `{}` is no hash tag, so its nine keys fell into nine slots,
  and the write failed with `CROSSSLOT`.
- **Scripts.** These ran on each of the three primaries: the content write with its four keys,
  the awareness write, the visit and the trim. These ran on the `{orgs}` node: the flush, the
  pick, the write and the cleanup's commit. An org step whose index and queue sit on different
  nodes claimed its task. After the trim, the next visit unlisted the org.
- **`SPUBLISH` inside a script** works with the channel passed as an argument, and a subscriber
  receives the notification. A channel on another node is refused. This was the open point of
  step 5.
- **Cleanup.** One `SCAN` on each primary found that primary's queues. One turn over the three
  primaries listed every org.
- **Today's transactions** on keys of one org work: `ZRANGE` with `TIME`, and the quarantine's
  `RENAME`, `XADD` and `ZREM`.
- **One `XREAD` over streams of two orgs fails** with `CROSSSLOT`, as expected. The plan pulls
  one stream per call.
- **`TIME` without a key** is answered by any node. So `getTime` can read another clock than the
  one that stamps the document's stream ids.

**How node-redis follows a cluster that changes.** One client wrote to a document on each shard
ten times a second. A second one held a sharded subscription per shard. yhub has node-redis
5.12.1. I ran that and 6.4.0, the newest release, which is from 2026-11-23. The newest 5.x,
5.12.4, has the code of both flaws of 5.12 below. The cluster's node timeout was 2 s.

| Event | node-redis 5.12.1 | node-redis 6.4.0 |
|---|---|---|
| A primary is killed and stays away | Writes to its shard waited for the 25 s of the run, and its subscription heard nothing. Both came back when the node was started again | Writes worked again after 5.4 s, and the subscription moved to the new primary |
| A primary stops answering, and its connections stay open | Never noticed: 160 writes waited for 17 s, until the node was resumed | Never noticed: 319 writes waited for 33 s, until the node was resumed |
| `CLUSTER FAILOVER`, nothing dies | Writes went on. The shard's subscription was lost, without an error | Writes went on, and the subscription moved |
| A slot moves to another primary | Writes went on. The slot's subscription was lost, without an error | Writes went on, and the subscription moved |

- **Why 5.12 loses subscriptions.** A node that gives up a slot ends the subscriptions to the
  slot's channels (`sunsubscribe`). The connection then emits `sharded-channel-moved`, but the
  cluster client listens for `server-sunsubscribe`, so nobody subscribes again. 6.3.0 and later
  listen for the right event.
- **Why a dead primary is not left.** The cluster client reads the slot map again only when a
  node answers `MOVED` or `ASK`, and a dead node answers nothing. 6.x also reads it 5 s after a
  connection began to reconnect. With the default node timeout of 15 s the failover took longer
  than that, and writes worked again 26.8 s after the kill.
- **A primary that stops answering** keeps its connections open, so nothing reconnects. This is
  what a failed host or a cut network looks like. I added one ping per primary every second,
  and a new read of the slot map when a ping stayed unanswered. Writes then worked again 3.3 s
  after the stop (6.4.0, a prototype). The 30 writes that were waiting failed. Reading the slot
  map on demand is not public in node-redis (`cluster._slots.rediscover`).
- **The client's own options do not make it leave such a primary** (6.4.0). With `pingInterval`
  and `socketTimeout`, writes still waited: every write counts as activity on the socket. With
  `rejectInFlight`, each write failed after 5 s, and the next one went to the same node.
- **Notifications while a subscription moves.** A writer without a pause wrote 32,596 entries
  across a `CLUSTER FAILOVER` and two `CLUSTER MIGRATESLOTS`, and the subscriber of 6.4.0 heard
  every notification. After the stopped primary was resumed, the 319 writes that had waited and
  40 later ones were answered, and the subscriber heard 237 of those 359 notifications. I read
  the other 122 as published before the subscription was in place on the new primary.
- **The client reports no move.** Of its events, only `node-ready` shows one, and only when the
  move opens a new connection. A move onto a connection that already existed emitted nothing.
- **The other shards refuse commands for a moment.** While the failed shard had no primary, one
  write to each healthy shard failed with `CLUSTERDOWN`, in seven of eight runs. That is the
  default setting, `cluster-require-full-coverage yes`.

**A slot that moves the classic way refuses writes on several keys.** `redis-cli --cluster
reshard` moves a slot key by key, with `MIGRATE`. Meanwhile a call on several keys of the slot
fails with `TRYAGAIN`, unless all of them exist on one side. That is nearly every content write,
because `compaction_disabled:{<org>}` usually does not exist, and every awareness write to a
document without awareness. Calls on one key worked: the pull and the visit. node-redis retries
`TRYAGAIN` in neither version.
- **A reshard of 200 slots** with about 60 keys each took 9 ms per slot. Of 13,747 writes to the
  orgs in those slots, 26 failed (0.2 %), all with `TRYAGAIN`.
- **`CLUSTER MIGRATESLOTS`** (Valkey 9) moved the same slots back in 0.7 s. No write failed.

**yhub on node-redis 6.4.0, on a single node.** I ran the test suite in a copy of the repository
with its own dev environment, first on 5.12.1 and then with `redis` raised to 6.4.0.
- **Tests:** all 205 passed on both.
- **Type check:** 14 errors on 6.4.0, and `standard` is clean. All 14 are the same one: 6.x
  types the reply of `XRANGE` as possibly null. Three are in `src/stream.js`, on one variable
  of the quarantine code, and eleven are in tests.
- **Two defaults change in 6.x,** on a single node too. The protocol is RESP3. And a command
  that waits to be sent, because its connection is down, fails after 5 s instead of waiting.
- **A client that connects while a primary is down** never becomes ready on 6.4.0 (§11.3).

**yhub on a cluster (2026-11-25).** The implementation, on local Valkey 9.1.2 clusters, all nodes
on one host, node-redis 6.4.0. Single runs.

- **The test suite** passed against three primaries without replicas (`npm run test:cluster`):
  225 tests, 3 of them skipped because they test what only a single node has (the single-node
  pub/sub transport, and the migration, whose old keys have no hash tags). Its documents live in
  one org. Three more tests spread 12 orgs over all three primaries: writes cross from one server
  to another on every shard, presence included, a worker finds every org through the global
  index, compacts and unlists it, and a cleanup turn lists a hand-made queue on every primary.
- **A cluster that changes.** Two servers and a worker in one process, three primaries with a
  replica each, a node timeout of 2 s, `cluster-require-full-coverage no`, `minMessageLifetime`
  10 s and `taskDebounce` 2 s. Nine orgs, each with a client that writes ten times a second on
  one server and a client that reads on the other:

  | Event | What the clients saw |
  |---|---|
  | Steady state | Every write delivered, at most 17 ms after it was made |
  | `CLUSTER FAILOVER`, nothing dies | Nothing: no socket closed, at most 12 ms |
  | `CLUSTER MIGRATESLOTS` of one org's slot | Nothing: no socket closed, at most 10 ms |
  | A primary is killed | The writers of its two orgs were closed with 1011, 10 closes in all, until the replica took over. Every write was delivered once they were back |
  | A primary is stopped for 20 s, its connections stay open | No socket closed. The writes to its five orgs waited, 990 in all, although the cluster failed over within seconds (§11.3) |
  | The stopped primary answers again | Every socket of both servers was closed with 1013, 18 in all: the silence had lasted longer than `minMessageLifetime` (§6.3). The clients synced again, and the writes that had waited arrived, up to 20.2 s late |

  After the writers stopped, every reader held the last write of its org, every stream was
  compacted and trimmed, and all nine documents were persisted with their last write.
- **What node-redis 6.4.0 does,** checked on the dev Valkey: a sharded subscription that is
  subscribed, unsubscribed and subscribed again before the first answer arrives ends up
  subscribed. `destroy()` followed by `connect()` on one client subscribes its channels again and
  then emits `ready`, so the single-node transport replaces its connection that way. `XCLAIM` on
  a queue that was deleted answers `NOGROUP`.

### 8.8 The benchmark suite, before and after

The suite in `benchmarks/` ran on 2026-12-01 against 0.11.0 (`7dc6002`, node-redis 5.12.1) and
against the working tree, on one machine: 24 threads, 25 GB of memory, no swap, Node 26.8.1, and
the dev Valkey 9.1.2, Postgres and S3 over loopback. The two ran in turn on the same databases.
Valkey's `INFO` was read once a second, which gives the Redis CPU of each row.

- **Settings, the same for both:** a `minMessageLifetime` of 20 s instead of the suite's 3 s
  (§6.2). For the memory of this machine, a join storm of 100 and a ramp of 200 clients instead
  of 150 and 300, and Y3.5 with up to 100 agents instead of 200.
- **Runs:** Y1 to Y6 once. Y2.1 to Y2.3, Y3.1, Y3.3 to Y3.5 and Y4.1 to Y4.3 a second time, and
  Y6.2 to Y6.4 three times. Values with a slash between them are those runs. No benchmark and
  no compaction task failed.
- **A probe outside the suite** (not in the tree): D clients open D documents on one server,
  stay idle for 20 s, and then send 53 updates per second spread over the documents. One run
  per side.

**The same, within the noise of these runs:** the primitives (Y1), the sync of a sized document
(Y2.4 to Y2.6), single edits (Y3.1, Y3.2), the fan-out of updates to up to 1,500 observers on
one to three servers (Y4.1, Y4.4), and the growth and compaction of a document (Y5, Y6.6).

**Cheaper: many open documents.** This is what §8.1 predicted, now in the server. The probe:

| Open documents on the server | 100 | 1,000 | 5,000 |
|---|---|---|---|
| Redis CPU at 53 writes per second, 0.11.0 | 25 ms/s | 70 ms/s | 168 ms/s |
| Now | 13 ms/s | 18 ms/s | 18 ms/s |
| Server CPU at 53 writes per second, 0.11.0 | 45 ms/s | 66 ms/s | 99 ms/s |
| Now | 45 ms/s | 50 ms/s | 49 ms/s |
| Sent to Redis per write, 0.11.0 | 6.7 KB | 58 KB | 267 KB |
| Now | 0.5 KB | 0.5 KB | 0.5 KB |
| Redis CPU while the documents are idle, 0.11.0 | 4.6 ms/s | 7.1 ms/s | 19.7 ms/s |
| Now | 3.0 ms/s | 3.1 ms/s | 3.1 ms/s |
| An edit until another client has it (p50), 0.11.0 | 1.5 ms | 1.6 ms | 2.8 ms |
| Now | 1.7 ms | 2.0 ms | 1.8 ms |

Valkey with nothing connected used 3 ms/s. Memory in Redis did not change: about 260 bytes per
open document at 5,000, and about 6 KB per written one.

**Cheaper, in the suite:**

| | 0.11.0 | Now |
|---|---|---|
| Y3.3, 200 writers on 200 documents: server CPU | 496 / 565 ms | 381 / 382 ms |
| The same: worker CPU | 1,372 / 1,447 ms | 1,006 / 1,043 ms |
| The same: Redis CPU | 366 / 391 ms | 227 / 283 ms |
| Y3.4, 200 writers on one document: server CPU | 230 / 308 ms | 187 / 169 ms |
| Y4.3, presence of 1,500 clients at 1 Hz: server CPU | 847 / 820 ms | 572 / 657 ms |
| The same: frames sent | 46,501 / 54,001 | 24,000 / 25,500 |
| Y4.2, 1,500 observers with presence and edits: server CPU | 7,169 / 7,200 ms | 4,859 / 6,281 ms |
| Memory in Redis at the peak of Y4 | 27.6 / 27.7 MB | 3.2 / 3.3 MB |
| 1,000 small compactions until the last is done (probe, two sizes) | 205 s, 209 s | 46 s, 41 s |

The last row includes the 30 s of `taskDebounce`. The old loop waited one poll interval whenever
its slots were full. The new one waits for a free slot (§5.4).

**More expensive:**

| | 0.11.0 | Now |
|---|---|---|
| Redis CPU per presence update (Y4.2 and Y4.3 at 1,500) | About 10 µs | About 22 µs |
| Y4.2 at 1,500: Redis CPU | 769 / 752 ms | 1,607 / 1,673 ms |
| The same: event-loop delay of the server, p99 | 90 / 82 ms | 132 / 176 ms |
| Redis commands to open a document (probe) | 1 | 10 |
| Redis CPU to open a document (probe, 5,000 documents) | 6 µs | 21 µs |
| Y2.1, 1,500 clients open 1,500 documents: server CPU | 237 / 210 ms | 331 / 295 ms |
| The same: time | 328 / 316 ms | 372 / 327 ms |
| An edit until an observer has it (p50), 1 observer (Y4.1) | 2.4 / 2.3 ms | 2.7 / 2.8 ms |
| The same, 500 observers | 5.0 / 4.9 ms | 5.2 / 5.3 ms |

- **Presence** moved work from the server into Redis. The write script of §4.2 issues eight
  commands where the stream took an `XADD` and an `EXISTS`. For 1,500 clients at 1 Hz that is
  about 3 % of a core on the node that holds the org.
- **Opening a document** is the `SSUBSCRIBE`, the stream and the awareness that the join reads,
  and both once more when the subscription is acknowledged (§6). In these runs a further joiner
  of an open document read both twice as well, in its join and in the pull that it started:
  four calls where 0.11.0 made one. Since 2026-12-02 it starts that pull only below a known
  clock (§6), which leaves the two reads of its join.
- **The round trip** of notification and pull shows as 0.2 to 0.5 ms at the median, up to 500
  observers. At 1,500 observers it does not show, and in the probe at 5,000 open documents an
  edit arrives sooner than before.
- **Server memory per open document** did not differ in Y2.1 (11 to 40 KB with its connection,
  in three runs per side). In the probe the server held 308 MB instead of 261 MB with 5,000
  documents open, in one run.

**Many large flushes into one document at once arrive as one batch (Y3.5).** This is what the
design does with a burst (§6), and these are its costs. 100 agents each flush 413 KB into a
document that all of them have open:

| | 0.11.0 | Now | Tried and not adopted: the pull on a connection of its own |
|---|---|---|---|
| Time | 5.9 / 5.5 s | 7.5 / 7.4 s | 5.6 / 6.1 s |
| Server CPU | 3.4 / 3.0 s | 4.5 / 4.6 s | 3.0 / 3.6 s |
| A small edit by another client until its observer has it, p95 | 1.5 / 1.5 s | 4.2 / 4.1 s | 1.4 / 2.6 s |
| Longest stall of the event loop | 1.1 / 0.5 s | 1.6 / 1.8 s | 0.6 / 1.2 s |
| Batches that the flushes were delivered in | 11, the largest 9.7 MB | 2, the largest 36.7 MB | 19, the largest 14.1 MB |

- **The batches** are from one more run per column, with a log line for each batch. In the
  third column that run is also the first value of each cell, and the second pass is the
  second.
- **At 50 agents** the same shows smaller: the p95 went from 0.8 / 0.5 s to 1.0 / 1.1 s.
- **At 200 agents,** in one run each with a lifetime of 3 s, 0.11.0 finished in 12.6 s and took
  about 8 GB at the peak, server and load generator together. The working tree took all the
  memory that was free, about 17 GB, and the run was stopped.
- **The cause** is the shared connection: the pull waits behind the flushes and then reads nearly
  all of them, in 2 batches of 9 and 92 messages. The read of 0.11.0 blocked on a connection of
  its own.
- **The third column confirms it.** It is a second client that only the stream pull uses, not
  in the tree. Time, CPU and the delay of other edits came back to those of 0.11.0 in one run
  and halfway in the other.
- **Decided (2026-12-01): the pulls stay on the command connection.** That one read returns all
  writes of a short interval is the design (§6).
- **What stays** is the cost that §9 lists: a batch has no upper bound. The batch of 36.7 MB is
  merged in one call on the main thread. It stalls the event loop for 1.6 to 1.8 s and hands
  the 102 subscribers 3.7 GB at once. 0.11.0 merged up to 9.7 MB in one call too.
- **The suite caps Y3.5 at 100 agents since** (`scale.flushStormMax`): every agent is also a
  subscriber, so the bytes that go out grow with the square of the agents.

**More server CPU when 500 users join shared documents (Y6.2 to Y6.4), in these runs.** The
cause is found and removed since (2026-12-02, below). They join 1, 5 or 50 documents of 4 MB at
once and then flush three times:

| Server CPU | 0.11.0 | Now |
|---|---|---|
| Y6.2, one document | 32.8 / 32.1 / 32.9 s | 36.5 / 34.2 / 33.6 s |
| Y6.2 with presence | 34.1 / 31.5 / 32.2 s | 37.1 / 35.0 / 32.8 s |
| Y6.3, 50 documents | 32.7 / 34.8 / 32.6 s | 36.2 / 34.7 / 35.6 s |
| Y6.4, 5 documents | 32.8 / 33.3 / 32.9 s | 37.7 / 34.9 / 35.9 s |

- **Order:** the working tree ran second in the first two passes and first in the third.
- **Nothing else differs:** sync times, propagation and memory are the same. Redis CPU is 13 to
  37 % higher (Y6.4: 431 / 472 / 411 ms before, 569 / 578 / 540 ms now).
- **It is the join.** The scenario of Y6.4 with the CPU read after every phase, two runs per
  side: the join took 31.7 / 31.3 s before and 33.8 / 34.6 s now, and everything after it took
  0.9 s on both sides.
- **The cause was the pull that every joiner started.** A further subscriber marked its document
  dirty, so each join was followed by an `XREAD` and an awareness read that returned nothing,
  and by a pass over the document's subscribers. The join of Y6.4 by itself, with the server's
  CPU read per thread from `/proc`, the trees in turn:

  | Server CPU of the join | 0.11.0 | Now | Now, on node-redis 5.12.1 | Now, without that pull |
  |---|---|---|---|---|
  | All threads | 32.0 s | 33.7 s | 33.8 s | 31.5 s |
  | Main thread | 4.7 s | 5.1 s | 5.0 s | 4.5 s |
  | V8's helper threads | 8.1 s | 9.3 s | 9.2 s | 7.8 s |
  | The four compute threads | 19.0 s | 19.2 s | 19.5 s | 19.0 s |
  | Runs | 11 | 11 | 5 | 4 |

  - **Where it goes:** the compute threads do the same work. The main thread has 0.35 s more,
    and V8's helper threads 1.2 s. Those are the garbage collector's: a join storm of 4 MB
    documents forces a full collection of the main heap about every 45 ms, and with the pulls
    there are more of them (151 and 154 in two traced runs of 0.11.0, 163 and 163 now) over a
    slightly larger heap (30 MB against 32 MB live).
  - **It is yhub's code, not the library:** the working tree shows the same on node-redis
    5.12.1.
  - **Without that pull** the join costs what it cost in 0.11.0. The fourth column is a patch
    of 2026-12-01: a joiner whose cursors are not below the known clocks does not mark the
    document dirty.
  - **Decided (2026-12-02): that is the rule now** (§6). The tree differs from the patch in one
    detail: a joiner that lowers one of the two clocks pulls only that one. In a join storm
    no joiner lowers either. The benchmark suite has not run on the tree since, so the fourth
    column is the only measurement of the rule.
  - **Y2.4 and Y6.1 do not show it.** Y2.4 has 100 joins, which makes 0.4 s. Y6.1 ran once per
    side (35.6 s before, 34.3 s now).

### 8.9 With sentinels

**Setup (2026-12-02, one run each unless noted).** Valkey 9.1.2: one primary, one replica and three sentinels
in one container, with `down-after-milliseconds` at 2 s unless noted and the append-only file on.
Two yhub servers and a worker from the working tree (node-redis 6.4.0, Node 26.8.1), with the
default `minMessageLifetime` of 60 s and the ping interval of 5 s. Client A on the first server
writes one key every 100 ms. Client B on the second server notes when each arrives. The probe is
not in the tree.

| # | What fails | The master | Client B heard nothing for | Sockets closed | Keys B lacked at the end |
|---|---|---|---|---|---|
| 1 | Nothing: `SENTINEL FAILOVER` | moved | 2.1 s | none | 0 |
| 2 | The primary is killed | moved | 4.7 s | none | 0 |
| 2 | The same, `down-after-milliseconds` 10 s | moved | 12.9 s | none | 0 |
| 3 | The primary is stopped: its connections stay open | moved | 5.2 s | none | 0 |
| 3 | The same, `down-after-milliseconds` 10 s | moved | 13.3 s | none | 0 |
| 4 | The primary and the sentinel that yhub listens to are stopped, for 93 s | moved, and yhub did not follow | 95 s | both, with 1013 | 0 |
| 4 | The same for 43 s, with the sentinel ping of §6.4 (two runs) | moved | 11.7 s and 12.6 s | none | 0 |
| 5 | The primary restarts within 0.3 s | stayed | 2.0 s | none | 0 |
| 6 | Only the pub/sub connections are cut | stayed | 0.1 s | none | 0 |

"Lacked at the end" was counted 10 s after the last write, and again after both clients had
connected anew. It was 0 both times in every run.

What the runs show:

- **Writes wait, they do not fail** (1, 2, 3, 5). While there is no master, node-redis holds a
  command back and sends it once a master is ready. No websocket was closed, and the pause was
  the sentinels' detection time plus about 3 s.
- **node-redis follows the sentinels within milliseconds.** In every run that moved the master
  it reported `reconnecting`, `topology-change` and `ready` within about 50 ms of each other. yhub
  marked every document dirty at the first sign and ended the silence with the next answered
  round, at most 5 s later. The silence it then measured was 5 s to 15 s, far below the 60 s
  lifetime.
- **A stopped primary is left** (3), unlike on a cluster (§8.7). The sentinels promote the
  replica, and node-redis drops the connections to the old master when it hears of it.
- **A master connection that breaks is seen** (2, 5). node-redis reported `client-error` 0.6 s
  and 1.0 s after the injection, which is the sign that §6.4 adds for a reconnect to the same
  master. In run 5 there was no failover, and that event was the only sign.
- **A stopped sentinel can hide the failover** (4). The other two sentinels promoted the replica
  within seconds. The three yhub processes heard nothing: node-redis listens to one sentinel,
  and that one was stopped too. They stayed on the old primary for the whole 93 s and followed
  1.5 s after both processes ran again. yhub had started a silence at the first unanswered
  round, measured 95 s and closed both sockets with 1013, as §6.1 asks. The clients connected
  again and held every key.
  - **node-redis's periodic scan did not help:** with `scanInterval` at 5 s the run went the
    same way. I did not look into why.
  - **A ping with a socket timeout on the sentinel connection did help:** with
    `sentinelClientOptions: { pingInterval: 1000, socket: { socketTimeout: 3000 } }` node-redis
    reported the sentinel as failed after 4.5 s, asked another one, and the processes were on
    the new master after 5.6 s to 11.6 s. Client B heard nothing for 11.7 s, and no socket was
    closed.
  - **yhub sets both by default since** (§6.4). A second run, with those defaults, went the
    same way: the sentinel was reported as failed after 4.4 s, the processes were on the new
    master after 6.5 s to 12.5 s, client B heard nothing for 12.6 s, and no socket was closed.
    In both runs two of the three processes asked the stopped sentinel again on the way and
    waited 3 s for it each time. That is the difference between 6 s and 12 s.
  - **Not run:** a sentinel whose host is gone, so that a new connection to it gets no answer
    at all. Stopping a process keeps its port open.
- **A cut pub/sub connection is not seen** (6). node-redis reported one `error` event without a
  kind per server, and yhub no sign. With a write every 100 ms the next notification brought
  what was missed.
  - **How often a write is missed:** in a second probe the pub/sub connections were cut 200
    times, each time with one write of client A within 4 ms. In 41 of the 200 rounds client B did
    not have that write 400 ms later. After one more write to the document it had it in all 41.
    yhub reported nothing in any round.
- **No storm of lookups.** The proposal's worry was that node-redis asks a sentinel again and
  again while commands wait. The three sentinels together accepted 44 connections in the 45 s
  of the longest run with a dead master, the probe's own included, and the process that held
  all three hubs and both clients used 1.8 s of CPU in that time.

**How far the replica is behind (2026-12-02, one run, the same container).** A second probe
without yhub: one script adds an entry to a stream and publishes its id, as `addMessage` does. A
subscriber on the master reads that entry from the replica as soon as the notification arrives.

| Entries | Beside it | Rounds | The replica did not have the entry |
|---|---|---|---|
| 100 B | nothing | 5,000 | 0 |
| 1 MB | nothing | 300 | 0 |
| 100 B | 8 writers of 256 KB values | 3,000 | 2, both there within 0.7 ms |

- **The replica's acknowledgement** (`WAIT 1`) added 0.1 ms to the median round trip of a 100 B
  write and 0.2 ms to that of a 1 MB write. The slowest of 300 such 1 MB writes took 42 ms.
- **Primary and replica share one host here,** so no network lies between them. With one, the
  replica is behind by at least the network's delay. Redis promises no upper limit.
- **yhub itself did not run with replica reads** (§6.4).

**The test suite** ran against a primary, a replica and three sentinels (`npm run
test:sentinel`, §12).

## 9. Costs and limits

- **More structure.** Each document has three structures instead of one, each org has a queue, and
  there are two new global keys. Pub/sub and more Lua come on top.
- **More commands at small scale** (§8.1).
- **More work in Redis for presence and for a join** (§8.8): about twice the Redis CPU per
  presence update, ten commands instead of one when a document is opened, and two instead of
  one for a further joiner of an open document.
- **A burst is one batch** (§6, §8.8). What is written into a document within a short interval is
  merged in one call on the server's main thread and sent as one frame to each subscriber. A
  burst of B bytes into a document with N subscribers on a server puts up to N × B into its send
  buffers at once. `maxBackpressure` bounds that per socket, and nothing bounds the batch.
- **An org step is three calls in sequence:** the pick, the visit and the write. Today one call
  claims tasks of every document. A worker fills its slots one org at a time. A visit scans
  the org's pending list once, so its cost grows with the org's in-flight tasks (§8.4). A drained
  org costs one more visit and an `EXISTS` (§5.5).
- **Visits that claim nothing.** A picked org stays due. When no other org is due, workers that
  pick within the same few ms visit it together, and all but one claim nothing. The random wait
  keeps that rare (§8.5). An early score costs one such visit too: after a stall between pick and
  visit, or after a late write (§5.4).
- **The cleanup** reads every key of every primary once per pass, at about 180 ns of Redis time
  per key (§8.4). Its pace follows the workers:
  - With few workers a pass is slow: 2.8 hours per million keys, with 10 workers that are idle or
    full (§5.6).
  - Under load it runs more often than it has to: about 2 % of a core at 10,000 org steps per
    second.
- **A subscriber that fell behind costs a reconnect** for every client that its server holds on
  the document (§6.1). After a pub/sub silence longer than `minMessageLifetime` that is every
  client of the server at once, as when the server restarts:
  - `@y/websocket` connects again 200 ms after the close, without a random part.
  - If `computePool.maxQueue` is set, a full compute queue turns a client away with 1013. That
    client then waits longer before each further attempt, up to 2.5 s.
- **The stream of a hard-deleted document lives longer** (§5.5): until its last message is
  `minMessageLifetime` old, plus up to one `taskDebounce`. Today the first task removes it.
- **After a crash, tasks can wait for the cleanup** (§5.6): up to two passes.
- **A dead worker's tasks are claimed later:** within 2 × `taskDebounce` of their last renewal,
  instead of `taskDebounce` plus a wait (§5.7).
- **One slot per org.** The largest org is capped at one shard, which is fine for many orgs of
  similar size. A hot document is unchanged: messages × subscribers lives in the server.
- **The `{orgs}` slot is shared by every worker.** It gets:
  - one pick and one write per org step,
  - one `ZADD NX` per marked org in every flush,
  - one `ZREM` per org whose queue drains,
  - the cleanup's read and commit, once per 100 iterations of a worker,
  - the existing flush.
- **Cluster failover.** Replication is asynchronous, so a failover can lose a node's last writes:
  - On the `{orgs}` node, a lost listing leaves an org's tasks unvisited until the org is written
    again or the cleanup lists it (§5.6). Lost removals and lost score writes only cause extra
    visits. A lost cursor repeats a part of the pass.
  - On an org's node, a lost queue deletion brings back the queue of an org that the index already
    dropped. The cleanup lists the org, and a visit runs what the queue holds once more.
    Compaction is idempotent, so that is harmless.
  - Also on an org's node, lost stream entries leave a promise that no pull reaches. The server
    closes the document's sockets (§6.1), and the clients that hold the updates send them again
    when they sync. Content that a server had pulled before the failover keeps its promise, but
    a pull from the known clock does not test it. The server notices the loss once a subscriber
    joins below that content (§6.1). Until then the content comes back when one of the clients
    that hold it syncs again.
  - A new primary keeps the times that the old one stamped. If its clock differs, those times are
    off by the difference until they are written again. On the `{orgs}` node an org is then due
    early or late, and on an org's node a task's idle time is too long or too short.
  - Until a process has the new slot map, its calls to the shard wait or fail (§8.7). A failed
    write closes its socket with 1011. With node-redis 6.4.0 that lasted 5.4 s at a node timeout
    of 2 s, and 26.8 s at the default of 15 s.
  - While a shard has no primary, the other shards refuse commands too, unless the cluster runs
    with `cluster-require-full-coverage no`.
  - A process that is connected keeps trying to reach a node that stays unreachable (since
    2026-12-02). Before, yhub's reconnect strategy ended the process after 1,000 attempts, as
    it does on a single node. That is about 43 minutes of refused connections, and it also
    stopped the process for the shards that worked. node-redis gives the strategy to the client
    of every node, and a node that is down and still listed keeps its client. With the limit
    lowered to 40 attempts, yhub's client lost a shard's primary and replica, went on writing
    to the other two shards, and wrote to that shard again when its primary was back (one run).
    The code before it exited after 8 s.
  - A process that is not connected yet still exits after 1,000 attempts: it works on no shard
    (§11.3, the client that connects while a primary is down).
  - A primary whose host or network fails closes no connection, and the client does not leave
    it (§11.3). Its shard is out of reach for the process until the node answers again or the
    operating system gives the connections up. By the kernel's defaults I expect that to take
    12 to 15 minutes on Linux. I have not measured it.
- **Sentinel failover** (§8.9). What a cluster failover loses on one node, a sentinel failover
  loses on the only one: listings, queue deletions and stream entries, each with the repair
  named above. Beyond that:
  - Writes wait while there is no master and go on once a replica is promoted. In the runs that
    took the sentinels' `down-after-milliseconds` plus about 3 s, and no socket was closed.
  - node-redis learns of a new master from one sentinel. If that sentinel stops answering
    together with the master, the client leaves it because yhub pings the sentinel connections
    (§6.4): the processes were on the new master 6 s to 13 s after the stop, and no socket was
    closed. Without the ping they stayed on the old master until it answered again, and then
    closed their sockets (§8.9, run 4). A sentinel whose host is gone, so that a new connection
    to it gets no answer, was not run.
  - A master that restarts without persistence comes back empty, and its replicas copy the
    empty state before the sentinels notice. That is Redis's own warning for replication. yhub
    does not see it: the streams are gone, and a pull of a document ends below a promised clock
    only if a notification promised one, or once a subscriber joins below content that the
    server read (§6.1).
- **With sentinels a command can run twice.** node-redis's sentinel client sends a command again
  when its connection dropped before the answer, or when the node answered `READONLY`, up to 16
  times. I went through every write of `src/redis/` and `src/stream.js` for a second run:
  - `addMessage` appends the message a second time. A Yjs update that is applied twice changes
    nothing, the second entry adds no attribution (`getDoc` leaves out content it has merged),
    and a prune, a tombstone and an auth check can repeat.
  - The awareness write accepts a clock once, and a removal acts only on a state that is not
    removed yet. A second run writes and publishes nothing.
  - `trimMessages` acts only if its `XACK` acknowledged the task, so a second run does nothing.
    The same holds for the compaction toggles, the score write, the unlisting, the listing, the
    cleanup commit with its compare, the lease renewal, `XACK` with `XDEL`, and the cache.
  - The flush stamps an org again only if its clock went up. `pickOrg` picks the next org, and
    the first one stays due. A visit claims further tasks, and the ones of the lost answer are
    claimed again after `taskDebounce`, as after a worker that died.
  - `unquarantine` puts the messages back twice, which is the first bullet again.
  - `quarantine` moves the stream with `RENAMENX` (since 2026-12-02). A second run finds the
    quarantine key, leaves it, and adds a second placeholder to the live stream, which every
    reader skips. With `RENAME` the second run moved the placeholder over the quarantined
    stream: it was the one write that a second run broke (`testQuarantineSentTwice`).
- **With sentinels a notification can be lost without a report** when the pub/sub connection
  breaks alone (§6.4, §11.3). The document's next write brings it.
- **Reading from replicas is a known issue** (§6.4). It is off unless
  `sentinelOptions.replicaPoolSize` is set, and yhub then warns. A replica that is behind an
  announced clock costs the document's clients a reconnect. One that is behind at a pull
  without a notification makes them miss the entry until the document's next write. Supporting
  replica reads needs a solution for both.
- **Every org needs the `{orgs}` shard.** While it has no primary, no org is listed and no worker
  picks one, so no document is compacted, on any shard. With `cluster-require-full-coverage no`,
  documents on the other shards are still written and read meanwhile, and their streams grow
  until it is back.
- **Resharding the classic way fails some writes** (§8.7): 0.2 % of the writes to the slots that
  moved, in one run. Valkey 9's `CLUSTER MIGRATESLOTS` failed none.
- **Load after a Redis failover.** Every server pulls every subscribed document again at once. The
  drain loop bounds how many pulls run in parallel. If pub/sub was silent for longer than
  `minMessageLifetime`, every server closes its sockets instead, and all their clients sync
  again at once (§6.1). On a cluster that is every socket of the server, whichever shard was
  silent (§6.3).
- **Compatibility.** Integrators who wrap `stream.addMessage` break, and so do rolling upgrades
  (hence stop-the-world).
- **Global reads become per org or a scan:** `getPendingTasksSize`, `getActiveStreams` and
  `getDisabledCompactionDocRefs`. Only tests call them.

What goes away:
- the global `<p>:worker` stream and `<p>:compaction_disabled` set,
- `_runSub` and its `XREAD` loop,
- `awareness:v1` on the stream, `mergeAwarenessUpdates` and `awarenessLastClock`.

## 10. Steps

Everything ships in one release, with one migration run during the stop-the-world window. The steps
are the order of implementation. All of them are implemented (§12), except for the evaluation
of §6.3, which waits for node-redis.

1. **Keys.**
   - Add the `{<org>}` tags and the `room` → `doc` rename, and pass every key through `KEYS`.
   - Add `$org`, the schema for an org name, to every schema that carries one (§2).
   - Add a `bin` migration that re-keys streams, quarantines and per-org disabled sets, deletes
     `awareness:v1` entries and drops the cache. A stream that held only presence is deleted, and
     its member leaves `doc_updated`. The run ends by deleting the queue of 0.11 and writing the
     layout version (§2), unless it could not migrate a key.
   - The global queue and the `XREAD` loop still work at this point, on a single node.
2. **Task queues.**
   - Per-org queues, `next_task_id`, the listing in the flush, the worker loop with the pick, the
     visit, the write and the second look, and the cleanup.
   - The migration builds the per-org queues and lists every org that has tasks.
3. **Notifications and `DocSubscriptions`.** Publish in the write scripts, replace `_runSub`, and
   add the ping and the two checks for a subscriber that fell behind (§6.1). `_runTask` trims a
   hard-deleted document with `minMessageLifetime` (§5.5), and `testHardDeleteClearsStream` no
   longer asserts a drain in one pass.
4. **Awareness structures.** The scripts, `userid`, REST and agents. Remove `awareness:v1` from the
   stream.
5. **Cluster.**
   - Raise `redis` to the newest 6.x. The suite passes on 6.4.0 today, and the type check
     needs 14 null checks (§8.7), so this can also go first.
   - A `redis.cluster` option using `createCluster`.
   - Scans per primary: active streams, quarantine listing, cache deletion and the test-only
     reads. 6.4.0 has `cluster.scanIterator` for them.
   - The cleanup's turn over the primaries, with one cursor for each (§5.6).
   - `_runTask` awaits `writeOrgsUpdated` before it trims. Today it only sends that write first,
     and one connection keeps the order. On a cluster the two calls go to different nodes.
   - `getTime` reads the clock of the document's node. Without a key, any node answers (§8.7).
   - `DocSubscriptions` subscribes through the cluster client and treats the server as a whole
     there (§6.3).
   - Once node-redis has the first two fixes of §11.3, evaluate whether §6.3 can go.
   - DEPLOYMENT.md gets a section on clusters. It recommends
     `cluster-require-full-coverage no`, so that a shard without a primary does not stop the
     others (§9). It says that a classic reshard fails some writes with `TRYAGAIN`, and names
     `CLUSTER MIGRATESLOTS`.
   - A three-node Valkey compose profile, with the test suite run against it. The Redis calls of
     the plan ran on a cluster (§8.7). yhub itself runs on one only at this step.
6. **Stamps in `updateOrgsScript`** (§5.8). Each org gets its own stamp, so `limit` becomes
   exact. The `GET /updated/v1` cursor becomes `ms-seq`, and a plain ms is still read as `ms-0`.
   The migration rewrites the stamps that exist.

## 11. Open questions and risks

### 11.1 Questions

No question is open. The answers of every round are in "Already decided in review" at the top.

### 11.2 Risks to check

1. **Failover losses are recovered only where a server notices them** (§6.1, §9). A server that
   holds a promise that no pull reaches closes the document's sockets, and the clients send the
   lost updates again. Updates that every server had pulled before the failover are noticed
   only once a subscriber joins below them, on a server that read them (§6.1). Until then they
   stay with the clients that hold them until one of those clients syncs again.
2. **What the model check leaves out** (§8.3):
   - the compaction toggles and failover are not modeled,
   - `SCAN` is one look at the queue,
   - the scores are not modeled. §5.4 argues that every written score is safe, and §8.5 audits
     it,
   - the timing bounds of §5.7 are argued and simulated (§8.5), not checked.
3. **Cluster: what ran and what did not** (§8.7). yhub ran on local Valkey 9.1.2 clusters: its
   test suite, and two servers and a worker across a failover, a slot move, a killed primary and
   a stopped one. The rule of §6.3 closed every socket after the stopped primary, as planned.
   What did not run:
   - a classic reshard and a lost failover write with yhub itself (§8.7 has both with
     prototypes),
   - Redis instead of Valkey, a managed service, and nodes on different hosts,
   - clock skew between nodes, which is simulated only (§8.5),
   - more than one run of each event.
4. **Slower bursts on small servers** (§8.1). Below about 1,000–2,000 open docs per server, a
   burst takes longer than today: 10.9 ms against 5.4 ms at 1,000 docs.
5. **Client-visible awareness changes** (§4.2, §4.3). `userid` overwrites a client's own value,
   and a state that is not a JSON object is replaced by an empty object. Editor bindings and
   `setLocalStateField` always produce objects, so only custom clients are affected.
6. **After a crash, tasks wait for the cleanup** (§5.6). The updates of those documents stay
   readable in Redis, but they are compacted up to two passes late. A pass takes 2.8 hours per
   million keys with 10 workers that are idle or full. A lost org-updated mark is repaired
   equally late, so `GET /updated/v1` lists that org's change only then.
7. **A dead worker's tasks are claimed later** (§5.7): within 2 × `taskDebounce` of their last
   renewal, instead of `taskDebounce` plus a wait.
8. **Fairness under overload** (§5.4). One visit can still fill all of a worker's free slots from
   a single org. Between visits, orgs are served oldest task first.
9. **Visit cost** (§8.4). The scan costs up to 1.5 × an `XAUTOCLAIM` loop, growing with the org's
   tasks in progress: 21 µs against 15 µs at 50.
10. **Visits that claim nothing** (§5.4, §8.5). A picked org stays due. When no other org is due,
    workers that pick within the same few ms visit it together. The random wait keeps that rare.
    Holding a picked org for one wait would rule it out, at the price of delaying an org behind a
    picker that stalls.
11. **Clocks** (§5.7, §9). The loop no longer needs two nodes to agree on the time. Two effects
    remain. An org whose node is ahead is listed up to one flush interval late. And after a
    failover, a new primary whose clock differs reads the old one's times as earlier or later
    than they were.
12. **A queue entry that no consumer owns** keeps its org listed, and visited every
    `taskDebounce`, for as long as it exists. No script produces one, only an `XADD` by hand. One
    `XREADGROUP … >` in the visit would adopt such entries. The plan leaves that out.
13. **The cleanup under load** (§8.4). A batch is 1,000 keys, however busy the workers are. At
    10,000 org steps per second the scans use about 2 % of a core. With many small orgs, one
    commit runs for up to 0.4 ms on the `{orgs}` node.
14. **A reconnect instead of a repair** (§6.1, §9). Every client of a document whose server fell
    behind reconnects. After a pub/sub silence longer than `minMessageLifetime` it is every
    client of the server at once, also on documents that did not change. After an outage of a
    Redis node of that length, it is every client of every server that saw it (§6.3).
    Nothing spreads the reconnects: `@y/websocket` comes back 200 ms after the close.
15. **A slow join can miss entries, as today.** If more than `minMessageLifetime` passes between
    a join's stream read and its subscription, entries can be trimmed unseen. The join's compute
    step would have to take that long. §6.1 does not cover it. Its comparison would, with the
    join's read as the start.

### 11.3 Upstream: node-redis

Three things that the plan needs from the cluster client and one that it needs from the
sentinel client, and that 6.4.0, the newest release, does not do. §8.7 and §8.9 have the runs.
The first two are not reported upstream yet, as far as a search of its issues shows (last on
2026-12-01). For the fourth I have not searched. Drafts of the three reports are in
`todo/redis-issue-1.md`, `todo/redis-issue-2.md` and `todo/redis-issue-3.md`.

1. **A primary that stops answering is not left.** The client reads the slot map again after
   `MOVED` or `ASK`, and after a connection kept reconnecting. A node whose host or network
   fails sends no reset. Its connections stay open, nothing reconnects, and commands to its
   shard wait. The client's own options do not change that (§8.7), and no public call reads
   the slot map on demand.
   - **Effect on the plan:** the shard stays out of reach for a process until the node answers
     again or the operating system gives the connections up, although the cluster fails over
     within seconds. A worker's task on that shard does not finish. The shard's subscriptions
     hear nothing, and only the ping of §6.3 notices it.
   - **What would fix it:** the client leaves a node that does not answer, for example when
     its `pingInterval` ping or a command with `rejectInFlight` runs into its timeout. A public
     call that reads the slot map again would let yhub do it.
   - **Checked again on Redis 8.12.0** (2026-12-01, node-redis 6.4.0 alone, one run each). A
     client that sent a `SET` every 100 ms had 300 of them waiting after a stop of 30 s, while
     another client was served by the new primary 10 s after the stop. `pingInterval` with
     `socketTimeout` changed nothing: the client's own writes count as activity on the socket. A
     call of the private `_slots.rediscover()` brought the shard back at once. An idle client
     with those two options did get the socket timeout, and every later command to the shard
     then failed with "The client is closed", also after the node was back. That last part is
     reported and open:
     [#3674](https://github.com/redis/node-redis/issues/3674).
2. **No event when a sharded subscription has moved.** The client subscribes again by itself
   after a slot moved, after a node became a replica, and after it read the slot map again. It
   emits nothing once the new subscription is in place, so an application cannot know when to
   read what was published in between.
   - **Effect on the plan:** §6.3 sees a move only when it opens a connection. A notification
     that is lost while a subscription moves onto a connection that already exists is not
     pulled. The update reaches the server's clients with the document's next notification. If
     the worker trims the entries before that, those clients miss them until they sync again,
     and §6.1 does not see it.
   - **How often:** no notification of 32,596 was lost across a `CLUSTER FAILOVER` and two
     `CLUSTER MIGRATESLOTS`. After a stopped primary was resumed, 122 of 359 were. That move
     opened a connection, so §6.3 covers it.
   - **What would fix it:** an event of the cluster client once the listeners are subscribed
     again, with their channels.
   - **Checked again on Redis 8.12.0** (2026-12-01, node-redis 6.4.0 alone, one run each). A
     slot moved atomically (`CLUSTER MIGRATION IMPORT`) while a publisher talked to the new
     owner directly. The new owner accepted 530 messages over 111 ms before the subscriber
     heard the first one, and the cluster client emitted no event. When the move had to open a
     pub/sub connection, `node-ready` came 1 ms before the first message, after 207 unheard
     ones.
3. **A client that connects while a primary is down never becomes ready.** This one is
   reported: [redis/node-redis#3592](https://github.com/redis/node-redis/issues/3592). It was
   closed as completed on 2026-11-25, two days after 6.4.0, so no release has the fix yet.
   `connect()` stays pending, also after the cluster has failed over, and every command fails
   with "The client is offline", for the shards that are up too. On 6.4.0 it was still pending
   20 s after the kill, long after the failover.
   - **Effect on the plan:** a server or worker that starts during a failover does not come
     up. yhub's reconnect strategy ends the process after 1,000 attempts, and its supervisor
     has to start it again. This is why the strategy has no end only for a cluster client that
     is connected (§9).
   - **Checked again on 2026-12-02** (node-redis 6.4.0, one run each). After the failover the
     client still listed the dead primary and still called the reconnect strategy for it, 78
     times in 30 s. When a shard had lost its primary and its replica and the primary came
     back at its address, `connect()` resolved at once.

4. **The sentinel client's pub/sub connection cannot be watched.** It keeps one connection for
   its subscriptions. When that connection breaks while the master stays the same, the client
   opens it again and subscribes again, and reports only an `error` event without a kind. No
   event follows once the subscriptions are in place, and the connection is private, so an
   application can neither ping it nor listen to its `ready`. The type of `client-error`
   declares a kind `PUBSUBPROXY` that nothing emits.
   - **Effect on the plan:** §6.4 pings the master through the command connection instead and
     does not see a pub/sub connection that breaks alone. A notification that is lost then is
     not pulled, as in item 2.
   - **How often:** with node-redis alone on Redis 8.12.0 (2026-12-02), `CLIENT KILL TYPE pubsub`
     lost 1 or 2 of about 1,390 messages that were published one per millisecond, in each of
     six runs. §8.9 has the same cut under yhub.
   - **What would fix it:** a `client-error` of the kind `PUBSUBPROXY` and an event once every
     listener is subscribed again, or a way to reach the connection.

**§6.3 exists because of the first two, and §6.4 because of the fourth.** Once node-redis has
the fixes, we evaluate whether both can go: a client that leaves a dead primary and reports a
moved or restored subscription may make the ping on its connections and the server-wide rule
unnecessary.

More that is worth knowing:
- **`TRYAGAIN` is not retried,** unlike `MOVED` and `ASK` (§8.7). The plan lives with it.
- **The 5.x line still loses sharded subscriptions** (5.12.4). The fix is in 6.3.0 and later.
- **A related report was closed as intended behavior** on 2026-11-24:
  [#3665](https://github.com/redis/node-redis/issues/3665), a `connect()` that never settles
  when a server accepts the connection and does not reply. So the first issue may be read the
  same way upstream.
- **An older open report asks for a refresh of the slot map on a schedule:**
  [#2806](https://github.com/redis/node-redis/issues/2806).

## 12. Implementation

All six steps of §10 are in the working tree, not released. The modules:

| Module | Holds |
|---|---|
| `src/redis/keys.js` | The key layout of §2: every key and channel name, and the doc member |
| `src/redis/clock.js` | Arithmetic on stream ids |
| `src/redis/client.js` | The only module that knows `redis.mode`. It builds a `RedisInstance` for the mode: the client, its `primaries()` and the transport of its subscriptions. It asks for RESP3 and takes the urls apart for a cluster and for sentinels: each names a node or a sentinel to ask first |
| `src/redis/global.js` | Every call on the `{orgs}` slot: the flush with its listing (§5.3) and its learn stamps (§5.8), the pick, the score write, the unlisting, the cleanup's cursor and commit |
| `src/redis/org-tasks.js` | Every call on one org's queue: the visit, the renewal, the discard, the scan for queues, and the Lua that enqueues a task |
| `src/redis/awareness.js` | The awareness scripts and their encoding (§4.2 to §4.4) |
| `src/redis/pubsub.js` | The pub/sub transport for a single node (§6.2) |
| `src/redis/pubsub-managed.js` | The transport for a client that owns its subscriptions: a cluster (§6.3) and sentinels (§6.4). The file that can go with those sections |
| `src/redis/subscriptions.js` | `DocSubscriptions` (§6, §6.1). It issues no Redis call: the transport and the pull are handed to it |
| `src/redis/migrate.js` | The migration, run by `bin/migrate-redis.js` |
| `src/stream.js` | `yhub.stream`, and the document stream with its write and trim scripts |
| `src/worker.js` | The worker loop: the org step, the cleanup batch, the lease renewal, `runTask` |

Three rules keep it readable against this plan:
- **One atomic call per function, grouped by slot.** `global.js` and `org-tasks.js` each hold
  calls on one slot. Calls on two slots follow each other only in `worker.js`: the org step
  (pick, visit, write or unlisting with its second look) and the cleanup batch. These are the
  steps that the model check of §8.3 interleaves.
- **No key name and no Lua outside `src/redis/` and `src/stream.js`.** Each module owns the Lua
  for its keys, and no script builds a key: every key arrives through `KEYS`.
- **A transport reports losses.** Both pub/sub transports tell `DocSubscriptions` the same two
  things: a sign of trouble, and that the subscriptions are in place again, with the time since
  which notifications may be unheard. `DocSubscriptions` does not know which transport it has.
- **One class per mode.** `RedisInstance` holds what differs between a single node, a cluster
  and sentinels: how the client is built, where the primaries are, which transport carries the
  subscriptions, and how a replaced command connection is reported. `stream.redis` stays the
  node-redis client, and `stream.instance` is the instance. Before, the mode showed in five
  places, and a third mode would have made each a three-way branch.

| | Single node | Cluster | Sentinels |
|---|---|---|---|
| Client | `createClient` | `createCluster` | `createSentinel` |
| `primaries()` | the node | the masters | the node: the current master |
| Subscriptions | a connection of its own, with a ping (§6.2) | the cluster client's (§6.3) | the sentinel client's (§6.4) |
| The command path was replaced | its `ready` is a sign of trouble: pull all | a sign of trouble | a sign of trouble |

What the code decides beyond the sections above:
- **One run per document** instead of one drain loop (§6). A loop that waits for a batch of
  pulls moves on when the slowest one returns, and a pull to a primary that stopped answering
  does not fail, it waits (§11.3). A run is the only caller of the transport for its document.
  So a join, a leave and the answers of Redis cannot overtake each other, a document is never
  pulled twice at once, and a shard that does not answer holds up only its own documents. A run
  that fails stops and is not repeated by itself.
- **Cursors per subscriber.** A pull that started at a clock serves the subscribers at or above
  it. A subscriber that joined below it meanwhile is served by the next pull.
- **A silence ends only with a pull that started after the subscriptions were restored.** A pull
  that was on its way before does not end it.
- **`runTask` fails when the write of the org's last change fails** (§10 step 5), and the task is
  claimed again. Before, that write was sent without waiting and a failure was only logged.
- **A task's payload** is the doc member, and the decoder is strict, so an entry that does not
  decode is still discarded (§5.5).
- **The renewal** sends one call per org and waits for none of them, so a shard that does not
  answer delays no other org's leases. `NOGROUP` means that the queue is gone.
- **A stop** takes effect at the start of an iteration and before tasks are started, never
  between the calls of an org step.
- **`getTime(org)`** takes the org whose node it reads.

Tests:
- `npm test`: 243 tests on a single node, of which 4 are skipped: 3 need sentinels and 1 a
  cluster.
  The whole suite last ran on 2026-12-02, on Valkey 9.1.2, with everything that was decided
  that day. On 2026-11-25, before step 6, it also passed on the floor of this plan: Valkey
  7.2.16 and Redis 7.0.15.
- `npm run test:cluster`: the same suite against three primaries (§8.7), and a second entry in
  the CI matrix. 237 tests pass, and 6 are skipped: 3 test what only a single node has, and 3
  need sentinels. It last ran on 2026-12-02 too.
- `npm run test:sentinel`: the same suite against a primary, a replica and three sentinels
  (§8.9), and a third entry in the CI matrix. 239 tests pass, and 4 are skipped: the 3 for a
  single node and the one for a cluster. It last ran on 2026-12-02. The CI workflow itself has
  not run with any of its three entries: nothing of this is pushed.
- **The suite's lifetime and ping.** It keeps `minMessageLifetime` at 3 s, and its hubs set
  `stream.pingInterval` to 750 ms, which the stream reads when it opens its first subscription.
  Production code has no such setting. A lifetime of 20 s was tried first: every test waits
  until the streams of the test before it are trimmed, so nearly every test then took 21 s, and
  the suite was heading for about 50 minutes instead of 10.
- **What stays at the edge with 3 s:** one test syncs 100 large documents and keeps the server's
  event loop busy for two to three seconds. A ping then counts as unanswered although its
  answer is waiting in the socket, the silence comes to more than 2 s, and a pull that returns
  after the third second closes its document's sockets. The clients reconnect and the test
  passes. In the two full runs of 2026-12-01 that closed 27 sockets on a single node and 93 on
  the cluster, in those of 2026-12-02 none and 2. Earlier runs had the same unanswered pings
  and no close. A lifetime of 5 s to 6 s in the suite would leave room, for about 2 s more per
  test.
  - **The runs of 2026-12-02 after Sentinel support:** no socket on a single node, 73 on the
    cluster and 201 with sentinels. With sentinels the same test closed its 100 sockets twice,
    and one socket was closed in the failover test: a failover is silent for four of the
    suite's pings, which is its lifetime of 3 s to the millisecond.
  - **The last runs of 2026-12-02,** with `RENAMENX` and the sentinel ping: none, 1 and 100.
    With sentinels the test closed 97 of its sockets, the failover test 2 and another large
    test 1. node-redis reported no socket timeout on a sentinel connection in that run.
  - That the test closes more with sentinels in both rounds fits §6.4, where the ping waits
    behind the test's commands. I did not isolate it.
- **RESP2, once.** With `RESP: 2` in place of 3 in `redis/client.js`, the suite passed on a
  single node on 2026-12-02, without the test of the RESP3 check. The cluster and the
  sentinels did not run on RESP2.
- `tests/subscriptions.tests.js` drives `DocSubscriptions` with a fake transport and a fake pull:
  a lost notification, a restore within and past the limit, a late pull, a promise that no pull
  reaches, a join at, above and below the known clocks, a join below a trimmed auth check and
  below lost content, a join during a pull and after a late pull closed the document, and a pull
  that never returns while another document goes on.
- `tests/cluster.tests.js` spreads 12 orgs over every primary, and starts a hub with a list of
  urls of which the first two name nothing that answers.
- `tests/sentinel.tests.js` has the sentinels promote the replica twice: under two clients on two
  servers, and before a cleanup pass. It also starts a hub with a list of urls of which the first
  names no sentinel. All three skip in the other modes.
- **The nodes of the test cluster and of the sentinel setup ask for a password,** and the
  sentinels for another one. The suite gives the nodes' password in the url. Before 2026-12-02 a
  cluster got the url's user, password and TLS only on the connection that discovers the nodes:
  node-redis uses a root node's options for nothing else. A client built the old way now fails
  against the test cluster ("All the root nodes are unavailable").
- `tests/shutdown.tests.js` starts `bin/yhub.js` against a fake server that knows no `HELLO`, and
  against one that answers it with `NOAUTH` and with `WRONGPASS`: the process names the cause
  and exits with 1 (§6.2).
- `tests/stream.tests.js` drives the transport of §6.3 and §6.4 with a fake client: a sign starts
  one silence at the last answered round, and the first answered round after it ends it.
- `benchmarks/`: the suite ran on 2026-12-01 against 0.11.0 and against the working tree, on a
  single node (§8.8). The suite changed after that comparison: every benchmark runs in an org of
  its own, which is purged when the benchmark is over, the hubs run with the default
  `minMessageLifetime`, and the join storm, the ramp and the flush storm are capped for memory.
  `benchmarks/RESULTS.md` is one run of the working tree with these settings, on the same day
  and machine: 40 benchmarks in 47 minutes, none failed, and none left a key, a row or an object
  behind. That run is older than the join rule of 2026-12-02 (§6), so its joins still include
  the pull that every joiner started.
- **Y3.5 sends small messages since 2026-12-02.** An agent's flush of 10,000 cells goes out as
  500 messages of at most 1 KB instead of one update of 413 KB, as in §8.8. The burst behaves
  the same: with 100 agents each agent received it in two frames, the server peaked at 3.4 and
  4.6 GB, and the event loop stalled for 1.5 and 1.7 s (two runs). With 1,000 cells per flush,
  4 MB in all, the peak was 275 MB and the stall 126 ms (one run). `RESULTS.md` still has the
  earlier form.
- A leak probe (not in the tree) ran eight cycles on one server and one worker: 1,000 clients on
  505 new documents of a new org, with updates and presence, then compaction and trim. The heap
  of the server and of the worker after a forced GC stayed between 26.8 and 29.7 MB, without a
  trend. After each cycle the server held no subscription and no connection, Redis held the org
  indexes and the org's empty queue, every document had one row and four objects, and no object
  was without a row.
- `tests/migrate.tests.js` seeds the 0.11 layout by hand, migrates it and lets a worker compact
  it.
