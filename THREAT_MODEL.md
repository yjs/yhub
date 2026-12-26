# y/hub threat model

| | |
|---|---|
| **Status** | living document, maintained with the code - see [Maintenance](#14-maintenance-and-conditions-that-change-this-model) |
| **Applies to** | `@y/hub` 0.12.1 (`master`, reviewed 2026-12-26; previous review: 0.10.x, 2026-11-06 - what changed is in [section 14](#revision-history)) |
| **Audience** | integrators writing an auth plugin or custom endpoints, operators deploying yhub, and anyone triaging a suspected vulnerability |
| **Reporting** | privately, never in a public issue: preferably through [GitHub private vulnerability reporting](https://github.com/yjs/yhub/security/advisories/new), otherwise by email to the maintainer (`kevin.jahns at protomail.com`, see [README](README.md)). The process is in [SECURITY.md](SECURITY.md) |

This document says what yhub defends, against whom, where the trust boundaries lie, which
inputs are hostile, and how each known threat is handled - mitigated in code, left to the
deployer, or accepted as a gap. Section 11 turns it into a triage rule: a report is a
vulnerability when it breaks a property section 8 promises under the assumptions sections 5
and 10 state.

Conventions: `T-nn` numbers a threat, `P-nn` a property yhub provides, `N-nn` one it does not.
Numbers are stable: a resolved threat keeps its number, a new one takes the next free one.
File names in backticks point at the code that enforces a claim, *tested:* names a test in
`tests/`, and *verified* marks behavior reproduced while writing this document.

Two words that 0.12 separated: **awareness** is the client state the Yjs awareness protocol
carries (cursors, names, anything a client sets); **presence** is the record the servers keep of
which authenticated users have a websocket open on which document (`yhub.getPresence`).

## 1. System overview

yhub is a stateless WebSocket and REST backend for Yjs documents. A **server** process accepts
client connections, authenticates them through an in-process auth plugin (`yhub.auth`,
`src/auth.js`), and appends updates to a Redis stream per document
(`{prefix}:doc:{<org>}:{docid}:{branch}` - the braces around the org are literal, the Redis
Cluster hash tag that keeps an org's keys in one slot). Every write publishes the clock it wrote
on the document's sharded pub/sub channel, and every server that follows the document pulls what
was announced. Awareness is not in the stream: Redis holds each client's current state in a hash
per document, for 30 seconds after its last change. Next to it the servers keep the presence
index (`src/redis/presence.js`). A **worker** process picks the org whose oldest task waited
longest, claims tasks from that org's queue, compacts streams into PostgreSQL rows and S3
objects, trims Redis, and checks who is still connected; a **compute pool** of worker threads
runs the CPU-heavy Yjs work for both. Redis is a single node, a primary behind sentinels, or a
cluster (`redis.mode`, `src/redis/client.js`). Architecture and storage layout are in
[README](README.md), [STORAGE-ARCHITECTURE.md](STORAGE-ARCHITECTURE.md) and
[proposals/document-stream.md](proposals/document-stream.md).

The two paths that matter for this document:

* **A write over the websocket.** The client opens `/{prefix}/ws/v1/{org}/{docid}`; the server
  gates the `Origin` (`src/cors.js`), calls `authenticate(req)` then
  `getDocumentPermissions([docRef], authInfo)` (`resolvePermissions`, `src/api.js`), and refuses
  the upgrade without ydoc `r` and endpoint `ws` `r`. The server ignores every message until the
  client's sync step 1, answers it with the part of the document the client lacks, and - to a
  connection that may write, once the deletion and permission checks passed - sends its own sync
  step 1. From the client's answer on, each update frame is checked against ydoc `u` and `ws`
  `u`, decoded, stamped with the connection's `userid` in a *content map*, and appended to the
  document's Redis stream (`src/server.js`); its attribution time is the id of the stream entry,
  assigned when the content map is read, never a writer's clock. Every server subscribed to the
  document's channel pulls the entry and fans it out to its connections; the worker persists it
  later.
* **A REST read.** `GET /{prefix}/changeset/v1/{org}/{docid}` passes the same origin gate and
  auth funnel, the `endpoint` facet gate, then the handler's own facet requirement
  (`checkPermissions`, `src/builtin-api.js`). The handler loads the full-history document and
  content map from PostgreSQL/S3 plus the live stream, computes the answer in the pool, and
  caches it in Redis under a key that includes the caller's *clamped* history bound.

## 2. Scope

**In scope**

* The yhub server and worker processes, their compute threads, and everything they expose over
  HTTP and WebSocket: the built-in endpoints, the custom-endpoint framework, the sync protocol.
* Enforcement of the permission model (`src/permissions.js`, `proposals/permissions.md`): the
  gates, the checks `createAuthPlugin` applies to the plugin's answers, the normalization, the
  algebra, the websocket re-check.
* How yhub uses Redis, PostgreSQL and S3: key and path construction, isolation between
  documents and orgs, what each store is trusted with.
* The presence index and `yhub.getPresence`: what it records, and that only the server writes
  it.
* The shipped entrypoints (`bin/*.js`, including `bin/env-conf.js`, which turns the environment
  into the config, and `bin/migrate-redis.js`), the Docker images and the compose file, as
  examples people copy.
* Attribution integrity: that the `insert`/`delete`/`insertAt`/`deleteAt` content attributes
  record who the server authenticated, when - and that the `userid` of an awareness state is the
  writer's.
* Resource exhaustion that an attacker can trigger with asymmetric effort through the public
  surface (see the DoS rule in section 11).

**Out of scope - explicit non-goals**

* Correctness of the integrator's code: the auth plugin, custom endpoint handlers, retention
  tasks, agents and whatever reads `getPresence` run in-process with full authority. yhub
  validates the *shape* of what a plugin built with `createAuthPlugin` answers, never whether
  the answer was right.
* The client. `@y/websocket`, the browser, the user's device and local copies (IndexedDB) are
  not defended; a compromised client has whatever its grants allow.
* Confidentiality from the operator. There is no end-to-end encryption: whoever runs yhub, or
  reads its stores, reads every document and sees who is connected.
* Security of Redis, PostgreSQL, S3 and the network between them. They are trusted
  (section 5); their hardening, encryption and access control are the deployer's.
* Semantic validity of CRDT updates. A decodable Yjs update from a writer is accepted; write
  access is whole-document authority (T-06).
* Rate limiting, quotas and tenant fairness. yhub has none; a reverse proxy or the
  application provides them (N-01).
* The development environment: `scripts/dev-env.js` and `compose.yaml` run with fixed dev
  credentials bound to `127.0.0.1` and are not meant to be reachable.

## 3. Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Document content, gc'd and full-history (`nongcDoc`) | Redis streams (unpersisted tail), PostgreSQL rows, S3 objects | the product; the full-history form contains every deleted byte ever written |
| Content maps and content ids | same | the attribution record (who inserted/deleted what, when) - the audit trail and the input to rollback, prune, activity |
| Named versions, tombstones | PostgreSQL | version metadata is client-authored; a tombstone records who deleted a document |
| Awareness | Redis hash + zset per document, expiring 30 s after the last change | cursors, names, arbitrary client state, each stamped with the writer's `userid` - never persisted |
| Presence index | Redis: a zset of connections per document (expires 60 s after the last renewal), `presence_docs` per org (no TTL, emptied by the worker) | who has which document open, by `userid` - personal data, recorded for every authenticated websocket that does not opt out (T-28) |
| Change listings | Redis org and document indexes, PostgreSQL `created` / `deleted_at` | when each org and document last changed - metadata a listing reveals (T-12) |
| Client credentials | pass through `authenticate(req)` as query/header/cookie | yhub never stores them, but they cross its boundary on every request |
| Store credentials | environment / config | Redis, PostgreSQL and S3 credentials grant everything above. The bin scripts take them out of every url and hand them to the clients only as provider functions (P-09) |
| Availability | one Redis (a node, a primary behind sentinels, or a cluster), one PostgreSQL, one bucket per hub | shared by every org on the hub: an outage is hub-wide. On a cluster an org lives on one shard, and the `{orgs}` slot serves all of them |
| Permission state | the integrator's authority, outside yhub | yhub holds only the answer it was last given per connection |

## 4. Trust boundaries

1. **Internet to server (primary untrusted-input boundary).** Every byte on the HTTP/WebSocket
   port is hostile until the auth plugin says otherwise - and stays hostile in shape after that:
   an authenticated caller is still an untrusted input source.
2. **yhub to integrator code.** The auth plugin, custom endpoint handlers and callers of the
   import API (`yhub.deleteDoc`, `recheckAuth`, `pruneDoc`, `unsafePersistDoc`, `agentTask`,
   `getPresence`, `yhub.auth.*`) run in the same process with the same authority as yhub itself.
   Nothing in yhub can protect against a bug there; section 10 lists what they must uphold.
3. **Server and worker to Redis.** Redis is the fabric: every message a server appends is
   executed by every other server and persisted by the worker without further checks, and every
   notification on a document's channel is believed. Any process holding the Redis credentials
   and the key prefix is a trusted peer - the prefix is a namespace and the hash tag a slot,
   neither is a boundary.
4. **yhub to PostgreSQL and S3.** Trusted stores. Rows and objects are decoded with a shape
   check (`$asset.expect`) and otherwise believed; there is no integrity or authenticity check
   on a blob.
5. **Main thread to compute threads.** Same trust. Threads exist to contain CPU and memory
   (`resourceLimits`, `taskTimeout`), not to sandbox untrusted code - the inputs they process
   (client state vectors, updates) are still untrusted data handled by trusted code.
6. **yhub to the reverse proxy.** The proxy is trusted for TLS termination and for the `Host`
   header the same-origin check compares against (T-05). yhub never reads
   `X-Forwarded-For`; the IP it logs is the direct peer.
7. **The bin scripts to their environment.** `bin/env-conf.js` builds the config from `YHUB_*`
   variables (or `--kebab-case` parameters); the library itself reads no environment variable
   (`testLibraryReadsNoEnv`). The orchestrator that sets the environment is trusted; the names
   avoid those Kubernetes injects for other Services of a namespace (T-29).

Connections across those boundaries:

| From | To | Data | Transport | Authentication |
|---|---|---|---|---|
| browser / client | server | sync frames, awareness, REST bodies and queries | HTTP/1.1 + WebSocket, plaintext (yhub uses `uws.App`, no TLS) | auth plugin (token, cookie, or nothing); origin gate for browsers |
| server | auth plugin | the live uws request; resource lists and `authInfo` | in-process | none (trusted code) |
| server, worker | Redis | lib0-encoded stream entries, Lua scripts, awareness and presence keys, task queues, org indexes, cached responses | RESP3 (required), TLS with a `rediss:` url or `clientOptions.socket.tls` | Redis AUTH/ACL as configured; a refused credential ends the process; trusted fully once connected |
| Redis | every server | notifications (`SPUBLISH` of a clock) on a document's channel, then the stream entries `ydoc:update`, `prune`, `auth:check`, `ydoc:tombstone` and the awareness states it pulls | sharded pub/sub + `XREAD` / script reads | none - an entry is executed as written |
| server, worker | PostgreSQL | metadata rows, inline blobs, tombstones, versions | postgres wire, TLS per `postgresOptions` | database credentials; no DDL rights needed |
| server, worker | S3 | asset objects at `id:ydoc:v1/{org}/{docid}/{branch}/...` | HTTP(S), the scheme of `client.endpoint` (`@aws-sdk/client-s3`) | access key / secret or the SDK's credential chain (IAM roles); `init()` also needs `CreateBucket` unless the bucket exists |

## 5. What yhub trusts and what it does not

**yhub does not trust**

* anything a client sends: paths, query attributes, headers, the `Origin`, request bodies,
  websocket frames, state vectors, Yjs updates, awareness states, version names and `custom`
  data, custom attributions;
* the *claims* inside a Yjs update or an awareness update: client ids, clocks, display names, a
  `userid` property. Attribution and the `userid` of an awareness state are derived from the
  authenticated identity, never from the payload;
* the answers of an auth plugin built with `createAuthPlugin`, in *shape*: every list answer
  must have one entry per resource asked about, in order; permission objects are
  schema-validated, rebuilt without a prototype, and an unknown future type is denied
  (`normalizePermissionsAnswer`, `src/auth.js`); the `userid` must be a string. A filter's
  answer is matched by value against what was asked.

**yhub trusts everything else, including**

* the auth plugin's *decisions*, custom endpoint handlers, and every caller of the import API;
* an auth plugin written as a subclass of `AuthPlugin` by hand, in shape too: yhub calls it as
  written, without the checks above and without a timeout (`testAuthPluginSubclass`);
* its configuration and environment (`$config.expect` validates shape, not intent);
* Redis, PostgreSQL and S3 - their contents, their availability, and the network path to them;
* every other yhub process sharing its Redis prefix;
* the reverse proxy's `Host` header and TLS termination;
* its dependencies, native addons included (`uws`, optionally `@y-crdt/yn` with `useYNative`),
  the `redis` client, `@aws-sdk/client-s3`, and the Node.js runtime;
* the userids the plugin hands it: they are embedded verbatim in attributions and awareness
  states and compared as opaque strings (section 10 lists the one format constraint).

## 6. Untrusted input by entry point

| Entry point | Input | Attacker-controllable | Enforced / validated by |
|---|---|---|---|
| `GET /{prefix}/ws/v1/:org/:docid` upgrade | `org`, `docid`, `?branch`, `?gc`, `?customAttributions`, `?presence`, `Origin`, `Host`, `Sec-Fetch-Site`, credentials | yes, unauthenticated | origin gate (`src/cors.js`); empty branch refused; auth funnel; ydoc `r` + `ws` `r`; anonymous writer refused; `gc=false` needs full history (`src/server.js`); `presence=false` only keeps the connection out of the presence index |
| websocket message type 0 (sync) | state vector; Yjs updates | yes, after upgrade | everything before the client's sync step 1 ignored; a state vector of `maxDocSize / 10` or more closed with `1009`; updates accepted only from the answer to the server's sync step 1, and only with `ws` `u` + ydoc `u`; deletes the server already had filtered out of that answer; update decoded by `createContentIdsFromUpdate`; **semantics not validated** |
| websocket message type 1 (awareness) | awareness update bytes incl. JSON state strings | yes, with awareness `u`, after the client's sync step 1 | every state parsed on receipt - one that does not parse closes the connection with `1011` and nothing is written; `userid` overwritten with the connection's, a state that is not an object replaced by `{ userid }` (`writeAwareness`, `src/redis/awareness.js`); y-protocols accept rule on the clock; **the fields of the object are not validated** (T-08, T-15) |
| every REST route | path params, query string, headers, body | yes, unauthenticated | origin gate; auth funnel; `endpoint` facet; declared `$query`/`$body` schemas; **body size not bounded** (T-14); headers bounded by `UWS_HTTP_MAX_HEADERS_SIZE` (4096 default) |
| `PATCH /ydoc` | `update`, `awareness`, `customAttributions` | yes, with ydoc `u` or awareness `u` | schema; ydoc `u` checked before the first side effect; identity required for `update`; tombstone checked; awareness parsed and stamped as on the websocket; semantics not validated |
| `POST /rollback`, `POST /prune` | time/author/id filters | yes, with the named grant | schema; requested range must be contained in the granted ray (refuse, never clamp) |
| `GET /changeset`, `GET /activity` | `from`, `to`, `by`, flags, `contentIds` | yes, with `history` | `from` clamped to the ray *before* the cache key; rendering needs ydoc `r`; `contentIds` base64-decoded then parsed in the pool |
| `/version` | `name`, `custom` (any lib0-any value), `t`, `published` | yes, with `history.version` | strict object schema; `name` + `custom` capped at `maxVersionSize` (64 KB); stored and returned verbatim |
| `GET /updated/v1/{org}` | `since`, `limit` | yes, with org `endpoint.updated` `r` | `$uint` schema; `limit` defaults to 10000 and **is not capped**; one `filterAuthorizedDocuments` call per page requiring ydoc `r`, its answer matched by value against the page (T-19) |
| `GET /updated/v1` | `since` (`<ms>-<seq>`), `limit` | yes, with global `endpoint.updated` `r` | schema; refused without the global `orgs` facet, listing restricted to it; `limit` defaults to 10000 and is not capped |
| custom endpoints | whatever the handler reads: `req.query` (undeclared keys raw), `req.params`, `bytes()`, `any()` | yes | `endpoint` facet gate only; everything else is the handler's (section 10) |
| Redis stream entries, notifications, awareness and presence keys, task queues, the layout version | all message types, including `auth:check` matchers and `ydoc:tombstone` | only with Redis access | `decodeAny`, then trusted (T-23); a process refuses to start on another layout version (P-11) |
| PostgreSQL rows, S3 objects | assets, tombstones, versions | only with store access | shape check, then trusted (T-24) |
| auth plugin answers | `authInfo`, permission answers, filter answers | integrator | with `createAuthPlugin`: `userid` must be a string; one entry per resource, in order; schema + prototype stripping; a wrong-scope or malformed answer is a logged 500, never a silent grant. A hand-written subclass: none of this (section 5) |
| configuration | everything | operator | `$config.expect`; CORS config validated at startup with named failures; the bin scripts refuse a url and a part that disagree, and a `*_PORT` that holds a url (T-29) |

## 7. Adversaries

* **A1 - Unauthenticated network peer.** Anyone who can reach the port: scanners, scripts,
  and hostile web pages acting through a logged-in victim's browser (cross-site requests,
  cross-origin websocket opens).
* **A2 - Authenticated user abusing what they hold.** Stays within their grants and misuses
  them: floods a document, vandalizes it, spoofs awareness, burns compute. The permission model
  cannot stop A2; it can only make the damage attributable and recoverable.
* **A3 - Authenticated user exceeding their grants.** Reads history beyond the granted ray,
  writes with a read-only socket, reaches another org, document or branch, escalates through
  a custom endpoint, forges attribution or another user's `userid`.
* **A4 - Malicious or compromised holder of destructive grants.** `rollback`, `prune`,
  `delete`, `history.publish`, or any custom endpoint that calls the import API.
* **A5 - Compromised infrastructure component.** Redis, PostgreSQL, S3, a peer yhub process,
  the reverse proxy, or a dependency.

Non-attacker roles that matter for confused-deputy analysis: the **integrator's application**
(issues tokens, implements the plugin, runs custom endpoints, retention sweeps and agents, reads
presence) and the **operator** (environment, stores, scripts calling the import API, the
controller of the presence data).

Excluded adversaries: a malicious operator or integrator; an attacker with code execution in
the yhub process or on its host; physical and memory access; a compromised client device. No
property below holds against them.

## 8. Security properties

### 8.1 Provided

* **P-01 One auth funnel, deny by default.** Every REST request and every websocket upgrade
  passes `authenticate` then the permissions getter of its scope (`resolvePermissions`,
  `src/api.js`, calling `yhub.auth`); no route is exempt, built-in or custom. `null`, an absent
  facet, an unlisted scope, an unknown future type and an empty object all grant nothing; a
  getter the plugin does not define throws, so its scope's routes answer a logged `500`. With
  `createAuthPlugin`, a malformed, wrong-scope, reordered or short answer is a logged `500`, not
  a grant. *tested:* `auth.tests.js`, `permissionsEnforcement.tests.js`.
* **P-02 Permission objects are hardened data.** Answers of a `createAuthPlugin` plugin are
  schema-validated and rebuilt without a prototype, so endpoint names such as `constructor` or a
  JSON `__proto__` key are inert (`withoutPrototype`, `src/permissions.js`); destructive rights
  (`delete`, `rollback`, `prune`, `publish`) exist only by name and are never implied by a write
  mask; an empty org name is malformed; a code-authored requirement that is malformed throws
  instead of checking less. *tested:* `permissions.tests.js`, `testGlobalOrgsFacet`,
  `testEndpointFacetAndHandlerChecks`.
* **P-03 Per-message websocket gates and a sound re-check.** Doc updates need ydoc `u` and
  `ws` `u`, awareness needs awareness `u`, awareness is relayed only to awareness `r`; nothing
  but the client's sync step 1 is read before the initial sync, and updates are accepted only
  after it confirmed deletion state and permissions. `recheckAuth` compares exactly the leaves a
  socket consumes and closes with `4401` on any change, `1013` on plugin failure or timeout
  (fail closed, retryable); an initial sync more than a third of `redis.minMessageLifetime` after
  the upgrade re-checks unconditionally. *tested:* `testWsAwarenessGates`,
  `testWsRecheckComparesWsLeaves`, `testRecheckAuthFailsClosed`, `testLateSyncStep1Rechecked`,
  `testMessagesBeforeSyncStep1Ignored`, `testUpdatesBeforeInitialSyncChecksIgnored`.
* **P-04 Server-side attribution.** `insert`/`delete` carry the authenticated `userid`,
  `insertAt`/`deleteAt` the time of the stream entry that first brought the change - no writer
  sends a time, so no writer can backdate one. The payload's own client ids play no part. A
  content id is attributed once: replays, reconnect re-sends and whole-document bodies neither
  re-attribute nor overwrite, and pruned content cannot be brought back (`getDoc`,
  `src/index.js`). Writing requires an identity. Every awareness state carries the `userid` of
  the connection, request or agent that wrote it, overwriting the client's own value; presence
  lists a connection under the `userid` the server authenticated. *tested:*
  `testOfflineEditsAttributedOnce`, `testResyncAppendsNothing`,
  `testPatchWholeDocAttributesOnlyNewContent`, `testPatchAfterPruneKeepsPrune`,
  `testAwarenessOnConnect`, `testPatchAwarenessOnly`, `testPresenceFollowsTheWebsocket`.
* **P-05 History rays are enforced, not advisory.** Reads clamp `from` to the ray before the
  cache key is built; `?ydoc=`, `?delta=`, `?diff=` additionally need ydoc `r` because they
  render content from before any ray; `gc=false` needs `from: 0`; rollback and prune refuse a
  range the ray does not contain rather than clamping it (`proposals/permissions.md` §9).
  *tested:* `testHistoryClampAndContentLeak`, `testRollbackPruneRayContainment`,
  `testWsRecheckFullHistoryBit`.
* **P-06 Cross-origin browser protection beyond CORS.** Closed by default; the origin gate
  runs on every method (GET included) and on the websocket upgrade, consults `Sec-Fetch-Site`,
  refuses `'*'` with credentials and the `null` origin, and writes `Vary: Origin`
  (`src/cors.js`). *tested:* `cors.tests.js`.
* **P-07 Document and org isolation in shared stores.** Redis keys, channels, cache keys and S3
  paths percent-encode every docRef component (`uriEncode`, `src/redis/keys.js`), so a
  component contains neither `:`, braces nor a redis glob character: a docid cannot widen a
  pattern or collide a key, and an org name cannot move its keys into another org's hash-tag
  slot. Presence encodes the `userid` the same way. SQL is parameterized. *tested:*
  `testRoomNameEncoding`; the cache-key collision this fixes is in the CHANGELOG.
* **P-08 Bounded waits on dependencies.** Every method of a `createAuthPlugin` plugin is
  abandoned after its `timeout` (default 10 s, `503` / `1013`); compute tasks have
  `taskTimeout`, optional `maxQueue` (answered `503`/`1013`) and `resourceLimits`; the S3 SDK
  times out a socket after 60 s and makes 3 attempts with jittered backoff; a Redis command
  fails after 5 s while its connection is down; `yhub.destroy()` gives Redis 10 s to drain; a
  task of a worker that died is claimed by another within twice `worker.taskDebounce`, and
  `worker.taskTimeout` abandons a wedged compaction.
  *tested:* `testAuthTimeout`, `testTaskTimeoutKillsWorkerThread`, `testQueuedTaskTimeout`,
  `testComputeQueueFullIsTransient`.
* **P-09 No secrets or internals in responses and logs.** Unhandled errors answer a generic
  `500`; only branded `apiError` messages reach clients; connection urls are logged without
  their password (`describeUrl`, `src/logger.js`). The bin scripts take the credentials out of
  every url and hand them to the clients only in a function (node-redis `credentialsProvider`,
  postgres.js `password`, the S3 SDK's `credentials`), so `yhub.conf`, logs and error messages
  carry none (given as `--kebab-case` parameters instead of variables, they are visible in the
  process list). A Redis that refuses the credentials ends the
  process at once instead of retrying them. *tested:* `testDescribeUrlOmitsPassword`,
  `testPersistenceErrorOmitsPassword`, `testCredentials`, `testExitsOnRefusedCredentials`.
* **P-10 Deletion barriers.** Every write path checks the tombstone; a hard deletion's
  barrier lives inside the persistence `INSERT`, so an in-flight compaction or
  `unsafePersistDoc` cannot resurrect content; `restoreDoc` refuses a purged document.
  *tested:* `delete.tests.js`.
* **P-11 No silent loss across releases.** The Redis key layout carries a version
  (`layout:{orgs}`); `createYHub` rejects and the bin scripts exit on the keys of another layout,
  including those of 0.11, instead of serving documents without their unpersisted updates. A
  worker leaves alone a task of an unknown type and a stream that holds a message of an unknown
  type, instead of compacting the document without it and trimming it away. *tested:*
  `testLayoutVersion`, `testMigrateFromTheOldLayout`, `testUnknownMessageTypeKeepsTheStream`.

### 8.2 Not provided

* **N-01 Rate limiting, quotas, fairness.** No limit on connections, requests, bytes,
  documents, branches or compute per user, per org or per IP. `429` is reserved for proxies
  and custom endpoints; yhub never sends it.
* **N-02 Semantic validation of updates.** Write access is whole-document authority: a writer
  can delete everything, insert anything, and shape the CRDT state in ways other clients
  struggle with (T-06). The guarantee is recoverability through attribution and history, not
  prevention.
* **N-03 Authentic awareness content.** Only the `userid` of an awareness state is the
  server's; every other field is a client claim relayed as-is (T-08).
* **N-04 Authentic custom attributions.** `customAttributions` are client claims stored next
  to the server-stamped attributes (T-07).
* **N-05 Encryption.** No TLS in-process, no end-to-end encryption, no at-rest encryption;
  all three are the deployer's (section 10).
* **N-06 Automatic revocation.** A live socket keeps the permissions it was granted until
  `recheckAuth` is called or it reconnects (T-03).
* **N-07 An audit log.** Attributions, tombstones (`by`) and version metadata are the only
  durable records of who did what; import-API calls leave pino lines at most. Presence is not
  one either (see the false friends below).
* **N-08 Erasure guarantees beyond best effort** (T-27).
* **N-09 Org isolation as a yhub property.** `org` is a string in a path. Whether a user of
  org A can address org B is decided entirely by the plugin.
* **N-10 Access control on presence.** `yhub.getPresence` has no permission and no REST
  endpoint; whatever code exposes its answer decides who sees it (T-28).

False friends - things that look like controls and are not:

* *The CORS allowlist is not authorization.* It stops a visitor's browser from being used; an
  attacker's own server calls the API directly and is stopped only by the plugin.
* *A soft delete is not erasure.* Rows, objects and history stay until a hard delete, and a
  hard delete is itself best effort (T-27).
* *`req.aborted` is a hint, not a cancellation.* Work already handed to the pool or the stores
  runs to completion.
* *The compute pool isolates CPU, not trust.* A thread kill protects the event loop; it does
  not protect data.
* *The Redis prefix is a namespace, and the hash tag `{<org>}` a slot - neither is a tenant
  boundary.*
* *Presence is not an access log.* A client that connects with `presence=false` is not listed,
  nor is an anonymous one, a REST read or an agent.
* *The `userid` of an awareness state names the writer, not the client id.* A writer can still
  overwrite another client id's state; the state then carries the writer's `userid` (T-08).

## 9. Threat catalogue

Each entry carries a **severity** (impact if exploited: high / medium / low), a
**difficulty** for the attacker (low / medium / high) and a **status**: `mitigated` (in code,
tested), `partial` (in code with a documented residual), `deployer` (a precondition from
section 10 carries it), `by design` (accepted, documented), `gap` (known, unmitigated).

### 9.1 Authentication and authorization

**T-01 The auth plugin is the whole perimeter** - severity high, difficulty depends on the
plugin, status `deployer`. yhub checks the shape of a permission answer, not its intent. The
typical over-grants: a `getDocumentPermissions` that ignores `docRef.branch` (the documented
examples either ignore it or hand the whole docRef to an application function - a writer then
owns every branch of a document it may edit, T-21), one that ignores `org`,
`endpoint: { '*': 'crud' }` handed to ordinary users (opens every custom endpoint, present and
future), `delete`/`rollback`/`prune` in a default role, a global `orgs: '*'` for anyone but a
service account (the org listing then reveals every org's change times, T-12), a
`filterAuthorized*` that disagrees with its getter (it decides alone which documents
`GET /updated/v1/{org}` lists), or an `authenticate` that trusts a user-supplied id
(`bin/conf.js` does, on purpose). A hand-written `AuthPlugin` subclass in addition loses the
answer checks, the prototype stripping and the timeout (section 5). Mitigations in yhub: typed
per-scope getters checked by `createAuthPlugin`, destructive rights by name, deny by default, a
`401` for anonymous writers. Deployer: build the plugin with `createAuthPlugin`, treat every
field of the resource as a decision, grant the minimum, keep each filter in agreement with its
getter, test the plugin against the enforcement suite's patterns.

**T-02 The shipped entrypoints run an open demo plugin** - severity high if exposed,
difficulty low, status `deployer`. `bin/server.js`, `bin/worker.js`, `bin/yhub.js` and the
standalone Docker image use `bin/conf.js`: the userid is taken from `?userid=` (or a random
name) and every caller gets full document permissions including `delete: ['soft']`, `rollback`,
`prune`, `publish` and `endpoint: { '*': 'crud' }` (it answers no org or global permissions, so
the updated listings answer `500`). Anyone who can reach such a process can read, write,
rewrite the history of and soft-delete any document under any org, attribute edits to any
userid, and appear in presence and awareness as any userid. The README says so; this document
says it again: these binaries are for evaluation. Production deployments construct their own
entrypoint with `createYHub` and a real plugin.

**T-03 Revoked grants keep live sockets** - severity medium, difficulty low, status
`by design`. yhub re-evaluates permissions only at upgrade, at a late initial sync, and when
the application calls `recheckAuth`. A user whose access was revoked in the authority keeps
streaming and receiving until then. A plugin that derives permissions from token claims
re-derives the same answer on every re-check, so revocation there needs `forceDisconnect` plus
short token lifetimes or a revocation list inside `getDocumentPermissions`; and
`forceDisconnect` alone revokes nothing - clients reconnect and re-authenticate within
milliseconds. Tokens are also only checked at upgrade: a token that expires mid-session does
not end the session. Deployer: call `recheckAuth` from the code path that changes a grant; keep
token lifetimes short; make the getters consult live state.

**T-04 Credentials on the wire and in URLs** - severity high, difficulty medium (needs a
network or log position), status `deployer`. yhub speaks plaintext HTTP and WebSocket; TLS is
the proxy's job. The documented client pattern carries the token in the query string
(`?yauth=`) because browsers cannot set headers on a websocket, so it lands in proxy and load
balancer access logs, browser history and `Referer`-adjacent places; yhub's own logs record the
path only (`req.getUrl()` excludes the query). Deployer: terminate TLS in front; prefer the
`Sec-WebSocket-Protocol` carrier or short-lived single-purpose tokens; scrub query strings in
proxy logs.

**T-05 Cross-site requests with ambient credentials** - severity high with cookie or HTTP
auth, difficulty low, status `mitigated` with residuals. Browsers do not apply CORS to
websockets and send "simple" POSTs without a preflight, so with a cookie-reading plugin any page
could act in a visitor's session. yhub gates the `Origin` on every method and on the upgrade,
cross-origin denied unless allowlisted, same-origin recognized via `Sec-Fetch-Site` or an
`Origin`/`Host` comparison (P-06). Residuals: (a) a wildcard on a shared suffix
(`https://*.github.io`) allowlists everyone under it; (b) a request *without* `Origin` always
passes - browsers omit it on top-level navigations and `<img>`/`<script>` loads, which are GETs,
so a **custom GET endpoint with side effects is CSRF-able** (section 10); (c) the same-origin
trust compares against `Host` as the proxy delivers it - a proxy that forwards arbitrary host
names extends the trust to them; (d) `cors: null` on an endpoint under a
`trustSameOrigin: false` hub regains the implicit trust (documented in API.md). *tested:*
`testOriginGate`, `testWebsocketOrigin`.

### 9.2 Content integrity and attribution

**T-06 A collaborator with write access corrupts the document** - severity medium (recoverable),
difficulty low, status `by design`. ydoc `u` is whole-document authority. Beyond ordinary
vandalism, a writer can craft updates that (a) delete every item ever inserted - every delete is
accepted and kept; (b) **squat another user's Yjs client id**: structs forged under the victim's
`clientID` with clocks ahead of the victim's own are accepted first, so the victim's real edits
at those ids are later treated as duplicates and silently dropped on every peer (the attacker's
structs stay attributed to the attacker - attribution is server-stamped, P-04); (c) leave
**pending structs** (dependencies that never arrive), which every receiving `Y.Doc` holds in
memory and which `encodeStateAsUpdate` carries forward into persistence. yhub decodes updates
(`createContentIdsFromUpdate`) but cannot judge their semantics (N-02). Mitigations: attribution
identifies the actor; the full-history document and `POST /rollback` revert by author, time, id
or custom attribution; soft delete and `restoreDoc`; `quarantine` for streams that will not
compact. Deployer: grant `u` to trusted collaborators only; keep `gc=false` history; wire
rollback into moderation tooling.

**T-07 Custom attributions are client claims** - severity medium when an application trusts
them, difficulty low, status `by design`. `?customAttributions=k:v` on the upgrade and the
`customAttributions` body field on `PATCH /ydoc` are written into the content map as
`insert:k`/`delete:k` next to the server-stamped `insert`/`insertAt`. A client can claim
`promptBy:someone-else`, `source:ai` or `reviewed:true`. Only `agentTask` sets them
server-side. `authenticate(req)` can read the websocket query parameter and refuse; the PATCH
body is not visible to the plugin. Deployer: treat `insert:*`/`delete:*` as untrusted
annotations; put anything security-relevant in the authenticated identity instead.

**T-08 Awareness spoofing and tampering** - severity low (UI confusion, social engineering),
difficulty low, status `partial` since 0.12.0. Every awareness state is stamped with the
writer's `userid` (`writeAwareness`, `src/redis/awareness.js`): a client's own `userid` is
overwritten, so nobody can *appear* as another user to a client that renders `state.userid`.
Everything else is a claim (N-03): a connection with awareness `u` can announce any
`user.name`, publish arbitrary JSON, and write entries for *other* clients' ids - a higher clock
overwrites a victim's state (which then carries the attacker's `userid`), a `null` state removes
their cursor for everyone (a removal carries no `userid`; the victim's client announces itself
again when it sees its own state removed). The read-only `-ru-` grant in every example includes
`u`. Deployer: render identity from `state.userid` or the authenticated side, never from
`user.name`, where it matters; narrow awareness grants if awareness abuse is a concern. See also
T-15 for the availability side.

**T-09 Destructive history operations by privileged users** - severity high (irreversible),
difficulty needs the grant, status `mitigated` by design. `POST /prune` erases churned content
from the full history permanently, hard deletion erases a document, `rollback` rewrites
content, `publish` freezes versions for everyone else. All are granted by name, never implied;
rollback requires an identity and is attributed; `DELETE /ydoc?hard=true` needs the
`delete: ['hard']` grant, which no example hands out. Prune and both deletion kinds work
anonymously when granted (recorded with `by: null`). The
union of two grants widens a history ray to the wider one (`documentPermissionsUnion`), so
composing roles can widen `rollback`/`prune` reach unintentionally. Deployer: grant these to
administrators only, require identities in the plugin, keep backups outside yhub.

### 9.3 Information disclosure

**T-10 Reading history beyond the granted ray** - severity high, difficulty low, status
`mitigated` (P-05). The exploit without the gates: a bounded reader asks `?from=0`, or renders
`?ydoc=true` with `history` but without ydoc `r` and reconstructs the whole document; or a
bounded reader hits the unbounded reader's cached response. Clamp-before-cache-key,
render-needs-ydoc-read and gc=false-needs-full-history close these. *tested:*
`testHistoryClampAndContentLeak`.

**T-11 Cross-document leaks through shared keys** - severity high, difficulty low, status
`mitigated` (P-07). A past vulnerability: the response cache joined `org:docid:branch` raw, so
`org='a:b',docid='c'` and `org='a',docid='b:c'` shared a key and one document's changeset
(full ydoc included) could be served for another. Keys, channels and paths are now
percent-encoded component-wise (`src/redis/keys.js`); a `*` in a docid cannot widen `SCAN`
patterns, and a brace in an org cannot pick another org's slot. *tested:* `testRoomNameEncoding`.

**T-12 Metadata side channels** - severity low, difficulty low, status `by design`.
`GET /updated/v1/{org}` filters listed documents through `filterAuthorizedDocuments`, but its
`next` cursor is the clock of the last change in the org, visible documents or not, so a caller
learns *that* something changed and when. `GET /updated/v1` reports each org's last-change clock
to anyone whose global `orgs` facet names the org - and that facet implies nothing about the
org's documents. A soft-deleted document answers `404 { code: 'doc-deleted' }` while a never-
written one answers `200` with an empty document: deletion is observable to anyone with ydoc
`r` on the id. `activity?by=` enumerates editors, gated by `history`. A whole-org
`getPresence` answer names who has which document open (T-28). Deployer: if existence or
activity timing is sensitive, the plugin must deny the id outright, and the global `orgs` facet
belongs to service accounts.

**T-13 Operational data in logs** - severity low, difficulty needs log access, status
`deployer`. Logs carry userids, docRefs, origins, the direct peer IP on connect, close reasons
and denied-upgrade paths - one line per websocket that opens and closes, which is itself a
record of who opened what. Passwords are never logged (P-09); tokens in query strings are not
either. Behind a proxy the logged IP is the proxy's, so yhub logs cannot attribute abuse to a
client. Deployer: treat logs as personal data with a retention of their own; derive client IPs
at the proxy.

### 9.4 Availability

**T-14 Unbounded REST request bodies** - severity high, difficulty low (unauthenticated),
status `gap`, *verified* (0.10.x; the code is unchanged in 0.12.1). `src/api.js` registers
`res.onData` on every API request and accumulates chunks in memory without a cap; there is no
`Content-Length` check and no `server.maxBodySize`. Any request yhub answers only after the body
completed buffers all of it: every `$body` endpoint, every handler error, and every auth
rejection - the error path deliberately `await`s the body before responding, so an
**unauthenticated** `POST` to any document route with a multi-gigabyte body is buffered in full
before the `403` is written. A uws probe reproducing the handler's accumulate-then-respond
pattern buffered all 64 MB it was sent; a response ended early (the origin-denied path) is cut
off by uws after a few MB, so that path is bounded. Many concurrent uploads exhaust the process.
Mitigation candidates: reject on `Content-Length` above a limit before reading, abort once
accumulated bytes exceed it (`maxDocSize` is the natural ceiling for `PATCH /ydoc`), and answer
auth failures without draining the body. Deployer until then: a proxy body limit
(`client_max_body_size` or equivalent) and connection limits.

**T-15 Awareness poisoning** - severity medium to high before 0.12.0, status `mitigated` since
0.12.0. Before, the awareness handler appended the client's bytes to the document stream
unparsed, and `mergeAwarenessUpdates` threw on a state that was not JSON as soon as it merged
two or more - in the initial sync of every reader and in the fan-out - so every subscriber was
closed with `1011` and every reconnect failed until the entry was trimmed, repeatably, by
anyone with awareness `u`. Now awareness is no stream message: `writeAwareness` parses every
state of a frame before it writes anything and stores it re-serialized, with the `userid`
stamped, in the document's hash; a frame that does not parse closes only its sender with `1011`
(on `PATCH /ydoc` it is a `500`, after the update leg, if any, was appended). Readers are sent
the stored states; nothing merges client bytes. Residuals: the number of client ids a writer
can fill is unbounded within the 30-second window, every reader with awareness `r` is sent all
of them in its initial sync, and the parse runs on the main thread on frames of up to
`maxDocSize` (T-16). *tested:* `testAwarenessOnConnect`, `testAwarenessAcceptRule`,
`testPatchAwarenessOnly`.

**T-16 Oversized websocket frames and main-thread parsing** - severity medium, difficulty low
(needs `u`), status `partial`. `maxPayloadLength` is `server.maxDocSize`, 500 MB by default,
per frame. An incoming update is decoded on the main thread (`createContentIdsFromUpdate`,
`createContentMap`), an awareness frame is parsed there (`JSON.parse` and `JSON.stringify` per
state), and the fan-out merges each pulled batch on the main thread too (`mergeUpdates` in
`onStreamMessage` - once per batch since 0.12.0, subscribers at the same cursor share the frame,
but not in the pool): one 500 MB frame stalls the event loop, every connection and every REST
request of the instance, for as long as the decode takes, and then lands in Redis (T-17).
Deployer: set `maxDocSize` to the largest document the product actually allows, not the
default.

**T-17 Redis memory exhaustion through write floods** - severity high (hub-wide, or shard-wide
on a cluster), difficulty low (needs `u` on one document), status `deployer` with a `gap`.
Redis is the authoritative store for unpersisted updates: every accepted frame is appended, and
a stream is trimmed only after compaction persisted it, which runs `worker.taskDebounce` (10 s
in the bin scripts, 120 s by default in the library) after the first write and takes as long as
the merge of the document takes. A writer pushing faster than one document compacts grows the
stream without bound. The recommended `volatile-lru` evicts only keys with a TTL - cached
responses, awareness and presence - so when memory runs out *writes fail for every org on that
Redis*. On a cluster that is the orgs of one shard, since an org's keys share a slot; but the
shard of `{orgs}` serves every org - while it refuses writes, no org is listed and nothing is
compacted, on any shard. There is no per-document or per-user byte budget. Awareness no longer
enters the stream (0.12.0), so cursor traffic does not grow it; presence costs 77 to 305 bytes
per connection. Deployer: size `maxmemory` for the peak unpersisted working set, enable AOF,
alert on stream length and memory, rate-limit at the proxy, and lower `maxDocSize`. Candidate
improvement: a per-stream length or byte cap that refuses further updates (`1013`) until
compaction catches up.

**T-18 Slow readers and outbound backpressure** - severity medium, difficulty low, status
`partial`. `maxBackpressure` is `1.2 × maxDocSize` per connection (600 MB by default) before
`closeOnBackpressureLimit` closes it: a client that never reads on a busy document makes the
server buffer up to that much; many such clients exhaust memory. The 120 s idle timeout does
not help - the socket is not idle. Deployer: lower `maxDocSize`; cap connections per IP at the
proxy.

**T-19 CPU and memory exhaustion through expensive reads** - severity medium, difficulty low,
status `partial`. Every websocket connect loads the full document from PostgreSQL/S3 plus the
whole live stream and merges it (no server-side document cache), then diffs it in the pool
against a client state vector of up to `maxDocSize / 10` (since 0.11 the answer is only what the
client lacks, and only a writer is sent the server's state vector). `changeset`, `activity`,
`rollback` and `prune` load the full-history document *and* the content map and run attribution
filtering and rendering in the pool; the response cache keys on the exact arguments, so a
`from` that moves by one millisecond per request never hits it. `GET /updated/v1/{org}` and
`GET /updated/v1` take a `limit` that defaults to 10000 and is not capped: one request with a
huge `limit` reads every changed document of the org from Redis and PostgreSQL and hands all of
them to one `filterAuthorizedDocuments` call (the default filter asks `getDocumentPermissions`
about the whole list). Mitigations: the pool keeps the event loop responsive, `maxQueue` sheds
load with `503`/`1013`, `taskTimeout` kills a runaway thread, `resourceLimits` keep a thread's
heap from taking the process down (unset by default - then a single pathological merge can OOM
the whole process), the plugin's timeout bounds it, and the listings need an `endpoint.updated`
grant. *tested:* `testComputeQueueLimit`, `testWorkerResourceLimits`. Deployer: set `maxQueue`
and `resourceLimits`, rate-limit per user at the proxy, keep the getters and filters cheap,
grant `endpoint.updated` to service accounts only.

**T-20 Pathological documents and compaction retry loops** - severity medium, difficulty
medium, status `partial`. A document whose merge is prohibitively expensive or never finishes
(T-06 c, deep nesting, enormous clocks) hurts every reader and the worker alike: compaction
fails or times out, the task is claimed again within twice `worker.taskDebounce` and retried
forever, holding one of `taskConcurrency` slots and reloading the document each time, while the
stream is never trimmed (T-17). A stream that holds a message of a type the worker does not know
is left alone on purpose (P-11) and grows the same way until a worker of the newer release runs
- which is why workers are upgraded before servers. Mitigations: `worker.taskTimeout` abandons
the task so it rotates between workers rather than pinning one; the pool's thread kill and
`resourceLimits`; operator tooling to stop the bleeding - `stream.disableCompaction`,
`stream.quarantine`, then `rollback` or hard delete. Deployer: alert on repeated task failures
per docRef and on `found a message of an unknown type`.

**T-21 Unbounded document and branch creation** - severity medium (storage, cost), difficulty
low, status `by design` pending creation gating. A write with ydoc `u` to a nonexistent docid
creates it, and `branch` is a free-form query parameter: with a plugin that grants per
document but ignores the branch (as the simpler documented examples do), one editor can create
unlimited branches, each with its own stream, rows and S3 objects; a plugin that grants by
pattern lets them create unlimited documents. Creation gating (`createMain`/`createBranch`) is
explicitly deferred in `proposals/permissions.md`. A document that only ever receives awareness
creates no stream and no task. Deployer: `getDocumentPermissions` must only grant branches and
docids the application knows about; enforce quotas in the application.

**T-22 Connection and reconnect storms** - severity medium, difficulty low, status
`deployer`. There is no connection limit; each upgrade is an `authenticate` plus a permissions
call against the integrator's backend, each successful one an initial sync (T-19), and each
listed connection one presence write when it opens and one when it closes. Amplifiers yhub
itself documents: `recheckAuth({ forceDisconnect: true })` on a busy document bounces every
client at once; a client that ignores `4401` retries into a `403` loop every few seconds; a
transient `1011`/`1013` makes well-behaved clients reconnect in lockstep; a server that fell
behind the stream closes the document's sockets with `1013`, and one whose pub/sub connection
was down for longer than `redis.minMessageLifetime` closes *all* of its sockets - after a Redis
failover, a cluster node's trouble or a network partition, every client of that server resyncs
at once (DEPLOYMENT.md, Redis Cluster / Redis Sentinel); a classic cluster reshard closes
writers with `1011`. A Redis outage is handled by reconnecting up to 1000 times and then
exiting the process (at once on refused credentials or a Redis that does not speak RESP3) -
availability is delegated to the orchestrator restarting it. Deployer: connection and handshake
rate limits at the proxy; backoff with jitter in clients; capacity in the auth backend;
`redis.minMessageLifetime` of at least 20 s; `cluster-require-full-coverage no` on a cluster.

### 9.5 Infrastructure and supply chain

**T-23 Compromised Redis, or any peer holding its credentials** - severity critical, difficulty
needs network or credential access, status `by design` (trusted, section 5). With Redis write
access an attacker: appends `ydoc:update:v1` entries with an arbitrary content map, **forging
attribution to any userid**; appends `prune:v1` to erase history or `ydoc:tombstone:v1` to
kick every client; appends `auth:check:v1 { forceDisconnect: true }`; writes awareness states
and presence entries under any `userid`; publishes notifications that promise clocks the stream
never reaches, so servers close the document's sockets with `1013` again and again; deletes or
renames streams, losing every unpersisted update; fills the task queues and the org indexes;
writes another version into `layout:{orgs}`, after which no server or worker starts; or appends
an undecodable entry, which fails every pull and every compaction of that document until the
entry is removed. Read access alone yields every unpersisted update, every cached
changeset/activity response, every awareness state and who is connected where. Deployer: Redis
on a private network with AUTH/ACL and TLS, not shared with untrusted applications; the prefix
is not a boundary.

**T-24 Compromised PostgreSQL or S3** - severity critical, difficulty needs credential or
network access, status `by design`. Full content disclosure and tampering; a swapped S3 object
or row is served if it decodes (no integrity or authenticity check); tombstones can be dropped
to resurrect documents or added to hide them. Least privilege yhub supports: the runtime
database user needs no DDL (`bin/init-db.js` is the only DDL), the S3 credentials need on one
bucket what the [README](README.md) lists - `s3:ListBucket`, `s3:GetObject`, `s3:PutObject`,
`s3:DeleteObject`, `s3:DeleteObjectVersion` for versioned buckets, `s3:AbortMultipartUpload` -
and `s3:CreateBucket` only unless the bucket is pre-provisioned; the multipart listing
permissions are no longer needed since 0.12.0. The SDK's credential chain lets S3 run on IAM
roles instead of keys. Deployer: private
networking, TLS, encryption at rest, backups with their own access control, credentials scoped
per environment.

**T-25 Integrator code as confused deputy** - severity high, difficulty depends on the
handler, status `deployer`. Custom endpoint handlers receive the whole `yhub` instance and can
call `deleteDoc({ hard: true })`, `unsafePersistDoc` (writes straight to storage, bypassing
stream and attribution), `pruneDoc`, `recheckAuth`, `agentTask` and `getPresence`. The framework
checks only the `endpoint` facet before a handler runs; `req.permissions` may be `null`;
`req.query` keys not declared in `$query` are raw strings; `bytes()`/`any()` hand over untrusted
bytes; permission objects read from a body or token must pass `sanitizePermissions` or they
carry their prototype. A handler that does a side effect before its facet check half-applies on
denial (the multiplex-atomicity invariant); a GET with side effects is reachable cross-site
(T-05 b); a handler that returns a whole-org `getPresence` answer discloses who works on
documents the caller cannot open (T-28). Agents (`agentTask`) act with the authority of their
`author` on whatever the prompt leads them to write. Deployer: section 10.

**T-26 Supply chain and build** - severity high, difficulty high, status `deployer`. yhub
loads native code: `uws` (prebuilt binaries for Node 26, pinned to a commit in
`package-lock.json`) and, only with `useYNative`, `@y-crdt/yn` (experimental, documented as not
for production). The S3 plugin moved from `minio`, whose newest release pinned dependencies with
security advisories (`npm audit --omit=dev` reported four, three high), to
`@aws-sdk/client-s3`. The Docker images install Node 26 from the nodesource script and run
`npm install`, not `npm ci`; `.dockerignore` keeps `.env` out of the image. CI runs third-party
actions, including an AI agent triggered by pull requests and issue comments, with read-only
repository permissions. Deployer: `npm ci` from the lockfile, dependency auditing, image
scanning, review workflow permissions before enabling them on a fork.

**T-29 Connection settings injected by the orchestrator** - severity low, difficulty needs the
right to create a Service in the namespace, status `mitigated`. Kubernetes sets
`<SERVICE>_PORT=tcp://<ip>:<port>`, `<SERVICE>_SERVICE_HOST` and `<SERVICE>_PORT_<n>_TCP*` in
every pod for every Service of the namespace, so a Service named `yhub-redis` would set
`YHUB_REDIS_PORT`. The bin scripts read every `*_PORT` with `parsePort`, which refuses a url
with the hint `enableServiceLinks: false`, no variable yhub reads has one of the other injected
shapes, and a part that disagrees with a connection url stops yhub instead of silently winning
(`bin/env-conf.js`). A neighbor can therefore keep yhub from starting, not redirect its
connections. *tested:* `testPortValues`, `testConflicts`. Deployer: `enableServiceLinks: false`
in yhub's pod spec.

### 9.6 Deletion and retention

**T-27 Erasure is best effort; resurrection paths** - severity medium (privacy, regulatory),
difficulty n/a, status `by design`, documented in API.md. A soft deletion keeps everything and
keeps compacting. A hard deletion drops rows immediately and hands S3 objects to the plugin,
which erases them 10 s later - and drops the erase if the process exits first or a retry
fails; inline blobs survive in WAL, replicas and base backups until they rotate; a versioned
bucket keeps versions the plugin has no record of; cached responses are dropped, quarantine
streams deleted. The document's stream is trimmed once its deletion notice is older than
`redis.minMessageLifetime` (since 0.12.0; it was the first compaction pass), so that every
server reads the notice. Writes after a deletion are not rejected at the Redis layer: a client
that has not noticed keeps appending until it is kicked, and those bytes sit in the stream until
trimmed. Awareness expires 30 s after its last change. A client's IndexedDB copy outlives the
deletion and re-syncs into a document later created under the same id. Deployer: a retention
sweeper (`getTombstones` then hard delete), bucket lifecycle rules, backup retention aligned
with the erasure promise, and the `4404` handler that clears local copies.

### 9.7 Presence

**T-28 Presence records who has which document open** - severity medium (personal data,
monitoring of employees), difficulty n/a for the operator, low for anyone a caller of
`getPresence` exposes the answer to, status `deployer` / `by design`. Since 0.12.1 every server
records every websocket of an authenticated user in the presence index, from open to close,
whether or not it ever sent awareness; there is no server-side option that turns it off, only
the client's `presence=false`. `yhub.getPresence` reads it without a permission (N-10): for a
list of documents, for a whole org, or as changes since a cursor. A whole-org answer names who
works on which document, also on documents the viewer cannot open; whoever stores the answers
builds a history of who read what. Integrity is the server's: entries carry the authenticated
`userid` (encoded, P-07), a client cannot list another user, and the users of a dead server
drop out 30 s after its last renewal. A client can open many sockets (each 77 to 305 bytes of
Redis, one renewal per document every 15 s) and is listed while connected even if idle; it can
also stay out of the index, which is why presence is not an access log. Mitigations: no REST
endpoint, the opt-out, an answer that holds only userids (no connection ids, counts or times).
Deployer: show a user only the documents that user may open (pass the answer through
`yhub.auth.filterAuthorizedDocuments`); tell users and give them the opt-out, or have every
client send `presence=false` where presence is not used; where users are employees, involve the
works council and make a data protection impact assessment before the answer is used to oversee
people ([API.md](API.md#yhubgetpresenceorg-opts), [proposals/presence-index.md](proposals/presence-index.md)).

## 10. Deployer and integrator responsibilities

The properties above hold only under these preconditions.

**Deployment**

* Never expose the shipped entrypoints or the standalone image to anything but an evaluation
  network (T-02); build your own entrypoint around `createYHub` with a real plugin.
* Terminate TLS in front of yhub; put Redis, PostgreSQL and S3 on a private network with
  authentication and TLS; never share the Redis instance or prefix with untrusted code (T-04,
  T-23, T-24).
* Provide at the proxy what yhub lacks: request body limits (T-14), connection and request
  rate limits per IP and per user (T-17, T-19, T-22), and client IP attribution (T-13).
* Set `server.maxDocSize` to the real maximum document size (T-16, T-18), `computePool.maxQueue`
  and `computePool.resourceLimits` (T-19), size Redis for the peak unpersisted working set with
  `volatile-lru` and AOF, and alert on stream length, memory and repeated compaction failures
  (T-17, T-20).
* Run Redis 7.0+ or Valkey 7.2+ with RESP3 and a `redis.minMessageLifetime` of at least 20 s
  (T-22). On a cluster set `cluster-require-full-coverage no` and treat the `{orgs}` shard as a
  dependency of every org (T-17).
* Upgrade workers before servers (P-11, T-20); from 0.11, stop every process, snapshot Redis and
  run `bin/migrate-redis.js` before starting 0.12.
* In Kubernetes set `enableServiceLinks: false` (T-29). Give credentials as url parts or inside
  the url to the bin scripts; a library user who puts them into `redis.url` or `postgres` keeps
  them in `yhub.conf` (P-09).
* Run `bin/init-db.js` with a privileged database user once; run servers and workers with one
  that has no DDL rights. Pre-create the bucket if the runtime credentials must not create one.
* Treat logs and presence as personal data (T-13, T-28); retain backups in line with the erasure
  promise you make (T-27); run a retention sweeper.

**Auth plugin**

* Build it with `createAuthPlugin`. A hand-written `AuthPlugin` subclass gets no answer checks,
  no prototype stripping and no timeout: it must normalize what it answers itself
  (`normalizeDocumentPermissions(createDocumentPermissions(..))` and friends), answer one entry
  per resource in order, and bound its own calls (T-01).
* Every getter must decide on every field of the resource - `org`, `docid`, *and* `branch` -
  and implement only the scopes the deployment serves; an unimplemented getter answers `500`,
  keep it that way rather than granting (T-01, T-21).
* A `filterAuthorized*` must agree with its getter; define one only for a cheaper check (T-01).
* Grant `endpoint` entries by name; reserve `'*': 'crud'`, the global `orgs` facet and
  `endpoint.updated` for service accounts. Grant `delete`, `history.rollback`, `history.prune`
  and `history.publish` to administrators only (T-09, T-12, T-19).
* Reading the live `req` must happen before the first `await` in `authenticate`; after it the
  uws request is gone. Deny with a value (`null`), never a throw; throws are infrastructure
  failures and answer `503`.
* Answer deterministically per resource and user, and cheaply: the getters are called once per
  request, per upgrade and per re-check, the filters once per page of a listing - with up to
  `limit` resources (T-19).
* Call `recheckAuth` wherever your application changes a grant; keep tokens short-lived;
  consult live state in the getters rather than token claims if revocation must take effect
  before the next reconnect (T-03).
* Userids are opaque strings embedded verbatim in attributions and awareness states. Do not put
  a comma in one: the `by` filter splits attribute values on `,`.
* With cookie or HTTP auth, configure an explicit origin allowlist and never `'*'`; set
  `SameSite=None; Secure` only where cross-site use is intended (T-05).

**Custom endpoints and import-API callers**

* Check every facet the handler needs with `checkPermissions` *before* the first side effect;
  `req.permissions` may be `null`; require `req.authInfo` yourself where identity matters (T-25).
* Keep GET side-effect free: requests without an `Origin` header pass the gate (T-05).
* Treat `req.query` (undeclared keys), `bytes()`, `any()` and JSON bodies as hostile; pass any
  permission object read from outside through `sanitizePermissions`.
* Expose `deleteDoc({ hard: true })`, `unsafePersistDoc`, `pruneDoc` and `recheckAuth` only
  behind named `endpoint` grants, if at all.
* Filter a `getPresence` answer to the documents the viewer may open before showing it, and
  store it only for a purpose of its own (T-28).
* Treat `insert:*`/`delete:*` custom attributions and every awareness field but `userid` as
  untrusted (T-07, T-08).

## 11. What counts as a vulnerability

A report describes a **vulnerability** in yhub when, under the trust assumptions of section 5
and the preconditions of section 10, an adversary from section 7 can

* read or change document content, history, attributions, versions or awareness beyond what
  the permission answer of the plugin allows (breaks P-01 to P-05, P-07);
* make a browser act in a visitor's session cross-site despite a closed or allowlisted CORS
  configuration (breaks P-06);
* attribute content, an awareness state or a presence entry to an identity other than the
  authenticated one through the public surface (breaks P-04) - custom attributions and the
  fields of an awareness state other than `userid` excluded (N-03, N-04);
* resurrect or read content yhub reported as hard-deleted through the API (breaks P-10);
* learn secrets or stack internals from responses or logs (breaks P-09);
* make yhub serve a document without updates it accepted, through the public surface or a
  documented upgrade path (breaks P-11);
* or cause a **denial of service** that meets all of: reachable through the public HTTP or
  WebSocket surface; cost to the attacker clearly below cost to the hub (one request, one
  frame or one connection does disproportionate damage, or a sub-linear number of them does);
  deterministic rather than a matter of capacity; and not already stated as a deployer
  responsibility in section 10 with the mitigation available there. T-14 meets this bar, and
  T-15 did before 0.12.0; "many clients send many updates" (T-17) does not - it is capacity,
  and section 10 owns it.

**Non-vulnerabilities, with the reason**

* *An auth plugin or custom endpoint that grants too much*, including a filter that disagrees
  with its getter or a hand-written subclass that answers malformed permissions. It is
  integrator code inside the trust boundary; yhub validates shape, not intent (section 2).
* *Anything reachable only with Redis, PostgreSQL or S3 credentials, or by a peer process.*
  Those are trusted components (section 5, T-23, T-24).
* *A writer destroying or distorting a document's content, including client-id squatting.*
  Write access is whole-document authority; the guarantee is attribution and recoverability
  (T-06, N-02).
* *Spoofed awareness fields or custom attributions*, and a writer overwriting another client
  id's awareness under its own `userid`. Not authenticated by design (N-03, N-04, T-08).
* *`getPresence` answering without a permission, or presence being recorded by default.*
  Documented (N-10, T-28); exposing the answer is the integrator's.
* *Stored content that is dangerous when rendered (script in a version name, in `custom`, in
  awareness, in the document).* yhub stores and returns bytes; the rendering application
  escapes.
* *A revoked user keeping a socket until `recheckAuth`.* Documented contract (T-03).
* *Data remaining after a soft deletion, or in backups after a hard one.* Documented
  best-effort semantics (T-27).
* *The demo plugin in `bin/conf.js` being open.* Documented evaluation-only configuration
  (T-02).
* *Exhaustion by volume: many connections, many documents, many large-but-allowed updates,
  a listing with a huge `limit` by a holder of `endpoint.updated`.* Capacity, owned by the
  deployer (N-01, section 10) - unless the asymmetric-cost rule above is met.
* *Missing TLS, cleartext tokens on an untrusted network.* Deployment (T-04).

Dispositions used in triage: `VULNERABILITY` (the rule above), `GAP` (a known entry of
section 13 - still welcome, likely a duplicate), `DEPLOYER` (section 10 carries it),
`BY-DESIGN` (section 8.2 or a `by design` entry above disclaims it), `OUT-OF-MODEL` (section 2
or an excluded adversary of section 7).

## 12. Severity calibration

| Severity | Examples |
|---|---|
| critical | an unauthenticated peer reads or writes any document; forged attribution through the public surface; a cross-document leak like the one T-11 fixed; code execution in the process from a frame or request |
| high | a bounded reader reconstructs history beyond its ray; an authenticated user reaches another org or branch the plugin denied; unauthenticated memory exhaustion with one request (T-14); cross-site action in a victim's session despite an allowlist; a client listed in presence or stamped into awareness as another user |
| medium | a per-document outage any granted user can repeat (what T-15 was before 0.12.0); a writer stalling an instance's event loop within configured limits (T-16); metadata that lets a denied user infer activity in a document (beyond T-12's documented cursor) |
| low | log content, timing differences that reveal existence of an id, behaviors already documented as residuals whose exploitation needs an unusual configuration |

Difficulty lowers a rating by at most one step when exploitation needs a grant most
deployments reserve for administrators (T-09) or a position inside the trusted perimeter.

## 13. Known gaps and residual risks

Open items this review recorded, in priority order:

1. **T-14** request bodies are buffered without a cap, auth rejections included - add a size
   limit and stop draining the body on rejection.
2. **T-17 / T-16** no per-stream or per-connection byte budget; the frame limit defaults to
   500 MB and inbound decoding, awareness parsing and fan-out merging run on the main thread.
3. **T-21** creation gating for documents and branches is deferred; the simpler documented
   plugin examples ignore `branch`.
4. **T-19** `computePool.resourceLimits` and `maxQueue` are unset by default, so one
   pathological merge can take the process down rather than one thread; the updated listings
   accept any `limit`.
5. **N-01** no rate limiting of any kind in-process; every control in this area is a proxy
   control.
6. **T-28** presence is recorded for every authenticated websocket unless the client opts out,
   and its read has no permission - by design, with duties for whoever reads it.
7. **T-07 / T-08** custom attributions and awareness fields other than `userid` are
   unauthenticated by design; the examples grant awareness `u` to read-only users.
8. **T-12** the `next` cursor of `GET /updated/v1/{org}`, the org clocks of `GET /updated/v1`
   and the deletion `404` reveal activity and deletion of documents the caller cannot read.

Resolved since the previous review: **T-15** (awareness poisoning) by the awareness store of
0.12.0, which parses every state on receipt.

Accepted residual risks: everything marked `by design` or `deployer` in section 9.

## 14. Maintenance and conditions that change this model

Review this document when any of the following changes: the auth funnel, `createAuthPlugin`'s
checks or the permission schema (`src/api.js`, `src/auth.js`, `src/permissions.js`); the
websocket message handler or the sync handshake (`src/server.js`); the CORS gate
(`src/cors.js`); a new built-in endpoint, stream message type or task type; the key layout,
its encoding or its version, or a Lua script (`src/redis/`, `src/stream.js`); the awareness or
presence store (`src/redis/awareness.js`, `src/redis/presence.js`); the cache key or asset path
encoding (`src/types.js`); the persistence plugin interface; how the bin scripts read the
environment (`bin/env-conf.js`); a new default in `createYHub`; or a dependency that executes
native code or talks to a store.

Planned work that invalidates sections above when it lands (see `proposals/permissions.md`):
**permission floors and the v2 multi-document sync** (one connection, many documents -
per-document revocation becomes a frame, not a close; bulk authorization changes T-19's cost
model); **creation gating** (resolves T-21); **the tag store** (yhub holding permission state
makes it an asset and PostgreSQL an authority, not just a store); **subdocuments and
inheritance** (new reachability between documents); **in-process body and stream limits**
(closes T-14, narrows T-16/T-17); **end-to-end encryption**, should it ever be offered (moves
the operator out of the trusted set).

### Revision history

* **2026-12-26, 0.12.1.** Reviewed against the releases 0.11.0, 0.12.0 and 0.12.1:
  * 0.11.0: the auth plugin became the `AuthPlugin` class with one getter per scope and batch
    filters, checked and bounded by `createAuthPlugin` (T-01, P-01, P-02, P-08, sections 5, 6,
    10); attribution times are stream time (P-04); the initial sync starts with the client's
    sync step 1 (P-03, T-19); the global org listing `GET /updated/v1` and the global `orgs`
    facet (T-12); the org listing pages through one filter call with an uncapped `limit`
    (T-19).
  * 0.12.0: the Redis layer was rebuilt - per-org keys with the cluster hash tag `{<org>}`,
    Redis Cluster and Sentinel, pub/sub notifications instead of polling (sections 1, 4, T-17,
    T-22, T-23; the hash tag listed as planned work in the previous revision landed); awareness
    became stored state stamped with the writer's `userid` and parsed on receipt (T-08, T-15
    resolved, T-16); the key layout version and the worker's handling of unknown message types
    (P-11, T-20); credentials leave every url and are refused once (P-09); the `YHUB_*`
    environment and its Kubernetes guards (T-29); the S3 plugin moved to `@aws-sdk/client-s3`
    (T-24, T-26); Node 26 and RESP3 are required.
  * 0.12.1: the presence index and `yhub.getPresence` (T-28, N-10, sections 3, 8, 10).
* **2026-11-06, 0.10.x.** First version.
