# YHub Storage Architecture

This document describes the data models, schemas, and storage architecture introduced in the latest version of YHub.

## Overview

YHub uses a dual-storage architecture:
- **PostgreSQL** for persistent document state
- **Redis Streams** for real-time message distribution and task queues

All binary content follows a versioned schema approach, enabling future format migrations without breaking compatibility.

## Goals

- **FAST** lookups of documents and editing traces
- Better integration of collab into existing backends
- Plugin architecture for persistence, task management, custom callbacks on events
- Future compatibility
- infinitely scalable
- In the future: **LOCAL FIRST**, sync all organization documents

---

## Documents

The document is the unit of sharing. Data in the same document is shared, and
the websocket provider subscribes to documents. A document is addressed by a
DocRef: `docRef = { org: string, docid: string, branch: string }`.

In future releases, we could also subscribe to all documents in a whole
organization (for offline sync): `docRef = { org: string }`.

## Binary Content Schemas

All binary data in YHub has an explicit schema with version information. This approach enables:
- Forward compatibility when introducing new encodings
- Safe migrations between schema versions
- Type-safe serialization using lib0's schema-based encoding

### Introduced Schemas

| Schema | Version | Purpose |
|--------|---------|---------|
| `id:ydoc:v1` | v1 | Y.js document asset identifier |
| `id:contentmap:v1` | v1 | Content map asset identifier |
| `id:contentids:v1` | v1 | Content IDs asset identifier |
| `asset:ydoc:v1` | v1 | Binary-encoded Y.js update |
| `asset:contentmap:v1` | v1 | Content map binary data |
| `asset:contentids:v1` | v1 | Content IDs binary data |
| `asset:retrievable:v1` | v1 | Reference to external storage (plugin) |
| `ydoc:update:v1` | v1 | Y.js update message (Redis) |
| `ydoc:tombstone:v1` | v1 | Document deletion notice (Redis) |
| `auth:check:v1` | v1 | Permission re-check directive (Redis) |
| `stream:v1` / `awareness:v1` | v1 | Notification on a document's pub/sub channel (Redis) |
| `version:v1` | v1 | Named version (assembled from a `yhub_ydoc_versions_v1` row) |
| `compact` | current | Document compaction task |

---

## PostgreSQL Table Layout

### Table: `yhub_ydoc_v1`

```sql
CREATE TABLE yhub_ydoc_v1 (
    org             text,
    docid           text,
    branch          text,
    t               text,       -- the last persisted update clock: the redis stream id of the last
                                -- message that changed the document (an update, a prune, or the
                                -- deletion's tombstone) this row persists; presence after it does
                                -- not move it
    created         INT8,       -- the millisecond part of `t` - the document's last-change clock,
                                -- as `GET /updated` reports it
    gcDoc           bytea,      -- Garbage-collected Y.js update
    nongcDoc        bytea,      -- Non-garbage-collected Y.js update
    contentmap      bytea,      -- Content map binary
    contentids      bytea,      -- Content IDs binary
    -- whether the column above holds an `asset:retrievable:v1` pointer or the bytes themselves
    gcDoc_is_reference      boolean NOT NULL DEFAULT true,
    nongcDoc_is_reference   boolean NOT NULL DEFAULT true,
    contentmap_is_reference boolean NOT NULL DEFAULT true,
    contentids_is_reference boolean NOT NULL DEFAULT true,
    PRIMARY KEY     (org, docid, branch, t)
);
-- the updated-documents listing (`GET /updated`) reads an org's rows by `created`
CREATE INDEX yhub_ydoc_v1_updated ON yhub_ydoc_v1 (org, created);
```

The `_is_reference` markers let a reader that only wants the references — the purge — leave inline
blobs in the database instead of reading them out to discard them. Decided **per asset**, since
`PersistencePlugin.store` is called once per asset and may offload some and not others;
`S3PersistenceV1` decides by branch when its `branches` option is an allowlist (by default it
offloads every branch), which is why the saving lands on the branches the allowlist skips.

`DEFAULT true` is what makes adding them a one-statement migration. A row written before the columns
existed reads as "this may be a reference", so it is fetched and checked exactly as it was before —
no backfill, and no third state meaning "unknown". Postgres stores the default in the catalog, so
the `ALTER TABLE ... ADD COLUMN` does not rewrite the table.

### Design Rationale

This simplified table layout provides several advantages:

1. **Persistence Plugin Integration**: Each column stores schema-encoded assets that can be intercepted by persistence plugins (e.g., S3) before storage. When a plugin handles an asset, a `asset:retrievable:v1` reference is stored instead.

2. **Partial Non-GC Document Retrieval**: By storing non-garbage-collected documents (`nongcDoc`) at regular intervals with timestamps, we can query for recent non-GC states without loading years of history. This enables efficient retrieval of document versions with full edit history for recent changes only.

3. **Multiple Versions Per Document**: The composite primary key `(org, docid, branch, t)` allows storing multiple snapshots of each document over time, supporting:
   - Point-in-time recovery
   - Incremental compaction
   - Audit trails

4. **Selective Column Loading**: Queries can request only the columns needed (gc, nongc, contentmap, contentids), avoiding unnecessary data transfer.

### Table: `yhub_ydoc_tombstones_v1`

One record per deleted document — the durable answer to "is this document gone?". Redis cannot hold
that fact: the `ydoc:tombstone:v1` entry that notifies connected clients is trimmed away with the rest
of the stream once it is older than `minMessageLifetime`.

```sql
CREATE TABLE yhub_ydoc_tombstones_v1 (
    org         text,
    docid       text,
    branch      text,
    deleted_at  INT8    NOT NULL, -- unix ms (redis TIME), same clock domain as yhub_ydoc_v1.created
    hard        boolean NOT NULL, -- content erased immediately and irreversibly
    purged_at   INT8,             -- unix ms the content was actually erased; NULL while it still exists
    by          text,             -- authInfo.userid, NULL for internal deletions
    PRIMARY KEY (org, docid, branch)
);
CREATE INDEX yhub_ydoc_tombstones_v1_pending
    ON yhub_ydoc_tombstones_v1 (deleted_at) WHERE purged_at IS NULL;
CREATE INDEX yhub_ydoc_tombstones_v1_updated
    ON yhub_ydoc_tombstones_v1 (org, deleted_at);
```

Keyed by DocRef, like everything else — deletion is per branch. The partial index serves a
retention task asking what still needs purging, and so stays proportional to pending deletions
rather than to every deletion ever. The second one serves the updated-documents listing
(`GET /updated`), which reports a deletion at its `deleted_at` and reads an org's tombstones by
that clock — tombstones are kept forever, so without it every page would read all of them.

`hard` is what the compact worker branches on. The barrier lives in `Persistence.store`'s `INSERT`
itself (`WHERE NOT EXISTS (.. AND d.hard)`), not in a check ahead of it: a compact task spends
seconds to minutes merging between reading a document's state and storing it, and `ON CONFLICT` cannot
catch a late write either, because `t` is a fresh clock on every compaction. Guarding inside the
statement also covers `unsafePersistDoc`, which reaches storage directly. Soft deletions are
deliberately unguarded, so compaction keeps persisting what is already on the stream.

`purged_at` is set only once the erase actually succeeded, which is what makes a crashed purge
resumable and the purge safe to re-run.

### Table: `yhub_ydoc_versions_v1`

Named versions — annotations of points in the history of a document (see
[API.md](./API.md#versions)). Unrelated to the rows of `yhub_ydoc_v1`, which compaction replaces:
a named version is a unix ms point in the attributed history, rendered from the contentmap like any
activity entry.

```sql
CREATE TABLE yhub_ydoc_versions_v1 (
    org         text,
    docid       text,
    branch      text,
    t           INT8,             -- unix ms, the point in the history (an activity `to`)
    name        text    NOT NULL,
    custom      bytea   NOT NULL, -- the client's data, lib0-any encoded
    published   boolean NOT NULL DEFAULT false, -- reserved for future use
    published_at INT8,            -- unix ms (redis TIME) of the publication, NULL while unpublished
    published_by text,
    created_at  INT8    NOT NULL, -- unix ms (redis TIME), same clock domain as deleted_at
    updated_at  INT8    NOT NULL,
    created_by  text,             -- authInfo.userid
    updated_by  text,
    PRIMARY KEY (org, docid, branch, t)
);
```

Every field is a column and the `version:v1` object is assembled from the row, so the server's
fields never share a namespace with the client's data (`custom`), and a later release adds a field
as a column (`ADD COLUMN IF NOT EXISTS`, nullable or with a constant default, so older servers'
`INSERT`s keep working). Reads don't re-validate stored rows against the object schema - a row a
newer release wrote must not fail an older server's activity. The primary key serves the range
scans of the version and activity endpoints. A hard deletion
erases the named versions of the document in `purgeDoc`, and their `INSERT` carries the same
`WHERE NOT EXISTS (.. AND d.hard)` barrier as `Persistence.store`; a soft deletion keeps them for a
restore.

### Schema creation

All tables are created by `bin/init-db.js` (`npm run start:init`), which is the only thing in
y/hub that runs DDL. This is a **manual step**, at setup and again when upgrading to a release that
introduces a table — servers and workers never create tables, so they need no permission to, and a
schema change happens at a moment the operator picked rather than implicitly during a rolling
deploy. Any release that adds a table says so in the changelog.

---

## Assets and AssetIds

### Asset Identifier Structure

Asset IDs uniquely identify stored content and encode enough information for retrieval and caching:

```javascript
// Y.js Document Asset ID
{
  type: 'id:ydoc:v1',
  org: string,      // Organization namespace
  docid: string,    // Document identifier
  branch: string,   // Branch name (e.g., 'main')
  t: string,        // Timestamp clock (e.g., "1704067200000-1")
  gc: boolean       // Whether this is garbage-collected
}

// Content Map Asset ID
{
  type: 'id:contentmap:v1',
  org: string,
  docid: string,
  branch: string,
  t: string
}

// Content IDs Asset ID
{
  type: 'id:contentids:v1',
  org: string,
  docid: string,
  branch: string,
  t: string
}
```

### Asset String Format

Asset IDs are serialized to strings for use as cache keys and storage paths:

```
id:ydoc:v1/{org}/{docid}/{branch}/{gc:0|1}/{timestamp}
id:contentmap:v1/{org}/{docid}/{branch}/{timestamp}
id:contentids:v1/{org}/{docid}/{branch}/{timestamp}
```

### Caching Strategy

The asset ID system enables flexible caching solutions:

- **Cache Keys**: The deterministic string format creates stable cache keys
- **Plugin-Based Caching**: A persistence plugin can implement Redis-backed caching by:
  1. Intercepting `store()` calls to cache assets
  2. Intercepting `retrieve()` calls to check cache before storage
  3. Using asset ID strings as Redis keys
- **TTL-Based Expiration**: Cache entries can use the `created` timestamp for TTL policies
- **Branch-Aware Caching**: Different branches can have different caching policies

Example cache implementation as a persistence plugin:

```javascript
{
  async store(assetId, asset) {
    const key = assetIdToString(assetId)
    await redis.setex(key, TTL, encode(asset))
    return null  // Continue to next plugin
  },

  async retrieve(assetId, assetInfo) {
    const key = assetIdToString(assetId)
    const cached = await redis.get(key)
    return cached ? decode(cached) : null
  }
}
```

---

## Y.js Document Memory Management

### Lazy Loading

The Y.js document (`ydoc`) is rarely loaded into memory. The system is designed to:

1. **Stream Updates Directly**: Updates flow through Redis streams without instantiating Y.js documents
2. **Compact Without Full Load**: Document compaction merges binary updates without creating Y.js instances when possible
3. **Defer Parsing**: Binary updates are stored and forwarded as-is

### Non-GC Documents

The non-garbage-collected document (`nongcDoc`) is **never** loaded into memory during normal operations. It exists solely for:

- Historical retrieval of full edit sequences
- Compliance/audit requirements
- Recovery scenarios

By storing non-GC snapshots at regular intervals, clients needing edit history can retrieve only recent non-GC data rather than the complete document history.

---

## Task Queues (Redis)

### Architecture

The workers' tasks live in one queue per org, and one global index lists the orgs that have tasks
(design: [proposals/document-stream.md](./proposals/document-stream.md) §5). A queue holds one
`compact` task per document with a live stream, and one `presence` task while the org has a
presence index (see [Presence](#presence)).

- **Task queue**: `{prefix}:task:{<org>}`, a Redis stream with the consumer group `worker`. Every
  task is in the group's pending list from the moment it is enqueued: the write hands it to the
  pseudo-consumer `pending`, and a worker takes it over with `XCLAIM`.
- **Task index**: `{prefix}:next_task_id:{orgs}`, a zset: org → the time at which its oldest
  waiting task began to wait. An org is *due* when that time is `taskDebounce` ago.
- **Consumer Name**: UUID per worker instance

### Task Structure

A queue entry is `compact: <docid>:<branch>` (both uri-encoded). A worker reads it as:

```javascript
{
  type: 'compact',
  docRef: {
    org: string,
    docid: string,
    branch: string
  },
  redisClock: string   // the id of the queue entry - unique within the queue of its org
}
```

The presence task of an org is the entry `presence: ""`, read as:

```javascript
{
  type: 'presence',
  org: string,
  redisClock: string
}
```

### Task Lifecycle

1. **Creation**: When a message arrives for a document with no existing stream, the same script adds a `compact` task to the org's queue. The process that wrote lists the org in the task index with its next flush, at most `redis.orgUpdatedFlushInterval` (1 s) later.
2. **Debounce**: A task can be claimed once it idled for `worker.taskDebounce` (default: 120 seconds; 10 seconds in the bundled `bin` config), allowing message batching
3. **Pick and visit**: A worker picks the due org with the lowest score, claims tasks from its queue (as many as it has free slots), and writes the org's score back: the time at which the oldest task that is still waiting began to wait
4. **Processing**: The worker compacts the document and persists it to PostgreSQL, renewing its claim meanwhile
5. **Completion**: Task removed, Redis stream trimmed
6. **Continuation**: If messages remain after trim, a new task is re-queued
7. **Unlisting**: A visit that finds the queue empty deletes it, and the worker removes the org from the index. It then looks at the queue once more and lists the org again if a task arrived in between

A task whose worker died stops being renewed and is claimed by another worker within twice `taskDebounce`.

A `presence` task is debounced, picked and claimed like a `compact` task. The write that creates the org's presence index enqueues it, its run checks who is still connected, and its completion enqueues the successor while the index exists (see [Presence](#presence)). So the queue of an org is not empty while presence lists a connection to it.

The listing and the task are written by separate calls on different slots, so a process that dies between them can leave a task whose org is not listed. A cleanup repairs that: every 100th iteration of a worker scans about 1,000 keys of one Redis node for task queues and lists their orgs (`{prefix}:cleanup:{orgs}` holds the scan cursors). Until then the document's updates stay in its stream, readable but not compacted.

The creation step relies on `EXISTS(liveStream) == 0` as the signal to enqueue, which means there is at most one pending task per live document at any time. Operations that remove the live key (notably `Stream.quarantine`) must leave a NOP entry behind so this invariant is preserved across the operation.

### Use Cases

The task queue triggers actions when document events occur:

- **Document Compaction**: Merge incremental updates into consolidated state
- **Callback URLs**: Notify external services of document changes
- **Custom Handlers**: Extensible event processing

---

## Redis Message Schemas

Messages distributed via Redis Streams follow versioned schemas:

### Update Message (`ydoc:update:v1`)

```javascript
{
  type: 'ydoc:update:v1',
  update: Uint8Array,      // Y.js binary update
  contentmap: Uint8Array   // who inserted and deleted what
}
```

### Tombstone Message (`ydoc:tombstone:v1`)

```javascript
{
  type: 'ydoc:tombstone:v1'   // no payload
}
```

Notifies connected clients that the document was deleted; they are disconnected with close code `4404`.
Payload-free on purpose: clients are kicked identically for hard and soft deletions, and anything
that needs the distinction reads `yhub_ydoc_tombstones_v1`. That also makes it replay-idempotent, so
unlike `auth:check:v1` it survives `unquarantine` re-injection without a special case.

This is a *notification*, never the record — it is trimmed away like any other entry, once it is
older than `minMessageLifetime`, so that every server that follows the document reads it. A hard
deletion clears the stream with `XTRIM MAXLEN 0` rather than `DEL` before adding it: `DEL` would
reset the stream's `last_id`, so the notice could be assigned an id sorting *below* the clock a
subscriber already passed within the same millisecond, and the clients that were writing just now
— the ones that most need to hear it — would never see it. `DEL` would also flip `EXISTS` to 0 and
let the next write enqueue a second compact task beside the pending one, the same invariant the
[quarantine](#quarantine) NOP protects.

### Stream Storage Format

Every key of an org carries the Redis Cluster hash tag `{<org>}` — the braces are part of the key — so all of them live in one slot. The global indexes carry the tag `{orgs}`. `src/redis/keys.js` lists every key.

- **Document Streams**: `{prefix}:doc:{<org>}:{docid}:{branch}` (URL-encoded components)
- **Quarantined Document Streams**: `{prefix}:quarantine:{<org>}:{docid}:{branch}:{qid}` (see [Quarantine](#quarantine))
- **Message Field**: Each message stored with field `m` containing the encoded buffer. Entries whose field is something other than `m` are skipped by every read path (used for NOP markers — see [Quarantine](#quarantine)).
- **Clock Format**: `"{timestamp}-{sequence}"` (e.g., `"1704067200000-5"`)
- **Updated-documents index**: `{prefix}:doc_updated:{<org>}`, a zset of the org's documents with live stream content, scored by the ms of their last change.
- **Updated-orgs index**: `{prefix}:org_last_change:{orgs}`, a hash of every org that ever changed a document → the ms of the stream id of its last content message (`t`), and `{prefix}:org_updated:{orgs}`, a zset with one member `{org}:{t}` per org, scored by when the index learned of that change: its learn stamp, the redis TIME in ms × 1000, or the latest stamp + 1 if that is higher. So every org has a stamp of its own, and stamps strictly increase. Both are kept forever — one entry per org — and start empty: nothing is backfilled from postgres, an org enters with its first change after the upgrade or when the worker compacts one of its documents (with that document's last change). One Lua script (`updateOrgs`) writes them: it raises an org's `t` and swaps the org's member for a restamped one only when `t` went up — it finds the old member through the hash, so neither key may be edited by hand. Each process reports the orgs it wrote to in one call every `redis.orgUpdatedFlushInterval` (1 s); the compact worker reports a document's last change before it trims the stream, which repairs a batch a crashed process lost. `GET /updated/v1` pages the zset with plain redis reads (API.md, "Updated orgs").
- **Documents with compaction off**: `{prefix}:compaction_disabled:{<org>}`, a set.
- **Layout version**: `{prefix}:layout:{orgs}`, a string: the version of this key layout (`2`; the layout of 0.11 was the first and stored none). See [Schema Versioning Strategy](#schema-versioning-strategy).

### Awareness

Awareness is not on the document stream. Redis holds its current state per document, not its history:

- `{prefix}:aw:{<org>}:{docid}:{branch}`, a hash: clientid → `<clock>:<state json>`
- `{prefix}:aw_updated:{<org>}:{docid}:{branch}`, a zset: clientid → the stamp of its last accepted change

A write is accepted by the rule of y-protocols — a higher clock, or the same clock with null over non-null — inside one Lua script, so the echoes that clients send for every remote change they apply end there. Every state is stamped with the `userid` of whoever wrote it (`null` for an anonymous connection); a state that is not a JSON object is stored as an empty object. Both keys expire `outdatedTimeout` (30 s) after the last accepted change. A document with awareness only has no stream and no compaction task.

### Presence

Which users are connected to which documents ([`yhub.getPresence`](./API.md#yhubgetpresenceorg-opts), design: [proposals/presence-index.md](./proposals/presence-index.md)). It follows the websocket, not awareness: the server that holds a websocket of an authenticated user writes it, unless the websocket connected with `presence=false`.

- `{prefix}:presence:{<org>}:{docid}:{branch}`, a zset: `<userid>:<connection id>` → the ms of the connection's last heartbeat. A server renews its connections every 15 s (`outdatedTimeout` / 2), and a connection is present while its heartbeat is newer than `outdatedTimeout` (30 s). The key expires 60 s after its last heartbeat.
- `{prefix}:presence_docs:{<org>}`, a zset: document → the stamp of the last change of its presence, negative if that change left nobody connected. It lists the org's documents with connections, and it is the index of what changed after a cursor. It has no TTL.

The servers write what they know and clean up nothing. While an org has a `presence_docs`, its task queue holds one `presence` task, and a worker runs it every `worker.taskDebounce`: it removes the connections without a heartbeat for 60 s, which a server that died left behind, marks the documents that emptied, and forgets a document `redis.minMessageLifetime` after it emptied. The run that leaves `presence_docs` empty enqueues no successor.

### Message Lifecycle

1. Messages added to document streams via `XADD`. The same script publishes the entry's id on the document's sharded pub/sub channel, `{prefix}:notify:{<org>}:{docid}:{branch}`
2. A server that has the document open pulls the stream up to the announced id (`XREAD` without `BLOCK`) and sends what is new to its clients. Awareness is announced on the same channel and pulled the same way
3. Messages retained for minimum lifetime (default: 1 minute)
4. Trimmed during compaction based on age

Pub/sub delivers at most once. A server that was promised an id it can no longer read, or whose pub/sub connection was down for longer than `minMessageLifetime`, has fallen behind: it closes the document's sockets with `1013`, and the clients sync again.

### Quarantine

Operational recovery path for documents whose updates repeatedly fail to compact. Exposed on the `Stream` instance as `quarantine(docRef)`, `getQuarantineStreams(docRef)`, `getAllQuarantineStreams()`, and `unquarantine(docRef, qid)`.

- **Quarantine key**: `{prefix}:quarantine:{<org>}:{docid}:{branch}:{qid}`. One key per quarantined snapshot; `qid` is a fresh UUID, so repeated quarantines on the same document accumulate rather than overwrite.
- **Invariant preserved**: the org's task queue holds at most one pending task per live document. `quarantine` atomically renames the live stream to a quarantine key and inserts a NOP entry (field `nop`, not `m`) into the now-empty live key. The NOP keeps `EXISTS(live) == 1`, so a subsequent `addMessage` does not enqueue a second compact task alongside the pre-quarantine one. Without the NOP, two tasks for the same document would race the worker into duplicate `persistence.store` calls at the same `lastClock`.
- **Quarantined streams are read-only by convention**: nothing in the system writes to `quarantine:*` keys. `unquarantine` relies on this when it XRANGEs the contents and then DELs the key in a follow-up write — concurrent writers would silently lose data.
- **NOP entries** are ignored by the normal read path (`getMessages` filters on `message.m != null`) and trimmed by the usual `XTRIM MINID` when they age past `minMessageLifetime`.

---

## Persistence Plugins

### Plugin Interface

```typescript
interface PersistencePlugin {
  pluginid: string;

  // Initialize plugin (e.g., create buckets)
  init?(api: Api): Promise<void>;

  // Store asset, return retrievable reference or null to continue chain
  store?(assetId: AssetId, asset: Asset): Promise<RetrievableAsset | null>;

  // Retrieve asset from external storage
  retrieve?(assetId: AssetId, assetInfo: Asset): Promise<Asset | null>;

  // Delete an asset that is no longer referenced - a superseded version during compaction, or
  // every version of a document during `purgeDoc`. Both reach it through
  // `Persistence.deleteReferences`, which drops the referencing row first, so a deletion that is
  // deferred or lost leaks an orphaned object rather than leaving a row pointing at nothing.
  delete?(assetId: AssetId, assetInfo: Asset): Promise<boolean>;
}
```

### Built-in: S3 Persistence

The `S3PersistenceV1` plugin offloads assets to S3:

- **Storage Path**: Uses asset ID string as S3 object key
- **Branch Filter**: the `branches` option — `true` (the default) offloads every branch, an array offloads only the listed ones
- **Returns**: `RetrievableS3Asset` — `{ type: 'asset:retrievable:v1', plugin: 'S3Persistence:v1', versionId? }`. `versionId` is the s3 plugin's own field recording the object-store version id when the bucket is versioned; the shared reference type stays `{ type, plugin }`
- **Versioned deletes**: with `deleteVersions` (the default) a delete supplies the version recorded on the reference; unrecorded versions and delete markers are left to operator cleanup (lifecycle rules); `deleteVersions: false` leaves a plain delete marker

### Plugin Chain

Multiple plugins can be chained:
1. Each `store()` call passes through plugins in order
2. First plugin returning a `RetrievableAsset` stops the chain
3. Remaining plugins see the reference, not the original asset

---

## Schema Versioning Strategy

All schemas follow the pattern `{category}:{name}:{version}`:

- **Category**: `id`, `asset`, `ydoc`, `awareness`, etc.
- **Name**: Specific type within category
- **Version**: `v1`, `v2`, etc.

This enables:
- Adding new versions without breaking existing data
- Parallel support for multiple versions during migration
- Clear identification of data format in storage

What a process does with a version it does not know, which is what a newer release writes while
both run:

- **A stream message of an unknown type** is skipped by a server, which logs it. A worker does not
  compact a stream that holds one: it would merge the document without the message and then trim
  it away. The stream and its task stay for a worker that knows the type.
- **A task of an unknown type** stays in its queue.
- **A notification of an unknown type** is logged and ignored.

The Redis key layout has one version for all keys, stored in `{prefix}:layout:{orgs}`. A release
that renames a key or changes what a key holds raises it and ships a migration, which writes the
new version. A release that only adds keys keeps it. Every server and worker compares the version
when it starts, and starts only on the layout it reads and writes: on another one it would not
find what was written, and nothing would show it. On an empty Redis the first process writes the
version. The layout of 0.11 stored none; its task queue `{prefix}:worker` tells a process that
those keys still wait for `bin/migrate-redis.js`.
