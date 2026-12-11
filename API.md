# Y/hub API Documentation

Y/hub is a collaborative document backend built on Yjs. It implements the standard y-websocket protocol and extends it with attribution, history management, and selective undo/redo capabilities.

---

## REST API

Every request is authenticated by the auth plugin's `authenticate` function and authorized
against the permission object its `get[Scope]Permissions` function answers for the route's scope
— see [Permissions](#permissions).

It is assumed that all documents can be identified by a unique `{org}/{docid}`
combination. Furthermore, all "body" content is encoded via lib0/encoding's
`encodeAny` by default. All binary data in parameters is encoded via base64.
Clients without a lib0 decoder can opt into json per request — see
[JSON encoding](#json-encoding).

### WebSocket

The standard WebSocket backend that is compatible with y-websocket, and TipTapProvider.

For each Yjs document, there is always a gc'd version, and a non-gc'd version.
Optionally, you may fork the document to a branch, which users can use for
implementing suggestions. Branched documents have a gc'd version and a non-gc'd
version as well.

* `ws://{host}/api/ws/v1/{org}/{docid}` parameters: `{ gc?: boolean, branch?: string, customAttributions?: string, presence?: boolean }`
  * `gc=true` (default): standard garbage-collected document
  * `gc=false`: full document history which can be used to reconstruct editing history.
  * `branch="main"`: (default) The default branch-name if not specified otherwise. Omitting
    `?branch` selects it; a present-but-empty `?branch=` is refused with `400 invalid branch`.
  * `branch=string`: Optionally, define a custom branch. Changes won't be automatically synced with other branches.
  * `customAttributions=string`: optional comma-separated `key:value` pairs (e.g. `source:ai,model:gpt4`). All updates sent through this connection will include these custom attributions in the contentmap, stored as `insert:<key>` / `delete:<key>` attribution attributes alongside the standard ones.
  * `presence=false`: the connection is not listed by [`yhub.getPresence`](#yhubgetpresenceorg-opts). Without the parameter, or with any other value, it is.

The initial sync starts with the client's sync step 1, which `@y/websocket` sends on connect;
every message a client sends before it is ignored. Until its initial sync a connection misses
[permission re-checks](#yhubrecheckauthdocref-opts); the initial sync replays them from the
stream, which keeps them only for `redis.minMessageLifetime`. So an initial sync that reads the
stream later than a third of it after connecting (a late sync step 1, or a slow document load)
asks `getDocumentPermissions` again unconditionally. The server answers with its own sync step 1
(only on connections that may write), then with the part of the document the client lacks as
sync step 2, so a reconnecting client doesn't download the document again. Because the server's
step 1 comes first, a client without state answers it with an empty update. Updates are accepted
only from that answer on: the server sends its step 1 once the initial sync checked the
document's deletion and the permissions. An update sent before it is dropped and isn't lost —
the server's step 1 predates it, so the answer carries it. A client that
already holds the document re-sends every delete it knows (a state vector can't describe
deletes); the deletes the server had already accepted are not appended again, so a reconnect
neither adds attributions nor lists the document in [updated documents](#updated-documents).
Later sync step 1 messages (`@y/websocket`'s `resyncInterval`) are ignored: every update reaches
the client through the stream.

Permissions on the socket (see [Permissions](#permissions)): the websocket route is the endpoint
named `ws` in the `endpoint` facet (resolved through `'*'` like any other name). The upgrade
requires ydoc `r` and `endpoint.ws` `r`, and `gc=false` additionally requires full history access
(`history.from === 0`) — refused with `403`, never silently downgraded to `gc=true`. An anonymous
caller (see [Anonymous callers](#contracts)) may not hold the write — ydoc `u` together with
`endpoint.ws` `u` — because attributions carry the userid, so that upgrade is refused with `401`
after the permission check. After the upgrade each message is gated by its own facets: doc
updates require ydoc `u` and `endpoint.ws` `u`, awareness states awareness `u` alone (each
dropped independently — a read-only connection with awareness `u` still broadcasts cursors), and
awareness states are only relayed to connections holding awareness `r`.

Awareness: the server holds the current awareness state of every client of a document (in Redis,
for 30 seconds after its last change — the `outdatedTimeout` of `@y/protocols/awareness`). A
connecting client is sent these states. Every state is stamped with the `userid`
of the connection that wrote it (`null` for an anonymous one): `userid` is a reserved top-level
property of an awareness state, and a client's own value is overwritten. A client can still write
another client id's state, but that state then carries the writer's `userid`, so nobody can appear
as another user. A state that is not a JSON object (`setLocalState('online')`, an array) has
nowhere to hold the `userid` and is replaced by `{ userid }`.

Presence: next to awareness, and independent of it, the server records which users are
connected to which documents: every websocket of an authenticated user, from the moment it opens
until it closes, whether or not it ever sent an awareness state.
[`yhub.getPresence`](#yhubgetpresenceorg-opts) reads that. A connection that connects with
`presence=false` is not recorded, and neither is an anonymous one. The parameter is read at the
upgrade, like `gc`, and holds for the life of the socket.

### Errors

Every yhub error is either **transient** — retry with backoff — or **permanent** — retrying
yields the same result until the app acts. Classification is by range, so clients stay correct
when codes are added:

* **WebSocket:** reconnect with backoff — unless `code >= 4400 && code < 4500`, or the code is one
  of the standard permanent codes `1002` `1003` `1008` `1009`, then stop.
* **REST:** retry `5xx` and `429` with backoff; every other `4xx` is permanent.

#### WebSocket close codes

| Close code | Meaning | Reconnect? |
|---|---|---|
| `4400`–`4499` | permanent yhub errors — `4401` permission revoked: the permissions the socket consumes (the ydoc mask, the awareness mask, the effective `ws` endpoint mask, or `gc=false`'s full-history requirement) changed on a re-check (see [`yhub.recheckAuth`](#yhubrecheckauthdocref-opts); exported as `wsCloseAuthRevoked`), `4404` document deleted (see [`yhub.deleteDoc`](#yhubdeletedocdocref-opts); exported as `wsCloseDocDeleted`) | no — act first (e.g. re-authenticate, or drop the local copy), then reconnect deliberately |
| `4500`–`4599` | transient yhub errors — `4503` server shutting down (see [`yhub.destroy`](#yhubdestroyopts); exported as `wsCloseDraining`) | yes — another instance behind the load balancer takes the connection |
| `1009` | permanent error — message too big: the client's sync step 1 carries a state vector of 10% of `server.maxDocSize` or more (see [`createYHub`](#createyhubconfig)) | no — a new connection sends the same state vector; raise `server.maxDocSize` |
| `1011` | internal error — initial sync, message handling, or stream relay failed | yes |
| `1013` | try again later — backpressure limit exceeded, `getDocumentPermissions` threw or exceeded the auth plugin's timeout during a re-check (the permission backend is down, not the grant revoked), the initial sync found the compute queue full (see `computePool.maxQueue` in [`createYHub`](#createyhubconfig)), or the server fell behind on the document: updates it was notified of are no longer in Redis, or its Redis pub/sub connection was down for longer than `redis.minMessageLifetime`. It does not repair that in place — the client reconnects and syncs again | yes |
| `1002` `1003` `1008` | other standard permanent codes — yhub never sends them | no |
| *(none)* | closed without a close frame — the client reports `1006` (`@y/websocket` reports `event = null` to `connection-close` when its own socket timeout closed a dead link) | yes |

A missing close frame is routine: a server that was killed instead of shut down with
[`yhub.destroy`](#yhubdestroyopts) (or whose clients did not acknowledge `4503` within `drainMs`),
the 120s idle timeout (pings are sent automatically — only a dead link times out), and network or
proxy failures. Always transient.

A denied upgrade is HTTP, never a close code: `401` a credential the auth plugin rejected, or an
anonymous caller granted ydoc `u` (writing needs an identity), `403` insufficient access
or an origin the CORS config does not allow (see [CORS](#cors)),
`503` the auth plugin failed or exceeded its timeout (`auth timeout`) — or the status of a
branded `apiError` it threw, e.g. `503` while its backend is down. Browsers can't observe upgrade
statuses — the client only sees a failed connection attempt. `4401` is the explicit stop signal; a client that ignores it reconnects into a `403`
loop against your auth backend.

`@y/websocket` applies these rules by default (see its `shouldReconnect` option): on a permanent
close code it stops reconnecting and emits `closed`. The provider is idle, not destroyed —
`provider.connect()` resumes it once the app acted:

```js
provider.on('closed', ({ code, reason }) => {
  // e.g. 4401 permission revoked: re-authenticate, then reconnect deliberately
  // await refreshToken()
  // provider.connect()
})
```

Versions before `4.0.0-rc.4` reconnect after every close, regardless of code — call
`provider.disconnect()` from a `connection-close` handler instead.

Future yhub close codes follow the band rule: the band is normative, the trailing digits are an
HTTP mnemonic only — a retryable rate-limit close would be `45xx`, never `4429`.

#### REST status codes

Error responses carry a lib0-any encoded `{ error: string, ...extra }` body (see
[Return values](#return-values)) — json instead when the request sent
`Accept: application/json` (see [JSON encoding](#json-encoding)).

| Status | Sent when | Retry? |
|---|---|---|
| `400` `404` `409` `413` `422` | caller mistake — invalid body or query (`code: 'invalid-body'` / `'invalid-query'`), a rollback or prune without a filter (`code: 'missing-filter'`), missing resource, conflict, payload too large | no — fix the request |
| `401` `403` | `401`: the auth plugin rejected a presented credential (a branded `apiError(401)`), or an anonymous caller tried to write the document or a named version (`code: 'unauthenticated'` — attributions carry the userid; see [Anonymous callers](#contracts)); `403`: no access | no — obtain fresh credentials, then send a new request |
| `403` with `code: 'missing-permission'` | the caller is authenticated but its permissions don't contain what the request requires — the message reads `requires permission {...}` and the `required` field carries the request's whole requirement as a permission object of the route's scope, e.g. `{ type: 'permissions:document:v1', ydoc: '--u-' }` or `{ type: 'permissions:document:v1', delete: ['hard'] }`; changeset/activity name the clamped ray start, `history: { from }` — the query's `from` limited to the granted ray (see [Permissions](#permissions)). Only [updated orgs](#updated-orgs) omits `required` | no — the grant must change first |
| `403` with `code: 'origin-not-allowed'` | the page's origin is not allowed by `server.cors` (see [CORS](#cors)) — always json | no — fix the server's cors config, not the credentials |
| `429` | rate limited — yhub itself never sends this; reserved for proxies and custom endpoints | yes — back off first |
| `500`–`599` | server-side failure — `500` internal error (`code: 'internal-error'`), `503` the auth plugin failed (`code: 'auth-unavailable'`) or exceeded its timeout (`code: 'auth-timeout'`), or the compute queue is full (`code: 'compute-queue-full'`, see `computePool.maxQueue` in [`createYHub`](#createyhubconfig)) | yes |

### JSON encoding

The lib0-any encoding is the default because it round-trips types json can't (binary data,
`undefined`). Clients that prefer json opt in per request — the default never changes:

* **Responses**: send `Accept: application/json` (the literal media type — a generic `*/*` does
  *not* opt in). Object results — including error bodies and the pre-encoded changeset/activity
  responses — are served as `application/json` instead of `application/x-lib0any`. String
  (`text/plain`) and raw byte (`application/octet-stream`) responses are unaffected.
* **Request bodies**: send `Content-Type: application/json` to an endpoint that declares a
  [`$body` spec](#request-body-body) — all built-in body-accepting endpoints (`ydoc` PATCH,
  `rollback`, `prune`) do. Fields declared as `s.$uint8Array` accept base64 strings and arrive in
  the handler as real `Uint8Array`s. Without the json content type, the body is lib0-any-decoded
  and validated against the spec without coercion.

Values are mapped to json as follows:

| Value | JSON |
|---|---|
| `Uint8Array` / `Buffer` (any nesting depth) | base64 string — decode with `buffer.fromBase64` (`lib0/buffer`) |
| `bigint` | decimal string |
| `undefined` | `null`, the key is preserved |
| `Date` | epoch milliseconds number |

In json request bodies, binary fields take canonical padded base64. Omit absent optional fields
rather than sending `null`.

```js
// json client - no lib0 required
const res = await fetch(`/api/ydoc/v1/${org}/${docid}`, { headers: { Accept: 'application/json' } })
const { doc } = await res.json() // doc is a base64 string
await fetch(`/api/ydoc/v1/${org}/${docid}`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ update: updateAsBase64 })
})
```

### Ydoc

Retrieve and update the Yjs document via REST API.

Every doc-scoped endpoint takes `?branch`. Omitting it addresses `main`; a present-but-empty
`?branch=` is refused with `400` and `{ code: 'invalid-branch' }` before authentication runs — an
empty branch is never a meaningful namespace, and serving it would silently split the document
away from `main`. An org name is a nonempty string: a path with an empty `{org}` segment matches
no route and answers `404`.

#### GET /api/ydoc/v1/{org}/{docid}

Retrieve the current state of the Yjs document.

Access: ydoc `r`; `?awareness=true` additionally requires awareness `r`, and `?gc=false` full
history access (`history.from === 0`) — the non-gc document *is* the full history, so a bounded
history ray refuses with `403` instead of silently downgrading.

* `GET /api/ydoc/v1/{org}/{docid}` parameters: `{ gc?: boolean, branch?: string, awareness?: boolean }`
  * `gc=true` (default): retrieve the garbage-collected document
  * `gc=false`: retrieve the full document history (non-gc version)
  * `branch="main"` (default): the branch to retrieve
  * `awareness=true`: also include the document's awareness state — the clients that are present — in the response (default: omitted)
  * Returns `{ doc: Uint8Array, awareness?: Uint8Array }`. `doc` is the encoded Yjs document update. `awareness`, when requested and non-empty, contains the bare awareness update bytes (same format as `encodeAwarenessUpdate(...)` and as the `awareness` field accepted by `PATCH /api/ydoc/v1`) — directly consumable by `applyAwarenessUpdate`. Omitted when the document has no awareness state.
  * A deleted document answers `404 Not Found` with `{ error: 'Not Found', code: 'doc-deleted' }`. The `code` matters: a docid that was never written answers `200` with an empty document, so it is the only way to tell "deleted" from "never existed".

#### DELETE /api/ydoc/v1/{org}/{docid}

Delete a document.

Access: the `delete` facet must contain the requested kind — `'soft'` for the default, `'hard'`
for `?hard=true`. Deletion is never implied by a write mask; it is granted by name (see
[Permissions](#permissions)).

* `DELETE /api/ydoc/v1/{org}/{docid}` parameters: `{ branch?: string, hard?: boolean }`
  * `branch="main"` (default): the branch to delete. **Deletion is per branch** — deleting a document with all of its branches means deleting each of them.
  * `hard=false` (default): performs a *soft* deletion: the document stops being readable, connected WebSocket clients are disconnected, but its content is left untouched and can be brought back with [`yhub.restoreDoc`](#yhubrestoredocdocref).
  * `hard=true`: additionally clears the stream and erases every row and asset right away. **Irreversible** — requires the `'hard'` grant, and is equivalent to [`yhub.deleteDoc(docRef, { hard: true })`](#yhubdeletedocdocref-opts).
  * Returns `{ deletedAt: number, hard: boolean, by: string|null }`. `deletedAt` is the unix-ms timestamp of the deletion.
  * Idempotent: deleting an already-deleted document answers `200` with the record that is already there, and the original `deletedAt` is never moved by a retry.

After a deletion every endpoint that reads the document answers `404` — `GET`/`PATCH /api/ydoc/v1`, `rollback`, `prune`, `changeset`, `activity`, `version`, and any custom endpoint that calls `yhub.getDoc`. Responses cached before the deletion are dropped as part of it, so the `404` is immediate rather than delayed by `cacheTtl`.

#### PATCH /api/ydoc/v1/{org}/{docid}

Update the Yjs document with new changes.

Access: `update` requires ydoc `u` (which also creates the document on that branch when absent),
checked before anything is applied — a refusal writes nothing. `awareness` needs awareness `u`
and is otherwise dropped rather than refused, like a cursor sent over a socket without the bit:
an awareness-only body passes on awareness `u` alone, and without it answers `200` with nothing
written.

* `PATCH /api/ydoc/v1/{org}/{docid}` body: `{ update?: Uint8Array, awareness?: Uint8Array, customAttributions?: Array<{ k: string, v: string }> }` parameters: `{ branch?: string }`
  * `update`: optional Yjs update. Appended to the document's stream as-is, like an update sent over a socket: content the document already holds keeps its original attribution, and only content the server sees for the first time is attributed to the authenticated user. **Send a delta** — `Y.encodeStateAsUpdate(ydoc, Y.encodeStateVectorFromUpdate(doc))` against the `doc` you fetched — rather than the whole document: a whole-document body is stored, compacted and fanned out to every connected client in full.
  * `awareness`: optional awareness update bytes — the bare output of `encodeAwarenessUpdate(awareness, clientIds)` from `@y/protocols/awareness` (no `messageAwareness` wire-format prefix). Stored and distributed to connected clients like presence sent over a WebSocket: each state is stamped with the caller's `userid` (`null` for an anonymous caller), and a state that redis does not accept — a clock that is not higher than the stored one — changes nothing.
  * `customAttributions`: optional array of key-value pairs to attach as custom attributions to the `update`'s changes. Stored as `insert:<key>` / `delete:<key>` attribution attributes alongside the standard ones. Has no effect when only `awareness` is supplied.
  * `branch="main"` (default): the branch to update
  * At least one of `update` or `awareness` must be present; an empty body returns `400 { code: 'invalid-body' }`.
  * Changes are distributed to connected WebSocket clients.
  * Returns `{ success: true, message: string }` on success.
  * The body is lib0-any-encoded by default; with `Content-Type: application/json` it is json with `update`/`awareness` as base64 strings (see [JSON encoding](#json-encoding)).

#### Example

```javascript
import * as Y from 'yjs'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'

// Retrieve the current document
const getResponse = await fetch('/api/ydoc/v1/my-org/my-doc-id')
const getBuffer = await getResponse.arrayBuffer()
const getDecoder = decoding.createDecoder(new Uint8Array(getBuffer))
const { doc } = decoding.readAny(getDecoder)

// Apply the remote state to a local document
const ydoc = new Y.Doc()
Y.applyUpdate(ydoc, doc)

// Make local changes
ydoc.getText('content').insert(0, 'Hello World')

// Encode only what changed since the fetched state and send it
const update = Y.encodeStateAsUpdate(ydoc, Y.encodeStateVectorFromUpdate(doc))
const encoder = encoding.createEncoder()
encoding.writeAny(encoder, { update })
const body = encoding.toUint8Array(encoder)

const patchResponse = await fetch('/api/ydoc/v1/my-org/my-doc-id', {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/octet-stream' },
  body
})
```

### Rollback

Rollback all changes that match the pattern. The changes will be distributed via
websockets.

Access: `history.rollback` (granted by name inside the history facet), and the requested range
must be contained in the granted history ray: `from` must be `>= history.from` unless the grant
is full history (`from: 0`). Filter-only bodies (`by`, `contentIds`, ...) select content from any
time, so their requested range is unbounded — refused with `403` for bounded rays, never
silently clamped.

* `POST /api/rollback/v1/{org}/{docid}` body: `{ from?: number, to?: number, by?: string, contentIds?: Y.ContentIds, customAttributions?: Array<{ k: string, v: string }>, withCustomAttributions?: Array<{ k: string, v: string }> }`
  * `from`/`to`: unix timestamp range filter — non-negative integers (`400` otherwise); `to` is lifted to the clamped `from`, so it never lies below the granted ray
  * `by=string`: comma-separated list of user-ids that matches the attributions
  * `contentIds`: Changeset that describes the changes between two versions.
  * `customAttributions`: optional array of key-value pairs to attach as custom attributions to the rollback changes themselves (the undo operation).
  * `withCustomAttributions`: optional array of key-value pairs to filter which changes to undo. Only changes whose attributions match all specified key-value pairs will be rolled back.

#### Example

* Rollback all changes that happened after timestamp `X`: `POST /api/rollback/v1/{org}/{docid}?from=X`
  * This reverts the document to a specific version: pass `from: t + 1` to restore the
    [named version](#versions) at `t`.
* Rollback all changes from user-id `U` that happened between timestamp `X` and `Y`: `POST /api/rollback/v1/{org}/{docid}?by=U&from=X&to=Y`
  * This call enables you to undo all changes within a certain editing-interval.
* Rollback all changes of a certain user between two versions: `POST /api/rollback/v1/{org}/{docid}` body: `{ by: userid, contentIds: Y.createContentIdsFromDocDiff(prevYDoc, nextYDoc) }`

### Changeset

Visualize attributed changes using either pure deltas or by retrieving the
before and after state of a Yjs doc. Optionally, include relevant attributions.

Access: the `history` facet — `from` is silently clamped to the granted ray
(`max(query.from, history.from)`). `?ydoc=true`/`?delta=true`/`?diff=true` additionally require
ydoc `r`: the rendered snapshot reconstructs the document from before any ray, so the ray bounds
the *attributions*, never the content.

* `GET /api/changeset/v1/{org}/{docid}` parameters: `{ from?: number, to?: number, by?: string, ydoc?: boolean, contentIds?: Y.ContentIds, delta?: boolean, diff?: boolean, attributions?: boolean, withCustomAttributions?: string }`
  * `from`/`to`: unix timestamp range filter — non-negative integers (`400` otherwise); `to` is lifted to the clamped `from`, so it never lies below the granted ray
  * `by=string`: comma-separated list of user-ids that matches the attributions
  * `withCustomAttributions=string`: filter by custom attributions using `key:value` pairs, comma-separated (e.g. `source:import,tag:v2`). Only changes matching all specified attributions are included.
  * `contentIds`: Changeset that describes the changes between two versions. @todo not implemented
  * `ydoc=true`: include the encoded document **as it was at `to`** — a single partially garbage-collected Yjs update. Deleted content outside the attribution window is gc'd; in-range deletes are kept restorable.
  * `delta=true`: include the delta representation — the document at `to` with the in-range attributions highlighted.
  * `diff=true`: include **the change alone**, keyed by root type the way `Y.diffDocsToDelta` is: `{ type: 'delta', attrs: { [rootName]: { type: 'modify', value } } }` where each `value` is what `observeDeep` would report for that root over the window — `retain`/`insert`/`delete` for text and arrays, only the changed keys for maps (`setAttr`/`deleteAttr`), `modify` for nested types — positioned in the document as it stood at `to`. The unnamed root (`doc.get()`) is the key `''`. Content inserted *and* deleted inside the window is omitted, roots the change does not touch are absent, and the whole field is `null` when nothing in the window matches. This is what to filter on a path or range with ("tell me when this cell changes") without reading the document. Unlike `delta`, which renders the unnamed root only, `diff` covers every root type. Known gap in the renderer: a map key that is overwritten *and then deleted* within one window renders no `deleteAttr`.
  * `attributions=true`: include the attributions `ContentMap`.
  * Returns `{ t: number, ydoc?: Uint8Array, attributions?: Y.ContentMap, delta?: Delta, diff?: Delta|null }`, served as `application/x-lib0any` (json on `Accept: application/json`, binary fields as base64 — see [JSON encoding](#json-encoding)).
    * `t` is always present: the document's **last-change clock**, the unix ms of the stream id of the last message that changed it (an update or a prune) — the same number the [updated documents](#updated-documents) listing reports. A poller stores it per document and passes it as the next `from`. A cached response (`redis.cacheTtl`) repeats the `t` it was computed with, so polling faster than the ttl can fetch a document once more than needed — never fewer times.

The `ydoc` is the document at `to`; its alive content already *is* that point-in-time state, so you render its differences by applying it to a `gc: false` doc and overlaying the `attributions` with an `AttributionsRenderer` (see [Rendering with AttributionsRenderer](#rendering-with-attributionsrenderer)).

#### Example: visualize editing trail of the past day

* Retrieve activity `GET /api/activity/v1/{org}/{docid}?from={now-1day}`
* Optionally, bundle changes that belong to each other: `[1, 2, 70, 71] ⇒ [2, 71]` - because `1,2` and `70,71` belong to each other.
* For each timestamp: `GET /api/changeset/v1/{org}/{docid}?from=timestamps[I - 1]&to=timestamps[I]&delta=true&attributions=true`
* The `delta` renders the document as it was at `to`, with the changes attributed to the `[from, to]` interval highlighted.

### Activity

Retrieve all editing-timestamps for a certain document. Use
the activity API and the changeset API to reconstruct an editing trail.

Access: the `history` facet, with the same clamping and ydoc-read rule as
[changeset](#changeset). [Named versions](#versions) are included when the caller also holds
`history.version` `r`.

* `GET /api/activity/v1/{org}/{docid}` parameters: `{ from?: number, to?: number, by?: string, limit?: number, order?: string, group?: boolean, groupByUser?: boolean, groupMaxGap?: number, groupMaxDuration?: number, groupExclude?: string, delta?: boolean, withCustomAttributions?: string, customAttributions?: boolean, contentIds?: string, versions?: boolean }`
  * `from`/`to`: unix timestamp range filter — non-negative integers (`400` otherwise); `to` is lifted to the clamped `from`, so it never lies below the granted ray
  * `by=string`: comma-separated list of user-ids to filter by
  * `withCustomAttributions=string`: filter by custom attributions using `key:value` pairs, comma-separated (e.g. `source:import,tag:v2`). Only changes matching all specified attributions are included.
  * `contentIds=string`: base64-encoded `Y.ContentIds` binary. When provided, only activity entries whose content intersects the given content set are returned. Encode via `buffer.toBase64(Y.encodeContentIds(contentIds))` (`import * as buffer from 'lib0/buffer'`).
  * `limit=number`: maximum number of entries to return
  * `order='asc'|'desc'`: `"asc"` (oldest first) or `"desc"` (newest first, default)
  * `group=boolean`: bundle consecutive changes from the same user into a single entry (experimental)
  * `groupByUser=boolean`: whether an entry may only cover one author (default: `true`). With `false`, consecutive changes merge regardless of who made them — `groupMaxGap`/`groupMaxDuration` alone decide the grouping — and the entry's `by` becomes a deduplicated array of every contributing user-id, in the order they first appear. The array is returned whenever `groupByUser=false`, even for a single author (`['user1']`), and holds `null` for changes with no recorded author (`[null, 'user1']`). Each entry's `attributions`/`delta` then keep every change's own author and timestamp instead of the uniform stamp described below. Note that `group=false` still merges changes within the same millisecond, so with `groupByUser=false` two users editing in the same millisecond share an entry. Only applies when grouping is enabled.
  * `groupMaxGap=number`: maximum time gap (in milliseconds) between consecutive changes by the same user that still merges them into a single entry (default: `1000`). Only applies when grouping is enabled.
  * `groupMaxDuration=number`: maximum total span (in milliseconds) of the changes of a grouped entry. A change is not merged into a group if the resulting span would exceed this value (default: unlimited). An entry closed by a named version reports the version's time as its `to`, so `entry.to - entry.from` may exceed it. Only applies when grouping is enabled.
  * `groupExclude=string`: comma-separated user-ids exempt from grouping — their consecutive changes stay individual entries while other users group normally. Only applies when grouping is enabled.
  * `delta=boolean`: include a delta representation for each activity entry — the document at that entry's `to`, with the entry's changes highlighted.
  * `ydoc=boolean`: return a single shared partially-gc'd document for the whole list, plus per entry a `renderedContent` IdSet (= content alive at the entry's `to`). The response shape becomes `{ ydoc, activity }`. Render any entry client-side by applying `ydoc` to a `gc: false` doc and overlaying an `AttributionsRenderer` with that entry's `renderedContent` (and `attributions`) — see [Rendering with AttributionsRenderer](#rendering-with-attributionsrenderer).
  * `attributions=boolean`: include each entry's attribution `ContentMap` (as `attributions: Uint8Array`).
  * `customAttributions=true`: include the list of custom attributions associated with each activity entry. When enabled, each entry includes a `customAttributions` field containing deduplicated `{ k, v }` pairs collected from the underlying attribution attributes (e.g. `insert:<key>`). When grouping is enabled, custom attributions from merged entries are combined and deduplicated.
  * `versions=boolean`: cut the activity at the [named versions](#versions) in `[from, to]` (default: `true` when the caller holds `history.version` `r`, `false` otherwise — an explicit `versions=true` without that grant is refused with `403`). No entry spans a version: the entry holding the last change up to and including the version's time `t` ends at `to: t` and carries it as `version` — however far past `groupMaxGap` that change lies. A version without a change since the previous one (or since `from`, or without a change matching the filters) is an entry of its own, flagged `isEmpty`: `{ from: t, to: t, by: null, version, isEmpty: true }` (`by: []` with `groupByUser=false`, `customAttributions: []` when requested). `isEmpty` is absent on every other entry. Filters never hide a version. `limit`/`order` count these entries like any other.
  * Returns `{ activity: Array<{ from: number, to: number, by: string|Array<string?>|null, delta?: Delta, renderedContent?: Uint8Array, attributions?: Uint8Array, customAttributions?: Array<{ k: string, v: string }>, version?: Version, isEmpty?: true }>, ydoc?: Uint8Array }`. The top-level shape is stable regardless of `ydoc`. Served as `application/x-lib0any` (json on `Accept: application/json`, binary fields as base64 — see [JSON encoding](#json-encoding)).
    * `ydoc` is present only when `ydoc=true`; `renderedContent` on each entry only when `ydoc=true`; `attributions` only when `attributions=true`; `customAttributions` only when `customAttributions=true`.

### Rendering with `AttributionsRenderer`

Both APIs return Yjs updates plus attribution metadata that you render with `@y/y`'s
`AttributionsRenderer`. Always apply the returned document to a **`gc: false`** doc so deleted
content can be restored for the diff.

**Changeset** — the returned `ydoc` is already the document at `to`, so the `attributions` alone
render the diff (its alive content is the point-in-time baseline):

```js
import * as Y from '@y/y'
const doc = new Y.Doc({ gc: false })
Y.applyUpdate(doc, changeset.ydoc)
const delta = doc.get().toDelta({
  renderer: Y.createAttributionsRenderer(Y.decodeContentMap(changeset.attributions))
})
```

**Activity** — one shared `ydoc` is re-projected to each entry's moment via that entry's
`renderedContent` (the content alive at the entry's `to`):

```js
const doc = new Y.Doc({ gc: false })
Y.applyUpdate(doc, res.ydoc)
const root = doc.share.keys().next().value || ''
res.activity.forEach(entry => {
  const renderer = Y.createAttributionsRenderer(
    Y.decodeContentMap(entry.attributions),
    { renderedContent: Y.decodeIdSet(entry.renderedContent) }
  )
  const delta = doc.get(root).toDeltaDeep({ renderer })
})
```

When `delta=true`, the server performs exactly this rendering and returns the result as
`changeset.delta` / `entry.delta`. The changeset's `diff=true` is the other rendering: not the
document with the changes highlighted, but the change alone, as `observeDeep` would report it.

### Updated documents

Which documents of an org changed, and when — the trigger for anything that reacts to edits
(automations, agents, search indexers, a "recently edited" list). Everything else yhub emits is
tied to compaction and therefore up to `worker.taskDebounce` late; this listing sees a write the
moment it is appended, on every write path (websocket, `PATCH /ydoc`, agents), once for the whole
fleet, and for documents nobody has open.

Access: the org `endpoint` facet (`endpoint.updated` `r` in the `permissions:org:v1` answer),
**plus** ydoc `r` per listed document — the endpoint hands every candidate of the page to the
plugin's [`filterAuthorizedDocuments`](#batch-checks-filterauthorizeddocuments) in one call (by
default answered from `getDocumentPermissions`) and lists only the documents it answers. A failing
plugin fails the request with `503` rather than dropping documents.

* `GET /api/updated/v1/{org}` parameters: `{ since?: number, limit?: number }`
  * `since=number`: unix ms, exclusive — documents whose last change is after it (default: `0`, everything)
  * `limit=number`: page size, at least `1` (default: `10000`). Soft: a page never splits a millisecond, so it runs past `limit` when more documents changed in the millisecond at its end
  * Returns `{ docs: Array<{ docid: string, branch: string, t: number }>, next: number }`, oldest first. `t` is the document's **last-change clock** — the unix ms of the stream id of the last message that changed it: an update, a prune, or its deletion — the same number [changeset](#changeset) returns as `t`. `next` is the cursor for the following page (the last `t`, or `since` when nothing changed after it). Served as `application/x-lib0any` (json on `Accept: application/json`).

**Paging and polling.** Request `since=next` until `next` comes back equal to the `since` you sent
(caught up), then poll again later with that cursor. A page can be empty while `next` advanced —
every document on it was one the caller may not read — so the cursor, not the page, says when you
are done. A page ends before the current millisecond, so a write that lands while you read is on
the next page, never behind the cursor. A document updated while you page moves forward and comes
back a second time: **a document may be listed more than once, never missed**. Dedupe by
`docid`/`branch` and keep the newest `t`.

**The consumer loop.** The listing says *that* and *when*; the per-document apis say *what*. Store
`next` as your cursor and `t` per document in your own database:

```js
const { docs, next } = await get(`/api/updated/v1/${org}?since=${cursor}`)
for (const { docid, branch, t } of docs) {
  const key = `${docid}/${branch}`
  if (t > (known[key] ?? -1)) {
    const res = await get(`/api/changeset/v1/${org}/${docid}?branch=${branch}&from=${known[key] ?? 0}&diff=true`)
    known[key] = res.t // the changeset's own view of the last change - never behind the listing's
    react(res.diff) // or res.delta / res.ydoc - see Changeset
  }
}
cursor = next
```

Debouncing, rate limits and retries are yours: the cursor only moves when you say so, so a crash
or a slow consumer replays, never skips. A deleted document is listed at its deletion time and its
fetch answers `404 { code: 'doc-deleted' }` — that is how a poller learns of a deletion. A restored
document (`yhub.restoreDoc`) is not listed until its next edit.

**Clocks.** `t` and `since` are stream clocks (redis time). The changeset and activity filters
`from`/`to` compare against the attribution timestamps, which are the same clock: a change is
attributed to the time of the stream id of the message that brought it, never to a server's own
clock. An update appended after your stored `t` therefore never carries a timestamp below it, and
`from = t` misses nothing (it may return a change of `t`'s own millisecond again). History recorded
before 0.11.0 carries the clock of the server that accepted the write; mind the skew there.

The cursor is a change clock, so it assumes that the redis time does not step back (a failover to
a replica whose clock is behind, an NTP step): a document first written after such a step can get
a `t` behind a cursor that was already handed out, and is then listed only with its next change.
[Updated orgs](#updated-orgs) pages a learn clock instead, which does not have this limit. For the
same reason a document written by [`yhub.unsafePersistDoc`](#yhubunsafepersistdocdocref-update-attributions)
can be missed: its row is stamped before it is committed, so a poller that reads in between can
move its cursor past it — the org is still listed by `GET /updated/v1`, the document only with
its next change.

**Where the data comes from.** Changes still on a document's redis stream are indexed in
`{prefix}:doc_updated:{<org>}` (the braces around the org are literal, a redis cluster hash tag), a
zset the write script maintains whose members live exactly as long as the stream. Once compaction
has persisted and trimmed them, `yhub_ydoc_v1.created` — the clock of the last persisted change —
and `yhub_ydoc_tombstones_v1.deleted_at` answer instead. Both halves are read on every request and
merged, which is why a document can appear twice. The updates of a quarantined stream are in
neither until they are re-injected.

### Updated orgs

Which orgs changed, and when — one level above [updated documents](#updated-documents): poll this
listing, and page `GET /updated/v1/{org}` with a per-org cursor for every org it lists.

Access: the global `endpoint` facet (`endpoint.updated` `r` in the `permissions:global:v1`
answer) gates the route, and the global [`orgs` facet](#permission-objects) of the same answer
decides which orgs are listed: `orgs: '*'` lists every org, `orgs: ['acme', …]` only those. An
answer without `orgs` (absent, `false` or `[]`) is refused with `403 { code: 'missing-permission' }`
— without a `required` field, since any list satisfies the route. One `getGlobalPermissions` call
per request — there is no per-org check, so the facet alone decides what a caller learns about
other orgs. A list reads only the listed orgs' entries, so its cost follows the list, not the
number of orgs.

* `GET /api/updated/v1` parameters: `{ since?: string, limit?: number }`
  * `since=string`: a learn clock (below), exclusive — orgs the index learned a change of after it (default: `0`, every org the index knows). A plain number of ms is read as `<ms>-0`
  * `limit=number`: page size, at least `1` (default: `10000`). A page holds at most `limit` orgs. Keep it large, see **Keep up** below
  * Returns `{ orgs: Array<{ org: string, t: number }>, next: string }`, in the order the index learned of them. `t` is the org's **last-change clock** — the largest `t` of its documents in [updated documents](#updated-documents). `next` is the cursor for the following page (the last org's learn clock — but never one of the millisecond the page was read in, see below — or `since` when nothing new was learned). Served as `application/x-lib0any` (json on `Accept: application/json`).

**Two clocks.** `t` says when the org last changed; `since` and `next` say when this index
*learned* of it. Pass `next` back as `since`, never a `t`. A learn clock is a string
`<ms>-<seq>`, like `1764547200000-12`: the redis time (unix ms) at which the org's `t` went up in
the index, never earlier than `t`, and a counter below 1000 that tells the orgs of one
millisecond apart. Every org has a learn clock of its own, which is why a page can end after any
org. Store the cursor as it is and do not compare two of them as strings.

Each process reports the orgs it changed in batches, so a change can reach the index after
other, newer ones: a cursor over `t` would skip it, a cursor over the learn clock cannot — the
late change is listed after every page that came before it, with its own `t`. The learn clock
strictly increases, even when redis's clock steps back (a failover, an NTP step): a stamp that
would not be later than the latest one comes right after it. And a stamp below the org's `t` is
raised to `t`: after such a step a document's stream clock runs ahead of the redis time, and its
change shows up in the org-level listing only once the clock passed it. So the learn clock can
run a little ahead of the redis time — a ms for every 1000 orgs reported within one, or as far as
a step went until the clock catches up.

Paging works like the org-level listing: request `since=next` until `next` comes back equal to
the `since` you sent, then poll again later with that cursor. (`next` is always spelled
`<ms>-<seq>`, so a `since` given as a plain number takes one more request to come back.) A page
lists the orgs learned so far, but `next` never names the millisecond the page was read in: the
orgs learned in that millisecond (or, with a learn clock ahead, later) are listed again on the
next page, so a change you look up in a listed org's documents before it is visible there (that
listing ends before the current millisecond) is not missed. So a page that lists orgs can return
`next` equal to `since`; its orgs are listed again when you poll later. An org is listed again
whenever its `t` goes up — it may be listed more than once, and the cursor never moves past an
org without listing it (but see **Keep up**). A process that crashes before reporting
its batch delays it: the worker reports a document's last change before it trims the document's
stream, so the org is listed once the document is compacted (about `worker.taskDebounce` later).
The one exception is a document whose compaction is disabled (`yhub.stream.disableCompaction`), never
compacted: if its batch was lost, the org is listed again with its next change.

**Keep up.** An org has one entry in the index, and every change moves it to the end of the
order. A consumer that reads a small page and then works on it for a while falls
behind, and an org that changes more often than that lag stays ahead of its cursor: it is never
listed, while quieter orgs are. Avoiding that is the caller's job: request as many orgs per page
as you can — the default `limit` of `10000` is meant to be kept or raised — and
page promptly. Alternatively, raise `redis.orgUpdatedFlushInterval` (default 1 s): each process
moves an org at most once per interval, which gives a lagging cursor more time to reach it, at
the cost of listing a change up to one interval later.

**Where the data comes from.** Two keys, both keeping every org that changed a document,
forever: `{prefix}:org_last_change:{orgs}`, a hash of each org's `t`, and `{prefix}:org_updated:{orgs}`, a zset
with one member `{org}:{t}` per org, scored by its learn clock as the number `ms × 1000 + seq`. One Lua script writes both: it
raises an org's `t` and swaps the org's member for one with the new `t`, stamped with the current
redis time — only when its `t` went up, so reporting a change the index already knows lists
nothing again. Reads are plain redis commands: a page of `orgs: '*'` is one range read of the
zset, a list reads its orgs' `t` from the hash, then their members. Each process collects the orgs of the content messages it appends
(updates, prunes, deletions) in memory and reports them every `redis.orgUpdatedFlushInterval` in
one call; a failed call is retried with the next one. The worker reports a document's last change
before it trims the stream, and `yhub.unsafePersistDoc` right away. Nothing is backfilled from
postgres: the index starts empty, and an org is listed from its first change after the upgrade
that introduced this listing — or once the worker compacts one of its documents (any stream
message schedules that), with that document's last change, which can be older than the org's.

### Versions

A named version annotates a point `t` in the history of a document (unix ms, the same kind of
value as an [activity](#activity) entry's `from`/`to`) with a name and custom data. Where an
activity entry describes a range of changes, a version describes the document as it was at `t`:
the typical workflow shows the activity list, and names an entry by creating a version at its
`to`. Named versions are per branch, like everything else, and the [activity](#activity) cuts
at them.

```js
// the version object
{
  type: 'version:v1',
  t: number,              // the point in the history, unix ms
  name: string,           // '' for an unnamed version
  createdAt: number,      // unix ms (redis TIME) of the creation
  updatedAt: number,      // unix ms (redis TIME) of the last write - strictly increasing, see PATCH
  createdBy: string|null, // userid of the creator
  updatedBy: string|null, // userid of the last writer
  custom: any,            // the client's own data, any lib0-any value (null when omitted)
  published: boolean,     // reserved for future use - no effect yet beyond freezing the version, see below
  publishedAt: number|null, // unix ms (redis TIME) of the publication - null while unpublished
  publishedBy: string|null  // userid of the publisher - null while unpublished
}
```

A client writes `{ type: 'version:v1', t, name, custom?, published? }` — its part of the object. The other
fields are the server's, and any other key is refused with `400`: client data belongs in
`custom`. The client's part is limited to `server.maxVersionSize` — the characters of `name` plus
the bytes of the lib0-any encoded `custom` (default 64K), `413 { code: 'version-too-large' }` beyond it;
versions ride along in activity responses, so keep it small. Json clients get binary `custom` data as base64 and a `bigint` as its
decimal string (see [JSON encoding](#json-encoding)).

`published` is reserved for future use (readers seeing published versions). Only an explicit value
changes it — a write that omits it keeps the stored flag, and a new version starts unpublished —
and only for callers granted `history.publish`: without it an explicit `published` is ignored, the
rest of the write goes through. Publishing stamps `publishedAt`/`publishedBy`; a write that keeps
the version published (omitting `published`, or sending `true` again) keeps the stamp, and
unpublishing clears it. A published version is frozen: `PUT`, `PATCH` and `DELETE` of it
need `history.publish` too, and answer `403` (naming `{ history: { from: t, publish: true } }`)
otherwise.

Access: `history.version`, a crud mask within the history ray — `r` lists (clamped to the ray,
never refused), `c`/`u`/`d` create/update/delete versions whose `t` lies within the ray (a `t`
before it is refused with `403`, never clamped). Writing a version attributes it, so creating and
updating one needs an identity (`401` for an anonymous caller, see
[Anonymous callers](#contracts)). `r` covers the versions' metadata only — never their content.
Reading the document as it stood at a version is the [changeset](#changeset) `to=t&ydoc=true`,
which needs ydoc `r` and a ray reaching `t`. A read limited to named versions would be a separate
grant, so `version` `r` grants keep their meaning.

* `GET /api/version/v1/{org}/{docid}` parameters: `{ from?: number, to?: number }`
  * Returns `{ versions: Array<Version> }`, oldest first, with `from <= t <= to`.
* `POST /api/version/v1/{org}/{docid}` body: `{ type: 'version:v1', t?: number, name: string, custom?: any, published?: boolean }` — create a version. Requires `history.version` `c`.
  * `t`: the point to name — pass an activity entry's `to`. It is taken as is; nothing checks that
    it matches a change. Omitted, it is the last update of the document: the time of the last
    update on the redis stream, else the time the document was last persisted (both are redis
    stream ids, the clock attributions are stamped with). A document without any history answers
    `400 { code: 'no-history' }`, as does `t: 0`.
  * Returns the `Version`; `409 { code: 'version-exists' }` when `t` is already named.
* `PATCH /api/version/v1/{org}/{docid}` body: `{ type: 'version:v1', t: number, updatedAt: number, name: string, custom?: any, published?: boolean }` — replace the `name`, `custom` and `published` of the version at `t`, **only if it is still the state the client read**: `updatedAt` must be the version's current `updatedAt`. Requires `history.version` `u`. **This is the recommended way to change a version** — two clients editing the same version can't silently overwrite each other.
  * Returns the `Version`. `404 { code: 'version-not-found' }` when `t` is not named;
    `409 { code: 'version-conflict', version }` when the version was written since the client
    read it — `version` is the current one: merge the change onto it and retry with its
    `updatedAt`.
  * `updatedAt` strictly increases with every write, `PUT` included — a write within the
    millisecond of the previous one lands a millisecond later — so a matching `updatedAt` means
    nothing was written in between.
* `PUT /api/version/v1/{org}/{docid}` body: `{ type: 'version:v1', t: number, name: string, custom?: any, published?: boolean }` — create the version at `t`, or replace its `name`, `custom` and `published` unconditionally (the last write wins; `createdAt`/`createdBy` are kept). Requires `history.version` `c` **and** `u` (`'c-u-'`), whichever of the two happens. Use `PATCH` to change a version someone else may be editing.
  * Returns the `Version`.
* `DELETE /api/version/v1/{org}/{docid}?t=number&updatedAt=number` — delete the version at `t`,
  **only if it is still the state the client read**, like `PATCH`. Requires `history.version` `d`.
  * Answers `204`. `409 { code: 'version-conflict', version }` when the version was written since
    the client read it, so a newer version is never deleted by accident. Idempotent: a version
    that is gone already answers `204` as well.

A soft deletion of the document keeps its named versions (they come back with
[`yhub.restoreDoc`](#yhubrestoredocdocref)), a hard deletion erases them. In both cases every
method answers `404` while the document is deleted.

A version is a point in time, not a frozen snapshot: the document at `t` is rendered from the
attributed history (see the activity's `delta`/`ydoc` and [changeset](#changeset) `to=t`), so
[pruning](#prune) a range around `t` changes what the version renders, and an update attributed
with a time up to `t` that arrives later becomes part of it. Restore a version with a
[rollback](#rollback) `from: t + 1`.

### Prune

Permanently prune *churned* history — content that was both inserted **and** deleted within the
requested range. The pruned content is garbage-collected from the document's history so it no longer
appears in the [activity](#activity) or [changeset](#changeset) APIs, making the stored history more
compact. Content that is still live (inserted but never deleted) and the document's *current visible
state* are never affected.

> **Warning:** pruning is irreversible. Once a worker bakes the prune into persistence, the removed
> history cannot be recovered. The operation is distributed as a directive on the Redis stream and
> applied the next time the document is retrieved or compacted.

Access: `history.prune` (granted by name inside the history facet), with the same
range-containment rule as [rollback](#rollback) — bounded rays refuse requests reaching before
them, never clamp.

* `POST /api/prune/v1/{org}/{docid}` body: `{ from?: number, to?: number, by?: string, contentIds?: Y.ContentIds, withCustomAttributions?: Array<{ k: string, v: string }> }`
  * `from`/`to`: unix timestamp range filter — non-negative integers (`400` otherwise); `to` is lifted to the clamped `from`, so it never lies below the granted ray. Only content whose insertion **and** deletion *both* fall within `[from, to]` is pruned.
  * `by=string`: comma-separated list of user-ids that matches the attributions
  * `contentIds`: restrict pruning to the changes described by a `Y.ContentIds`
  * `withCustomAttributions`: only prune content whose attributions match all specified key-value pairs
  * At least one filter is required; an empty body is rejected with `400 { code: 'missing-filter' }`.
  * Returns `{ success: true }`.

#### Example

Given the edits `insert "a"` → `delete "a"` → `insert "b"`, the activity API can reconstruct all
three steps. Pruning a range that contains all three collapses the churned `"a"`, so only
`insert "b"` remains visible — the insertion of `"b"` is kept because it was never deleted.

* Compact all churn within an editing interval: `POST /api/prune/v1/{org}/{docid}` body: `{ from: X, to: Y }`
* Compact only a specific user's churn in that interval: body: `{ from: X, to: Y, by: U }`
* Compact the **entire** document history — pass an all-encompassing range: body: `{ from: 0, to: Number.MAX_SAFE_INTEGER }`

```js
import * as buffer from 'lib0/buffer'

const prune = body => fetch(`http://${yhubHost}/api/prune/v1/${org}/${docid}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/octet-stream' },
  body: buffer.encodeAny(body)
})

// prune churn within a specific editing interval
await prune({ from: startTimestamp, to: endTimestamp })

// prune the entire history of the document
await prune({ from: 0, to: Number.MAX_SAFE_INTEGER })
```

The [activity](#activity) API supplies the timestamps that drive a prune. Pruning the range spanned
by two activity entries removes all the churn between them — effectively **merging** those two
entries into a single step in the timeline:

```js
import * as buffer from 'lib0/buffer'

// read the editing timeline (responses are lib0-encoded binary)
const res = await fetch(`http://${yhubHost}/api/activity/v1/${org}/${docid}?group=false`)
const activity = buffer.decodeAny(new Uint8Array(await res.arrayBuffer()))

// merge activity entries `i..j`: prune everything that was inserted and deleted between them
await prune({ from: activity[i].from, to: activity[j].to })
```

### Custom API endpoints

Define your own rest endpoints — served from the same process and guarded by the same auth plugin
as the built-in endpoints — via the `server.api` config section. Every endpoint — built-in and
custom — lives under `/{apiPrefix}/{name}/{version}/...`. The built-in endpoint names (`ydoc`,
`rollback`, `prune`, `changeset`, `activity`, `version`, `updated`, plus `ws` — the websocket route's own entry in the
facet) are **refused for custom endpoints in any version**: one name in the `endpoint` permission
facet must mean one route family (see [Permissions](#permissions)), and a custom route squatting a builtin name
would blur what an `endpoint: { ydoc: ... }` grant covers — registration throws at startup. The prefix defaults
to `api` and can be renamed via `server.apiPrefix` (e.g. `apiPrefix: 'collaboration'` serves
everything — built-ins included — under `/collaboration/{name}/{version}/...`). It must be a
single bare path segment (`^[A-Za-z0-9_-]+$`).

```js
import * as s from 'lib0/schema'
import { createYHub, createAuthPlugin, apiError } from '@y/hub'

const yhub = await createYHub({
  // ...
  auth: createAuthPlugin({ /* see Permissions below */ }),
  server: {
    port: 8080,
    api: [
      // doc scope (default) → GET/POST /api/comments/v1/{org}/{docid}
      {
        name: 'comments',
        get: {
          // supported query attributes - parsed & validated before the handler runs (see below)
          $query: { limit: s.$number.optional, resolved: s.$boolean.optional },
          handler: async req => ({ comments: await readComments(req.docRef, req.query), viewer: req.authInfo.userid })
        },
        post: {
          // the framework checks only the `endpoint` facet (`endpoint: { comments: 'c...' }`);
          // this handler never touches the document, so no further check is needed
          handler: async req => {
            const { text } = await req.any()
            if (!text) throw apiError(400, 'text is required')
            await saveComment(req.docRef, req.authInfo.userid, text)
          }
        }
      },
      // item route sharing the collection's name → GET /api/comments/v1/{org}/{docid}/{commentId}
      { name: 'comments', path: '/:commentId', get: { handler: async req => await getComment(req.docRef, req.params.commentId) } },
      // a breaking revision of the same endpoint → GET /api/comments/v2/{org}/{docid}
      { name: 'comments', version: 'v2', get: { handler: async req => ({ comments: await readCommentsV2(req.docRef) }) } },
      // org scope → GET /api/docs/v1/{org}
      { name: 'docs', scope: 'org', get: { handler: async req => ({ docs: await listDocs(req.org) }) } },
      // global scope → GET /api/stats/v1
      { name: 'stats', scope: 'global', get: { handler: async req => ({ uptime: process.uptime() }) } }
    ]
  }
})
```

#### Endpoint definition

`server.api` is an array of endpoint definitions, so multiple sources (your app, plugins) can
contribute endpoints by concatenation. One `name` may serve several routes with distinct url
depths — that's how a collection route and an item route (`path: '/:commentId'`) share one
resource name. Two endpoints with the same `(name, version)` and the same url depth throw at
startup.

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | `string` | — | required; a single path segment (`^[A-Za-z0-9_-]+$`). Prefer camelCase — the name doubles as a property name in future typed clients. |
| `version` | `string` | `'v1'` | a single path segment; bump for breaking revisions of an endpoint |
| `scope` | `'document' \| 'org' \| 'global'` | `'document'` | route shape: `/api/{name}/{version}/{org}/{docid}`, `/api/{name}/{version}/{org}`, or `/api/{name}/{version}` |
| `path` | `string` | `''` | extra named path segments appended to the route, e.g. `'/:commentId'` (named params only, available via `req.params`) |
| `cors` | `object \| null` | inherits `server.cors` | overrides the hub's CORS for this endpoint, shallow-merged over `server.cors`; `null` disables CORS on it (no cross-origin access — same-origin and non-browser clients only). See [CORS](#cors) |
| `get`, `post`, `put`, `patch`, `delete` | `{ $query?, $body?, handler }` | — | method definitions; at least one is required. `handler` is the async request handler; `$query` optionally declares the supported query attributes and `$body` (not on `get`) the request body (see below). Each method is gated by the `endpoint` permission facet before the handler runs — the mask position follows the HTTP verb (`get`→`r`, `post`→`c`, `put`/`patch`→`u`, `delete`→`d`). A handler that reads or writes the document states the relevant facets itself via `checkPermissions(req.permissions, createDocumentPermissions({...}))` (see [Permissions](#permissions)). |

Because the prefix, names, and versions are single segments, every request under the api namespace
has the fixed shape `/{apiPrefix}/{apiname}/{version}/...` — easy for proxies to inspect
positionally.

#### Query attributes (`$query`)

A method's `$query` declares its supported query attributes as a shape object: each value is a
lib0 schema (`s.$number`), a literal (`'a'` ≙ `s.$literal('a')`), or an array of those
(≙ a union, e.g. `['a', 'b']`). A prebuilt `s.$object(..)` / `s.$partial(..)` schema works too
(`$partial` makes every attribute optional). Query values arrive as url strings and are coerced
against each attribute's schema via lib0's `s.coerce`: numeric strings (`Number()`-parseable,
non-empty) become numbers, `'true'`/`'false'` become booleans, literals match their string form
(`?page=2` satisfies `s.$literal(2)`), and unions/optionals are descended. Each declared attribute
is validated **before the request object is created**: a failing or missing required attribute
answers `400 { error, code: 'invalid-query' }` — `error` names the attribute, e.g.
`invalid query: [limit] "abc" doesn't match number` — without invoking the handler. Attributes
*not* declared in `$query` pass through as raw strings, and a method without `$query` receives all
values raw.

Doc-scoped endpoints may declare `branch` to constrain the requested branch (e.g.
`branch: 'main'`, a pattern, or a union like `['main', 'preview']`). Because `branch` defaults to
`'main'` server-side, the effective branch is validated when `?branch` is omitted — `branch:
'main'` accepts implicit-main requests, and `req.query.branch` always equals `req.branch`.
Undeclared `branch` passes through raw.

```js
get: {
  $query: {
    limit: s.$number.optional, // ?limit=50 → req.query.limit === 50
    resolved: s.$boolean.optional, // ?resolved=true → req.query.resolved === true
    order: ['asc', 'desc'] // required; anything but ?order=asc / ?order=desc → 400
  },
  handler: async req => { /* ... */ }
}
```

#### Request body (`$body`)

A method's `$body` declares its request body the same way — a shape object or any prebuilt
schema, e.g. `s.$array(..)` for an endpoint that takes a bare json array (`get` cannot declare
one; the registration throws at startup). When
declared, the framework awaits the body before invoking the handler, decodes it by the request's
content type — `application/json` → json, anything else → lib0-any — and passes the result as
`req.body`. Json bodies are **coerced** against the schema: json can't express all lib0-any
types, so `s.$uint8Array` fields accept base64 strings and arrive as real `Uint8Array`s. Lib0-any
bodies express exact types and are **validated only** — a string where `s.$uint8Array` is
declared is rejected, never converted. A body that fails to parse or validate answers
`400 { error, code: 'invalid-body' }` without invoking the handler.
Methods without `$body` are unaffected: `req.body` is `undefined` and the raw accessors
(`req.bytes()`, `req.any()`) remain the way to read the body.

```js
post: {
  $body: {
    text: s.$string, // required; missing or wrong type → 400
    attachment: s.$uint8Array.optional // json clients send base64, lib0 clients send bytes
  },
  handler: async req => { await saveComment(req.docRef, req.authInfo.userid, req.body) }
}
```

Handlers are typed by `scope`: doc-scoped handlers receive a non-null `req.docRef`, org-scoped
handlers receive `req.org` only, global handlers neither. Plain object literals inside `api: [...]`
get these typings automatically. For endpoints defined in separate modules (where contextual typing
can't reach), use the `createApiEndpoint` helper — it also preserves the literal endpoint name for
tooling, and types `req.query` / `req.body` by the method's `$query` / `$body` specs
(`{ [key: string]: any }` / `undefined` when there is none):

```js
import * as s from 'lib0/schema'
import { createApiEndpoint } from '@y/hub'

export const comments = createApiEndpoint('comments', {
  get: {
    $query: { limit: s.$number.optional },
    // req.docRef: DocRef (non-null), req.query.limit: number|undefined (coerced from the url string)
    handler: async req => ({ comments: await readComments(req.docRef, { limit: req.query.limit ?? 50 }) })
  }
})
```

### Permissions

The auth plugin answers *who* is asking and *what they may do*: a typed permission object per
scope. Every gate — REST and websocket alike — consumes the permission object; there is no
separate access vocabulary. The plugin is a subclass of **`AuthPlugin`** (exported from
`@y/hub`), passed as `auth` to [`createYHub`](#createyhubconfig). yhub instantiates it with itself
at startup as **`yhub.auth`**: what yhub asks at every gate, and what your endpoints and plugins
call too. Build it with **`createAuthPlugin`**: its methods bound every call by the timeout,
check every answer and normalize the permissions — safety guards you usually want.
[Extending `AuthPlugin`](#extending-authplugin) by hand is possible, but skips them. The full
design rationale lives in [proposals/permissions.md](proposals/permissions.md).

```js
import { createAuthPlugin } from '@y/hub'

const Auth = createAuthPlugin({
  // identity: return { userid, ...anything }, or null for an anonymous caller. Throw a branded
  // apiError(401, ...) to reject a presented credential, apiError(503, ...) to signal a
  // temporary auth-backend outage; any other throw answers 503.
  authenticate: async (yhub, req) => await verifySession(req.getHeader('authorization')),
  // permissions on resources of one scope: { resource, permissions } for each resource it is
  // given, in order - that scope's permission object, or null - or null to deny them all.
  // Denial is a value, never a throw - a throw is an infrastructure failure (rest and upgrade
  // 503 / branded status, websocket re-check 1013).
  getDocumentPermissions: async (yhub, docRefs, authInfo) => {
    // one backend query for the whole list, positionally aligned
    const grants = authInfo === null ? await publicDocPermissions(docRefs) : await lookupDocPermissions(authInfo, docRefs)
    return docRefs.map((docRef, i) => ({ resource: docRef, permissions: grants[i] }))
  }
}, { timeout: 10000 })

const yhub = await createYHub({ auth: Auth, /* ... */ })
```

The definition has one function per question — all optional, all async, each receiving the yhub
instance first:

| Function | Answers |
|---|---|
| `authenticate(yhub, req)` | the caller: `{ userid, ... }`, or `null` for an anonymous caller. Called synchronously with the live uws request: read it before the first `await` |
| `getGlobalPermissions(yhub, authInfo)` | the global permission object (there is one global resource, so no list) |
| `getOrgPermissions(yhub, orgs, authInfo)` | `{ resource, permissions }` per `{ org }` |
| `getBranchPermissions(yhub, branches, authInfo)` | `{ resource, permissions }` per `{ org, branch }` |
| `getDocumentPermissions(yhub, docRefs, authInfo)` | `{ resource, permissions }` per `{ org, docid, branch }` |
| `filterAuthorizedOrgs` / `filterAuthorizedBranches` / `filterAuthorizedDocuments` `(yhub, resources, required, authInfo)` | the resources that hold `required` — see [Batch checks](#batch-checks-filterauthorizeddocuments) |

A function you don't define falls through to the `AuthPlugin` default:

| Function | Default |
|---|---|
| `authenticate` | `null`: every caller is anonymous |
| `get[Scope]Permissions` | throws `Method unimplemented`: a route of that scope answers a logged `500` |
| `filterAuthorized[Scope]` | asks `get[Scope]Permissions` about the whole list at once and keeps the resources whose permissions hold the requirement |

So a deployment defines the getter of every scope it serves — the built-in
[`GET /updated`](#updated-documents) listings ask `getOrgPermissions` and `getGlobalPermissions`.
A server requires `auth` (`createYHub` throws without it); a hub without a server may omit it and
then gets the bare `AuthPlugin`. We believe a concrete function per scope avoids mistakes: each is
typed for exactly one scope — its resource shape and its permission type
(`ToPermissionType<Scope>` from `@y/hub/permissions`) — so a document grant can't answer an org
question, and a scope is answered only where it is defined. A name yhub doesn't know (a typo such
as `getDocumentPermission`) throws in `createAuthPlugin`.

**Lists.** The org, branch and document getters take a list of resources and answer `{ resource,
permissions }` for every one of them, in the order given — entry `i` names `resourceIds[i]` (pass
the given object back) — or `null` to deny them all. `createAuthPlugin` checks the length and the
resource of every entry, and validates every permission object against its scope's schema: an
answer that skips, reorders or names another resource, or an invalid or wrong-scope object, is a
loud `500` (logged), never a silent denial. yhub asks about one resource per rest request,
websocket upgrade and re-check today, and never asks about an empty list; the list lets a plugin
answer batched questions from one backend query.

**Calling the plugin.** `yhub.auth` has the definition's functions as methods, without the `yhub`
argument. Built by `createAuthPlugin`, each call is bounded by the timeout and resolves to
**normalized** permissions — what `req.permissions` holds, ready for `hasPermissions`:

```js
// inside a handler: may the caller also read the template the document was created from?
const [{ permissions }] = await req.yhub.auth.getDocumentPermissions([templateRef], req.authInfo)
checkPermissions(permissions, createDocumentPermissions({ ydoc: '-r--' }))
```

**Timeout.** `createAuthPlugin(def, { timeout })` bounds every call of the plugin, in
milliseconds (default `10000`). A call that doesn't settle in time is abandoned: rest requests
answer `503 { error: 'auth timeout', code: 'auth-timeout' }`, the websocket upgrade `503`, and a
[re-check](#yhubrecheckauthdocref-opts) closes the live socket with `1013`. All three are
transient, so clients retry. The timeout applies per call — a request that makes several can take
several ([`GET /updated`](#updated-documents) calls `authenticate`, `getOrgPermissions` and
`filterAuthorizedDocuments` once each), and a filter call covers its whole list. It is a
non-negative integer (`createAuthPlugin` throws otherwise) and must stay below 2³¹ ms (about 24.8
days): Node runs a longer delay after 1 ms, so every call would time out.

#### Extending `AuthPlugin`

Prefer `createAuthPlugin`. Its methods add safety guards you usually want: every call bounded by
the timeout, every answer checked (its length and resources, the permission objects, the
`userid`) and its permissions normalized. Instead of a definition, you can write the class
yourself — extend `AuthPlugin`, override the methods your deployment answers (the others keep
[their defaults](#permissions)), and pass the class as `auth` — but then none of those guards
apply:

```js
import { AuthPlugin, createYHub } from '@y/hub'
import { createDocumentPermissions, normalizeDocumentPermissions } from '@y/hub/permissions'

const readOnly = normalizeDocumentPermissions(createDocumentPermissions({ ydoc: '-r--', endpoint: { '*': '-r--' } }))

class Auth extends AuthPlugin {
  async getDocumentPermissions (docRefs, authInfo) {
    return docRefs.map(resource => ({ resource, permissions: readOnly }))
  }
}

const yhub = await createYHub({ auth: Auth, /* ... */ })
```

The methods are the definition's functions without the `yhub` argument; `this.yhub` is the yhub
instance. yhub calls a method you override as you wrote it, so an override:

* is async, and has no timeout unless it brings its own;
* answers `{ resource, permissions }` for every resource it is given, in order — no `null` for
  the whole list — with **normalized** permissions (`normalizeDocumentPermissions(...)` and
  friends from `@y/hub/permissions`) or `null`;
* answers `{ userid, ... }` or `null` from `authenticate`, reading the live uws request before its
  first `await`;
* denies with a value, and throws a branded `apiError(status, ...)` to answer with that status
  (`401` for a rejected credential, `503` for an outage). Any other throw is a `500`, and any
  throw during a [re-check](#yhubrecheckauthdocref-opts) closes the socket with `1013`.

#### Permission objects

A **document** permission object carries the full facet vocabulary; the coarser scopes
(**branch**, **org**, **global**) are endpoint-only in v1, except for the global `orgs` facet. Facets are absent (grants nothing),
`false` (explicit denial), or their value:

```js
{
  type: 'permissions:document:v1',
  ydoc: 'cru-',                    // positional crud mask: r = read/sync, u = write (c/d reserved, inert)
  awareness: '-ru-',               // awareness: r = receive, u = broadcast own (c/d reserved, inert)
  history: { from: 0, rollback: true, prune: false, version: '-r--', publish: false }, // attributed history from `from` (unix ms, 0 = full), named versions within it
  delete: ['soft'],                // deletion kinds - never implied by a write mask
  endpoint: { '*': '-r--', comments: 'crud' } // rest endpoints + the websocket route ('ws'); '*' is the fallback entry
}
// endpoint-only scopes:
{ type: 'permissions:org:v1', endpoint: { docs: '-r--' } }       // likewise :branch:
// global: endpoints, plus the orgs the subject has access to
{ type: 'permissions:global:v1', orgs: ['acme', 'globex'], endpoint: { updated: '-r--' } } // orgs: '*' for every org
```

The global `orgs` facet is `'*'` (every org) or a list of orgs; absent, `false` and `[]` grant
none. So far only [updated orgs](#updated-orgs) reads it — it implies nothing about org or
document permissions, which their own getters answer. As a requirement
(`createGlobalPermissions({ orgs: ['acme'] })`) it is a subset check: `'*'` contains every list.

Access values are **positional CRUD masks** — a 4-char string with a fixed position per verb
(`create`/`read`/`update`/`delete`), `-` denying: `'crud'`, `'cru-'`, `'-r--'`, `'----'`. Checks
are single char compares — `perms.ydoc[1] === 'r'` — and every value has exactly one spelling.
On `ydoc` and `awareness` only `r` and `u` do anything today: the `c` and `d` positions are
reserved for future use and currently grant nothing (deletion is granted solely through the
`delete` facet) — `'crud'` and `'-ru-'` are equivalent grants for now. What each facet gates:

| Facet | Gates |
|---|---|
| `ydoc` `r` | ws upgrade + sync (with `endpoint.ws` `r`), `GET /ydoc`, changeset/activity `?ydoc=`/`?delta=` |
| `ydoc` `u` | ws doc updates (with `endpoint.ws` `u`), `PATCH /ydoc` `update` (creates the document when absent) — needs an identity, see [Anonymous callers](#contracts) |
| `awareness` `r` / `u` | receiving / broadcasting awareness (ws and `GET`/`PATCH /ydoc`). Not [`yhub.getPresence`](#yhubgetpresenceorg-opts), which has no permission |
| `ydoc` / `awareness` `c`, `d` | nothing yet — reserved |
| `history.from` | changeset/activity, clamped to the ray; `gc=false` needs `from: 0` |
| `history.rollback` / `.prune` | `POST /rollback` / `POST /prune`, with range containment — rollback needs an identity |
| `history.publish` | setting a [named version](#versions)'s `published` flag (ignored without it), and writing published versions (`403` without it) — within the ray |
| `history.version` `c` / `r` / `u` / `d` | [named versions](#versions) within the ray: `POST` (`c`) / `GET` and activity `?versions=` (`r`) / `PATCH` (`u`) / `PUT` (`c` and `u`) / `DELETE` (`d`) — `r` clamps to the ray, the others refuse points before it; writes need an identity. Metadata only, never content |
| `delete` `['soft'\|'hard']` | `DELETE /ydoc` by kind |
| `endpoint` | rest endpoints — builtin and custom — and the websocket route (`ws`) by name, `'*'` as fallback (an explicit `'----'` blocks it) |
| `endpoint.ws` `r` / `u` | the websocket route: `r` may connect, `u` may submit doc updates over it |

Every rest endpoint — builtin and custom alike — checks the mask position matching its HTTP
verb (`get`→`r`, `post`→`c`, `put`/`patch`→`u`, `delete`→`d`) before the handler runs — crud
maps onto the REST verbs exactly, so append-only grants (`'c---'`: may post new comments, not
read or edit them) work day one. The semantic facets are then the handler's business, and there
is one primitive for stating them: **`checkPermissions(req.permissions, required)`** (exported
from `@y/hub`) throws the uniform `missing-permission` 403 unless the granted permissions
contain `required` — an input-form permission object of the route's scope, written with the
creators `createDocumentPermissions` / `createOrgPermissions` / `createGlobalPermissions` (also
exported from `@y/hub`; prototype-free, `type` filled in), e.g.
`checkPermissions(req.permissions, createDocumentPermissions({ ydoc: '-r--' }))` at the top of a
handler that reads the document. The builtins state their access lines above exactly this way,
and the endpoint-facet gate is the same call with `{ endpoint: { name: mask } }`. The boolean
behind it, `hasPermissions(permissions, required)` (in `@y/hub/permissions`), takes the
*normalized* view — what `req.permissions` holds; normalize a composed grant with
`normalizeDocumentPermissions` first — or `null`, which contains nothing (a `null` answer from
the plugin fails every requirement with the same `missing-permission` 403). It decides the
containment `required ⊆ granted` in the merge algebra — the intersection of the two normalizes
to exactly the requirement — so crud masks are positional subsets, a `history.from` requirement
is satisfied by any granted ray reaching at least as far back (changeset/activity first limit
the query's `from` to the granted ray and then require exactly that `history: { from }`),
`delete` kinds are a subset check, and endpoint names resolve through the `'*'` fallback on
both sides. Requiring `history.rollback`/`prune` implicitly also requires ydoc `u` (the write
they ride on). The requirement is validated as a caller contract — a wrong scope, an unknown
facet (at any depth), an invalid value, or a pure denial (`false`, `'----'`, an empty `delete`)
throws rather than silently weakening the check — and its type follows the scope, so
`checkPermissions(orgPermissions, createDocumentPermissions({ ydoc: '-r--' }))` is a compile
error (org permissions carry only `endpoint`).

Deny-by-default falls out of absence: an empty answer grants nothing, `null` denies outright, and
destructive rights (`rollback`, `prune`, `delete`) are granted only by name — a write mask never
implies them. "All custom endpoints open" is one entry: `endpoint: { '*': 'crud' }`.

The `@y/hub/permissions` module exports the schemas (`$permissions`, `$documentPermissionsV1`, ...),
the creators `createPermissions(scope, facets)` / `createDocumentPermissions` /
`createBranchPermissions` / `createOrgPermissions` / `createGlobalPermissions` (input-form
objects without a prototype — the one spelling for hand-written answers and requirements),
`sanitizePermissions` (the mandatory boundary for permission objects read from *external* input —
json bodies, tokens — which rebuilds them prototype-free), the merge algebra
`documentPermissionsUnion` / `documentPermissionsIntersect` (compose defaults, role grants, and per-doc
grants *inside* your plugin), the containment check `hasPermissions(permissions, required)`, the
normalizers (`normalizeDocumentPermissions`, ...), and `endpointPermission(normalized, name)` — the
one lookup that isn't a single char compare.

#### Batch checks: `filterAuthorizedDocuments`

Some requests need a permission decision for many resources at once: [`GET /updated`](#updated-documents)
lists only the documents the caller may read, and a page holds 10000 of them by default. The
permissions getters answer the permission object of every resource; the filters —
`filterAuthorizedOrgs`, `filterAuthorizedBranches`, `filterAuthorizedDocuments` — take the list
and **one requirement** and answer which of the resources hold it: the subset, never their
permission objects. A backend that can decide a requirement without materializing permission
objects (a relation check, a SQL predicate) answers it directly.

A filter receives the yhub instance, the resources (`filterAuthorizedDocuments` →
`Array<{ org, docid, branch }>`, …), the requirement as an input-form permission object of that
scope (`{ type: 'permissions:document:v1', ydoc: '-r--' }`), and the caller (`null` when
anonymous), and returns the resources that hold the requirement — or `null` for none. A filter
you don't define defaults to its getter: `AuthPlugin` asks `getDocumentPermissions` about the
whole list at once and keeps the resources whose permissions contain the requirement.

* **Agreement with the getter**: a document must be listed exactly when its permissions from
  `getDocumentPermissions`, normalized, contain the requirement —
  `hasPermissions(normalizeDocumentPermissions(permissions), required)`. The two functions answer
  the same question at different granularity, and the determinism contract below applies to both.
* **The answer is compared by value**, in any order: `docRefs.filter(...)` and fresh
  `{ org, docid, branch }` objects built from database rows are the same answer. An entry yhub
  did not ask about is ignored.
* **Denial is leaving a resource out.** A throw is an infrastructure failure, as for the getters:
  the request answers `503` (a branded `apiError` passes its status through) instead of dropping
  resources. The whole list is one call, bounded by one timeout. yhub never asks about an empty
  list.
* **Where yhub asks it**: `GET /updated/v1/{org}` — `filterAuthorizedDocuments`, requiring ydoc
  `r`, once per page with every candidate document of the page. If your backend caps the size of
  a request, chunk inside the function.

The default costs what the getter costs: one call with the whole list. A getter that answers
the list from one query (`WHERE (org, docid, branch) IN (...)`), as in the example at the top of
this section, makes it fast; one that looks up each resource on its own
(`Promise.all(docRefs.map(lookup))`) is correct, but slow for thousands of documents. Define a
filter only for a cheaper check: a backend that decides the requirement without materializing
permission objects — a SpiceDB/OpenFGA-backed plugin issues one
`CheckBulkPermissions`/`BatchCheck` over the documents for the facets `required` names (ydoc `r`
→ `ydoc_read`).

#### Contracts

* **Determinism**: the permissions must be deterministic per `(scope, resource, authInfo)`
  between a websocket upgrade and its re-checks — a wall-clock-relative grant
  (`from: Date.now() - 30d`) makes every [`recheckAuth`](#yhubrecheckauthdocref-opts) compare
  unequal and flap connections. Compute such bounds when the grant is *stored*.
* **Revocation**: a plugin deriving permissions purely from the frozen `authInfo` object (token
  claims) re-derives the same answer on every re-check — revoke via
  `recheckAuth({ forceDisconnect: true })` plus short token lifetimes, or consult a revocation
  list inside `getDocumentPermissions`.
* **Failure**: every answer is checked against its scope's permission schema — an invalid or
  wrong-scope object, or a list answer that skips, reorders or names another resource, is a loud
  error (rest `500`, logged), an unknown future `type` version is denied with a warning, and an
  unbranded throw from any function is an infrastructure failure —
  `503` on rest requests and the websocket upgrade, `1013` on a websocket re-check — never
  throw to deny. A branded `apiError` passes its status through: `apiError(401, ...)` from
  `authenticate` rejects a credential, `apiError(503, ...)` from any function signals an outage.
* **Cost**: yhub treats the permissions getters as cheap and calls them liberally — once per rest
  request and websocket upgrade, and on every re-check, each with a one-resource list. Answer from
  memory where you can: a server token with root access should resolve to a constant, and a
  plugin that consults a remote authority should cache per `(scope, resource, authInfo)` for the
  lifetime of its grants. Requirement questions about many resources go to the filters, once per
  request (see [Batch checks](#batch-checks-filterauthorizeddocuments)).
* **Anonymous callers**: `authenticate` answering `null` is not a rejection — it is an anonymous
  caller, and the permissions are asked with `authInfo: null` like for anyone else (public
  documents are a `getDocumentPermissions` that grants on `null`). yhub itself never answers `401`
  for missing credentials; a custom handler that needs an identity checks `req.authInfo` and
  throws its own `apiError(401, ...)`. The one built-in exception: **writing the document needs an
  identity**, because attributions carry the userid — an anonymous caller *holding* ydoc `u` gets
  `401 { code: 'unauthenticated' }` from `PATCH /ydoc` (with an `update`), `POST /rollback`, and
  at the websocket upgrade, always *after* the permission check (without `u` it is the ordinary
  `403`). Named versions are attributed the same way: `POST`/`PUT`/`PATCH /version` answer `401`
  to an anonymous caller holding the `history.version` bits they need. Reads, awareness (including an
  awareness-only `PATCH`), changeset/activity, prune, delete (recorded with `by: null`), and
  deleting a named version work anonymously when granted.

#### Migrating from `AccessType`

The retired `'r' | 'rw' | null` vocabulary maps directly onto permission objects — write the
mapping where `getDocumentPermissions` (and the other getters) replace `getAccessType`:

| Old answer | Document scope | Branch/org/global scope |
|---|---|---|
| `'rw'` | `{ type: 'permissions:document:v1', ydoc: 'cru-', awareness: '-ru-', history: { from: 0 }, endpoint: { '*': 'crud' } }` | `{ type: 'permissions:<scope>:v1', endpoint: { '*': 'crud' } }` |
| `'r'` | the same with `ydoc: '-r--'` **and** `endpoint: { '*': '-r--' }` | `{ type: 'permissions:<scope>:v1', endpoint: { '*': '-r--' } }` |
| `null` | `null` | `null` |

The `'r'` rows grant only the GET verb class on endpoints — exactly the old rule (non-GET
required `'rw'`); the websocket route (`ws`) resolves through `'*'`, so both rows keep their
socket — a read-only one for `'r'`. Deliberately excluded: `rollback`, `prune`, `delete` — the old implicit
"`rw` ⇒ rollback/delete" is gone; grant them by name (compose with `documentPermissionsUnion`). And
deliberately included: awareness `'-ru-'` in the `'r'` row — read-only connections now broadcast
awareness, where the old blanket write gate silently swallowed their cursors.

#### The request object

Handlers receive a single request object. All properties are plain snapshots — safe to access at
any time, also after `await`s:

| Property | Type | Description |
|---|---|---|
| `yhub` | `YHub` | the yhub instance — query documents via `yhub.getDoc(req.docRef, ...)`, access `stream`, `persistence`, `computePool`, `agentTask` |
| `method` | `string` | `'get' \| 'post' \| 'put' \| 'patch' \| 'delete'` |
| `path` | `string` | the request path, e.g. `/api/comments/v1/acme/readme` |
| `org` | `string \| null` | `null` for global scope |
| `docid`, `branch`, `docRef` | | only set for doc scope; `branch` from `?branch=` (default `'main'`; an empty `?branch=` is refused with `400`) |
| `params` | `{ [name]: string }` | the named path segments declared via `path` |
| `query` | `{ [name]: any }` | the url query attributes as a plain object. Attributes declared in the method's `$query` are coerced & validated (and typed via `createApiEndpoint`); all others are raw strings. Repeated keys: last wins. |
| `headers` | `{ [name]: string }` | lowercased request headers |
| `authInfo` | | whatever `authenticate` returned — `null` for an anonymous caller |
| `permissions` | | the normalized permission view of the route's scope (see [Permissions](#permissions)), or `null` when the auth plugin answered `null` — state facet requirements via `checkPermissions(req.permissions, createDocumentPermissions({...}))` (which handles `null`), or check positionally (`req.permissions?.ydoc[2] === 'u'`) |
| `aborted` | `boolean` | becomes `true` when the client disconnects — check between expensive steps and return early |
| `body` | | the decoded & validated request body when the method declares `$body`; `undefined` otherwise |
| `bytes()` | `() => Promise<Uint8Array>` | the raw request body |
| `any()` | `() => Promise<any>` | the request body, lib0-any-decoded |

#### Return values

| Handler returns | Response |
|---|---|
| `Response` | status, headers, and body are taken from the `Response` — the full-control escape hatch. The configured CORS headers are added unless the `Response` sets one itself (its own `Access-Control-Allow-Origin` takes over CORS entirely — though `Vary: Origin` is still written for allowlist configs — and no header is ever emitted twice); `content-length`/`transfer-encoding` are managed by the server. |
| `undefined` / `null` | `204 No Content` |
| `string` | `200`, `text/plain; charset=utf-8` |
| `Uint8Array` / `Buffer` | `200`, `application/octet-stream`, as-is — opaque bytes, never transcoded |
| `encodedAny(bytes)` | `200`, `application/x-lib0any`, as-is — marks bytes that are *already* lib0-any-encoded (e.g. cached), so they transcode to json on request like an object result. The built-in changeset/activity endpoints respond this way. `encodedAny` is exported by `@y/hub`. |
| anything else | `200`, `application/x-lib0any`, lib0-any-encoded — the same encoding all built-in endpoints use. The dedicated content type keeps the wire self-describing: clients decode by content type (`x-lib0any` → `decodeAny`, `text/*` → text, else raw bytes). Served as `application/json` instead when the request sent `Accept: application/json` (see [JSON encoding](#json-encoding)). |

Throw `apiError(status, message, extra?)` (exported by `@y/hub`) to respond with a specific status
code and an any-encoded `{ error: message, ...extra }` body (json on `Accept: application/json`) —
use `extra` for machine-readable fields, conventionally `{ code: 'comment-not-found' }`. Any other
exception is logged and produces a generic `500 { error: 'Internal server error', code: 'internal-error' }`
without leaking internals.

Pick the status by retry class (see [Errors](#errors)): `4xx` when the caller must change
something first — the request (`400`/`422`), the target (`404`), the conflict (`409`) — `503`
(or another `5xx`) when a dependency of your handler is temporarily down, and `429` when you
rate-limit. Clients retry `5xx` and `429` and treat everything else as permanent — don't hide a
transient failure behind a `4xx`.

```js
import * as buffer from 'lib0/buffer'

// call a custom endpoint
const res = await fetch(`http://${yhubHost}/api/comments/v1/${org}/${docid}`)
const { comments } = buffer.decodeAny(new Uint8Array(await res.arrayBuffer()))
```

### CORS

Browsers may only call the api from a page whose origin the server allows. **Until
`server.cors` is configured, cross-origin browser access is closed**: no `Access-Control-*`
header is sent, so responses stay unreadable, and WebSocket upgrades and api requests
carrying a cross-origin `Origin` are rejected with `403`. Same-origin pages work with zero
configuration (see [Same-origin requests](#same-origin-requests)), and non-browser clients
(node, server-to-server, curl) are never restricted — they send no `Origin` header; the auth
plugin gates those.

```js
server: {
  cors: {
    origin: ['https://app.example.com', 'https://admin.example.com'],
    credentials: true,
    allowHeaders: ['Content-Type', 'Authorization'],
    exposeHeaders: ['x-request-id'],
    maxAge: 7200
  }
}
```

`Access-Control-Allow-Origin` holds a single value, so serving several origins works by echoing
back the one that matched. yhub therefore sends `Vary: Origin` automatically whenever `origin`
is anything but `'*'` (a single origin is a one-entry allowlist) — without it a cache or CDN in
front of yhub would serve one origin's response to another. The same applies while CORS is not
configured at all (or disabled on an endpoint): no `Access-Control-*` header is ever written,
but the origin gate still answers the same url `200` same-origin and `403` cross-origin, so
`Vary: Origin` is sent there too. A request from an origin that does
not match is rejected with `403 { error: 'origin not allowed', code: 'origin-not-allowed' }` —
always json, a browser is by definition on the other end (see below); the rejection carries
`Vary: Origin` but no
`Access-Control-*` header — nothing about the response is readable.

An allowlist entry may start its host with `*.`: `https://*.example.com` matches every host
under `example.com` — subdomains of subdomains included — but never `https://example.com`
itself (list the apex separately) and never another port (spell ports out, e.g.
`https://*.example.com:8443`). The `.` after the star pins the suffix to a domain boundary, so
a wildcard can only ever match hosts under the domain it names.
Warning: `https://*.github.io`, or `https://*.vercel.app` are accepted and allowlist every site anyone
can host under the suffix — just as open as `*.com`. Only wildcard a domain you own outright,
and mind the blast radius under `credentials: true`: a compromise of *any* host under the
suffix — say, one preview deploy — yields credentialed api access.

Only the headers that apply to a given response are sent: `Allow-Methods`, `Allow-Headers` and
`Max-Age` on preflights, `Expose-Headers` on real responses, `Allow-Origin` and
`Allow-Credentials` on both. `Allow-Methods` lists exactly the methods that endpoint registers
(a plain `Allow` header carries the same list, per RFC 9110). `allowHeaders` defaults to
`['Content-Type', 'Authorization']` — the built-in api authenticates via `Authorization`, which
always preflights — and `maxAge` defaults to `3600`. Preflight routes exist only where CORS
does: an endpoint with CORS disabled, and any unregistered path, answers `OPTIONS` with the
default `404`.

Setting `allowHeaders` **replaces** the default — re-list `Content-Type` and `Authorization`
alongside your own headers, or authorized browser requests fail at the preflight. Browser
tracing SDKs are the usual reason to extend it: OpenTelemetry adds `traceparent`/`tracestate`
and Sentry adds `sentry-trace`/`baggage` to instrumented fetches, and neither passes the
default list. To allow every request header, write `allowHeaders: ['*', 'Authorization']` —
the Fetch wildcard never covers `Authorization`, so a bare `['*']` is refused at startup, and
credentialed configs must enumerate their headers (browsers read `*` literally then).

`YHUB_SERVER_CORS_ORIGIN` sets `origin` for the packaged CLI and docker image (comma-separated for
an allowlist). While it is unset, `server.cors` stays unset — same-origin pages and non-browser
clients only; `YHUB_SERVER_CORS_ORIGIN='*'` opens the api to every origin and logs a warning.

#### Per-endpoint overrides

A custom endpoint may override the hub's CORS via its `cors` field, shallow-merged over
`server.cors`. Use it to open one endpoint to everybody, or to close one off:

```js
createApiEndpoint('public-stats', { cors: { origin: '*' }, get: { handler } })
createApiEndpoint('admin', { cors: null, post: { handler } })
```

`cors: null` means no cross-origin access: no `Access-Control-*` header is ever written, no
preflight route is registered, and cross-origin requests are rejected — the endpoint serves
same-origin pages and non-browser clients only. Note that `null` means *as if `server.cors`
were unset*, not "most restrictive": an endpoint opting out under a hub with
`trustSameOrigin: false` regains the implicit same-origin trust. The WebSocket route and the
built-in endpoints always follow `server.cors` — only custom endpoints can override it.

Each endpoint's *merged* config is validated at startup: the `'*'`/`credentials` rule — browsers
reject the pair, so an endpoint opening itself to every origin under a hub with
`credentials: true` must disable them explicitly, `cors: { origin: '*', credentials: false }` —
plus field-by-field checks, so a typoed field or a stringly value in an override throws instead
of being silently ignored (`cors: false` is refused too — only `null` disables). Every such
startup error names the endpoint at fault.

Preflights are answered from the configured CORS alone — a handler `Response` that takes over
`Access-Control-Allow-Origin` affects only real responses, never its route's preflight.

#### Where CORS alone is not enough

Browsers do not apply CORS to WebSocket connections: any page can open one regardless of what
`Access-Control-Allow-Origin` says. And they send "simple" requests — e.g. a `text/plain` POST —
*without* a preflight; CORS only hides the response, but the request still reaches the server
carrying the visitor's cookies, and its timing stays observable. yhub closes these gaps itself:
a WebSocket upgrade or an api request — GET included — is rejected with `403` unless its
`Origin` is allowed by the cors config or same-origin, **also while `server.cors` is entirely
unset**. Denying a GET the browser would hide anyway costs nothing legitimate, and it keeps
response timing unobservable and expensive reads untriggerable cross-site. A request with no
`Origin` header (node clients, server-to-server, `<img>`/`<script>` embeds) is never
restricted; the auth plugin gates those. The gate follows Go 1.25's stdlib
`http.CrossOriginProtection`: `Sec-Fetch-Site` is consulted when a browser sends it (see
[Same-origin requests](#same-origin-requests)), the `Origin`/`Host` comparison is the fallback —
though yhub is stricter in gating GET, and never restricts requests without an `Origin` header
(browsers attach `Origin` to every cross-site request the gate is for).

#### Same-origin requests

A request whose `Origin` names the request's own `Host` (`host[:port]`, compared
case-insensitively) is same-origin: it passes the gate without being listed, so an app served
from the same host as yhub works with no cors configuration at all — same-origin responses need
no `Access-Control-*` header either. The scheme is deliberately not compared: behind a
TLS-terminating proxy yhub sees plain http while the browser's `Origin` says `https://…`. A
proxy that rewrites `Host` fails the comparison *closed* — list your origin in `cors.origin`
explicitly then. A browser that sends `Sec-Fetch-Site` (all of them since 2023) must also
report `same-origin` (or `none`) for the implicit trust to apply — an http page targeting the
https api reports `cross-site` and is denied, closing the scheme gap the comparison cannot
see, while an https page behind the TLS-terminating proxy still reports `same-origin` (the
header travels through untouched). The allowlist is unaffected either way, and requests
without the header fall back to the comparison alone. Set `trustSameOrigin: false` to drop the
implicit trust and enforce the
allowlist for every browser origin, same-origin included.

#### Origins are fixed at startup

The allowlist is resolved once at startup: there is no per-request origin callback and no
reload — adding an origin means a restart. Platforms where third parties share one apex
(Vercel-style `myapp-git-branch.vercel.app` previews) cannot be wildcarded safely: the
partial-prefix form `https://myapp-*.vercel.app` is refused at startup, and
`https://*.vercel.app` would allowlist every tenant on the platform. List such deploys
explicitly, or front yhub with a proxy that
authenticates the deployment itself and strips the `Origin` header (requests without an
`Origin` pass the gate; the auth plugin gates them like any other non-browser client).

#### Apps without a listable origin

Capacitor/Ionic apps (`capacitor://localhost`) and browser extensions
(`chrome-extension://<id>`) have perfectly listable origins — extensions must be listed even
though `host_permissions` bypasses CORS in-browser, because the origin gate still checks them.
Electron/webview apps loading from `file://` send `Origin: null`, which is never allowlistable
(`'null'` is also the origin of every sandboxed iframe on the internet) — such apps control
their network stack and should strip or replace the `Origin` header instead. An iframe widget
needs only the widget's own origin listed, whatever site embeds it: requests from inside the
iframe carry the widget's origin, not the embedder's.

#### What CORS does and does not protect

CORS is not an authorization mechanism. `origin: '*'` does not expose data the auth plugin would
refuse, because an attacker's server can call the api directly regardless — the auth plugin is
what protects your data. What an allowlist does prevent is a page on another origin using a
visitor's browser to call the api. That only becomes a real escalation together with
`credentials: true`, which is why `'*'` and `credentials` cannot be combined. The same applies to
any auth plugin that reads ambient credentials (cookies, http auth): pair it with an origin
allowlist — with `'*'`, any page on the internet can open a WebSocket or fire a simple POST in
the visitor's session.

Cookie-authenticated cross-site deployments have two more browser rules to satisfy, neither of
them CORS-shaped: session cookies must be `SameSite=None; Secure`, or the browser silently
withholds them from cross-site fetches *and* from the WebSocket handshake — the symptom is a
`401` from the auth plugin, not a CORS error. And browsers cannot attach an `Authorization`
header to a WebSocket: token-auth clients pass the token via the url or
`Sec-WebSocket-Protocol` for `authenticate` to pick up.

### YHub Import API

The `YHub` class is available when importing `@y/hub` directly. It exposes methods for reading and writing documents programmatically, bypassing the WebSocket and REST layers. This is useful for server-side scripts, migrations, and data pipelines.

#### `createYHub(config)`

```js
import { createYHub } from '@y/hub'
const yhub = await createYHub(config)
```

`createYHub` reads no environment variable: everything comes from `config`. Only the bin scripts
read the environment ([`.env.template`](.env.template)). The log level is that of the exported
`logger` (pino, default `info`): `import { logger } from '@y/hub'; logger.level = 'debug'`. The
compute threads take over the level it has when they start.

| Field | Type | Required | Description |
|---|---|---|---|
| `redis.url` | `string \| string[]` | yes | Redis connection URL. Redis 7.0 or later, or Valkey 7.2 or later, speaking RESP3. What it names depends on `redis.mode`. Its user, password and database are those of the Redis nodes in every mode. With `mode: 'cluster'` and `mode: 'sentinel'` it may be an array of urls: the nodes, or the sentinels, that YHub asks one after the other until one answers, so a process starts while some of them are unreachable. The user, the password, the database and `rediss:` are then those of the first url |
| `redis.mode` | `'standalone' \| 'cluster' \| 'sentinel'` | no | `standalone`: `redis.url` names the node. `cluster`: it names one node of a Redis Cluster, from which the others are discovered ([DEPLOYMENT.md](./DEPLOYMENT.md#redis-cluster)). `sentinel`: it names one sentinel, which names the master and the other sentinels ([DEPLOYMENT.md](./DEPLOYMENT.md#redis-sentinel)). Default: `standalone` |
| `redis.sentinelName` | `string` | with `mode: 'sentinel'` | The name of the master in the sentinels' configuration (`sentinel monitor <name> ...`) |
| `redis.sentinelOptions` | `object` | no | With `mode: 'sentinel'`: additional options passed to node-redis's `createSentinel` — further sentinels to ask first (`sentinelRootNodes`), the sentinels' own credentials (`sentinelClientOptions`), `nodeAddressMap`, `scanInterval`. YHub pings every sentinel connection once a second and drops one that was silent for 3 seconds (`sentinelClientOptions.pingInterval` and `sentinelClientOptions.socket.socketTimeout`; change them together, see [DEPLOYMENT.md](./DEPLOYMENT.md#redis-sentinel)). `replicaPoolSize` is not fully supported: it makes the client read from replicas, which can be behind the master, and YHub logs a warning when it is set (the known issues are listed there too) |
| `redis.prefix` | `string` | yes | Key prefix for all Redis entries (use a unique value per environment). Must not contain `{` |
| `redis.minMessageLifetime` | `number` | no | Minimum time in ms that update messages are kept in Redis streams before compaction. A server needs at least 20 000: it holds every gap of its Redis pub/sub connection against this lifetime, and a reconnect alone counts as a gap of up to 10 seconds (two of its 5-second pings). With less, every reconnect closes the server's sockets with `1013`. Default: 60 000 |
| `redis.cacheTtl` | `number` | no | TTL in seconds for cached API responses. Default: 5 |
| `redis.orgUpdatedFlushInterval` | `number` | no | Milliseconds between the writes of the orgs a process changed to the [updated orgs](#updated-orgs) index — each process collects them in memory and writes them in one request. A longer interval moves a busy org less often, so a lagging consumer reaches it sooner, but lists a change up to one interval later. Default: 1000 |
| `redis.clientOptions` | `object` | no | Additional options passed to the node-redis client, e.g. `{ pingInterval: 10000 }`. YHub still controls `url` and `RESP` (always 3); `redis.socket` is merged into the final socket config; `clientOptions.scripts` are merged with YHub's Lua scripts. On a cluster and with sentinels they apply to the client of every Redis node. |
| `redis.socket` | `object` | no | Custom socket options merged into the Redis client socket config. See [node-redis socket options](https://github.com/redis/node-redis/blob/master/docs/client-configuration.md#socket-options) for available options. |
| `postgres` | `string` | yes | PostgreSQL connection string |
| `postgresOptions` | `object` | no | Options passed to the [postgres.js](https://github.com/porsager/postgres#connection-details) client, spread over yhub's `{ connect_timeout: 60 }`. Without a statement timeout, a query stuck on a wedged database holds a rest request or a websocket's initial sync forever — bound it with `connection: { statement_timeout: 30000 }` (milliseconds, a server-side parameter set on every connection; a statement that exceeds it fails with `57014`). It applies to every query, the worker's included, so keep it above the slowest legitimate one. `max` sizes the connection pool per process (default: `10`), `idle_timeout` closes connections idle for that many seconds (default: never). |
| `persistence` | `PersistencePlugin[]` | yes | One or more storage plugins (e.g. `S3PersistenceV1`). At least one is required. |
| `auth` | `new (yhub) => AuthPlugin` | with `server` | The auth plugin: a subclass of `AuthPlugin`, built by `createAuthPlugin(def, { timeout })` (or [written by hand](#extending-authplugin), without its guards). yhub instantiates it with itself at startup as `yhub.auth` — see [Permissions](#permissions). Required with `server`: `createYHub` throws without it. Without a server it defaults to the bare `AuthPlugin`: anonymous callers, no permissions getters |
| `computePool` | `object` | no | The pool of worker threads that runs CPU-intensive Yjs work: merging, pruning, state vectors, changesets, activity and rollback. `yhub.computePool.stats()` returns `{ queued, busy, workers }`: tasks waiting for a thread, threads computing, live threads. |
| `computePool.maxThreads` | `number` | no | Worker threads in the pool. Set this explicitly when the process is restricted to a subset of cores — `os.cpus().length` does not reflect `taskset` or cgroup limits. Default: number of cpus - 1 |
| `computePool.maxQueue` | `number` | no | Tasks that may wait for a free thread. A queued task holds its documents in memory, so an unbounded queue grows with the load. A task beyond the limit is rejected with an error whose `code` is `'COMPUTE_QUEUE_FULL'`: rest requests answer `503` with `code: 'compute-queue-full'`, and a websocket's initial sync closes with `1013`. Both are transient, so clients retry. A compaction task rejected this way is retried by the worker later. Default: unlimited |
| `computePool.taskTimeout` | `number` | no | Milliseconds a task may run, and may wait for a thread. A running task that exceeds it has its thread killed (compute can't be cancelled cooperatively), which rejects the task so its caller can retry. A task still waiting for a thread after this long is rejected too. Default: 1 800 000 (30 minutes) |
| `computePool.resourceLimits` | `object` | no | Node's [`resourceLimits`](https://nodejs.org/api/worker_threads.html#new-workerfilename-options) of each thread: `maxOldGenerationSizeMb`, `maxYoungGenerationSizeMb`, `codeRangeSizeMb`, `stackSizeMb`. A thread that exceeds them dies, which rejects its task, and the pool replaces it. Without them, each thread may grow to the main thread's heap limit, so a few large merges at once can push the process past the memory of its container, and the OOM killer ends the whole process. `maxOldGenerationSizeMb` has no effect when the process runs with `--max-old-space-size` or `--max-heap-size`, including through `NODE_OPTIONS`: V8 applies these flags to every thread, the compute threads included, and yhub logs a warning at startup. Default: none (Node's defaults) |
| `useYNative` | `boolean` | no | Experimental: merge updates with the native yrs binding (`@y-crdt/yn`) instead of `@y/y`, in the compute threads and on the server. Prunes always run on `@y/y`. See the [README](README.md#experimental-native-merge-via-yrs-y-crdtyn). Default: `false` |
| `server` | `object \| null` | no | HTTP/WebSocket server config. Set to `null` to run without a server (worker/script mode). |
| `server.port` | `number` | yes* | Port to listen on |
| `server.api` | `ApiSpec[]` | no | Custom rest endpoints served under `/{apiPrefix}/{name}/{version}/...`, next to the built-in ones. See [Custom API endpoints](#custom-api-endpoints). |
| `server.apiPrefix` | `string` | no | First path segment under which all endpoints are served — built-in and custom rest endpoints plus the websocket route `/{apiPrefix}/ws/v1/...` — e.g. `'collaboration'` → `/collaboration/{name}/{version}/...`. A single path segment. Default: `'api'` |
| `server.maxDocSize` | `number` | no | Maximum Ydoc size in bytes, used for WebSocket payload limits (`maxPayloadLength`, and `maxBackpressure` at 1.2x). Updates are never split across frames, so this must exceed the largest document — a client that sends a bigger frame is disconnected without a close frame (the client reports `1006`). One whose sync step 1 carries a state vector of 10% of it or more is closed with the permanent `1009`. Default: 500 MB |
| `server.wsKeepAliveInterval` | `number \| null` | no | Milliseconds without a message to a client after which the server sends it an empty awareness message (zero entries — it carries no state, so every connection gets it regardless of the awareness facet). Clients reconnect when they receive nothing for a while (`@y/websocket`: `socketTimeout`, 45 s), and websocket pings don't reach client code, so an idle document would reconnect-loop without it. `null` disables. Default: `20000` |
| `server.maxVersionSize` | `number` | no | Maximum size of the client's part of a [named version](#versions) — the characters of its `name` plus the bytes of its lib0-any encoded `custom` data; larger writes answer `413`. Versions ride along in activity responses. Default: 64 KB |
| `server.cors` | `object \| null` | no | Cross-origin resource sharing — see [CORS](#cors). **While this is unset, cross-origin browser access is closed**: no `Access-Control-*` header is sent, and cross-origin WebSocket upgrades and api requests are denied. Same-origin pages and non-browser clients are unaffected. |
| `server.cors.origin` | `string \| string[]` | yes* | `'*'` for every origin, one origin, or an allowlist. An allowlist echoes back the request's `Origin` when it matches and sends `Vary: Origin`; a request from a non-matching origin is denied. An entry may start its host with `*.` — `https://*.example.com` matches every host under `example.com` but never the apex, and ports must be spelled out. Only wildcard a domain you own outright: `https://*.co.uk`-style public-suffix wildcards are accepted but allowlist every site under the suffix. |
| `server.cors.credentials` | `boolean` | no | Send `Access-Control-Allow-Credentials: true`, letting browsers send cookies and http auth. Requires a concrete `origin` — `'*'` together with `credentials` throws at startup, because browsers reject the pair. Default: `false` |
| `server.cors.trustSameOrigin` | `boolean` | no | Trust browser requests whose `Origin` names the request's own `Host`: they pass the origin gate without being listed — the scheme is not compared, so TLS-terminating proxies keep working, but a browser that sends `Sec-Fetch-Site` must also report `same-origin`/`none`, which closes the scheme gap. Set `false` to enforce the allowlist for every browser origin, same-origin included. Affects only the origin gate on WebSocket upgrades and api requests. Default: `true` |
| `server.cors.allowHeaders` | `string[]` | no | `Access-Control-Allow-Headers` on the preflight. Setting it **replaces** the default, so re-list `Content-Type` and `Authorization` alongside your own headers. `['*', 'Authorization']` allows everything — the Fetch wildcard never covers `Authorization`, so a bare `['*']` throws at startup. Default: `['Content-Type', 'Authorization']` — `Authorization` is never a "simple" header, so every authorized browser request preflights and would fail without it. |
| `server.cors.exposeHeaders` | `string[]` | no | `Access-Control-Expose-Headers` — response headers browser code may read. |
| `server.cors.maxAge` | `number` | no | `Access-Control-Max-Age` in seconds (a non-negative integer; browsers cap it, e.g. Chrome at `7200`). Default: `3600` |
| `worker` | `object \| null` | no | Background compaction worker config. Set to `null` to disable. |
| `worker.taskConcurrency` | `number` | yes* | Maximum number of tasks to process in parallel. Besides the compaction tasks, the `presence` task of an org takes a slot while it runs |
| `worker.taskDebounce` | `number` | no | Milliseconds before a worker picks up a compaction task. Also the lease timeout: a task held by a crashed worker is claimed by another one within twice this time — a worker renews the lease of the tasks it is running, so this does not have to exceed the compaction time. It is also how often a worker checks who is still connected to an org with open websockets (see [`yhub.getPresence`](#yhubgetpresenceorg-opts)). Default: 120 000 |
| `worker.taskTimeout` | `number` | no | Milliseconds a compaction task may run. A task that exceeds it — stuck where it can't be killed, such as on a wedged S3 or PostgreSQL socket — is abandoned: the worker stops renewing its lease, so another worker reclaims the document instead of it staying leased forever. Its compute calls are bounded by `computePool.taskTimeout` on their own. Default: 1 800 000 (30 minutes) |
| `worker.events.docUpdate` | `function` | no | Called with the merged document, just before it is persisted. See [Worker events](#worker-events). |
| `worker.events.taskStart` | `function` | no | Called when a compaction task starts. See [Worker events](#worker-events). |
| `worker.events.taskComplete` | `function` | no | Called when a compaction task finishes, successfully or not. See [Worker events](#worker-events). |

**Example: full server setup**

```js
import { createYHub, createAuthPlugin, createDocumentPermissions } from '@y/hub'
import { S3PersistenceV1 } from '@y/hub/plugins/s3'

const grant = createDocumentPermissions({ ydoc: 'cru-', awareness: '-ru-', history: { from: 0 }, endpoint: { '*': 'crud' } })

const yhub = await createYHub({
  redis: {
    url: 'redis://localhost:6379',
    prefix: 'yhub:prod',
    // Optional: pass node-redis client options, such as keepalive PINGs.
    // clientOptions: { pingInterval: 10000 },
    // Optional: custom socket options for TLS, etc.
    // socket: { rejectUnauthorized: false, ca: fs.readFileSync('/path/to/ca.pem', 'utf-8') }
  },
  postgres: 'postgres://user:pass@localhost/yhub',
  // Optional: postgres.js client options, e.g. bound every statement.
  // postgresOptions: { max: 20, idle_timeout: 60, connection: { statement_timeout: 30000 } },
  persistence: [
    new S3PersistenceV1({ bucket: 'my-bucket', /* ... */ })
  ],
  auth: createAuthPlugin({
    authenticate: async (yhub, req) => ({ userid: req.getHeader('x-user-id') }),
    // the batch check (filterAuthorizedDocuments) defaults to asking this getter
    getDocumentPermissions: async (yhub, docRefs) => docRefs.map(docRef => ({ resource: docRef, permissions: grant }))
  }),
  server: {
    port: 8080
  },
  worker: { taskConcurrency: 10 }
})
```

**Example: script / worker-only mode (no HTTP server)**

```js
const yhub = await createYHub({
  redis: { url: 'redis://localhost:6379', prefix: 'yhub:prod' },
  postgres: 'postgres://user:pass@localhost/yhub',
  persistence: [ new S3PersistenceV1({ /* ... */ }) ],
  server: null,
  worker: null
})
```

#### Worker events

Optional observability callbacks on `worker.events`, invoked by the compaction worker. Every
payload identifies its document with **`docRef`** (`{ org, docid, branch }`) — that property was
called `room` before 0.8.0. They cover compaction tasks only: the `presence` task of an org (see
[`yhub.getPresence`](#yhubgetpresenceorg-opts)) calls none of them.

| Event | Payload | When |
|---|---|---|
| `taskStart` | `{ docRef, timestamp }` | A compaction task starts, before it reads anything. `timestamp` is unix milliseconds. |
| `docUpdate` | the merged `DocTable` plus `docRef` | The document's clock moved — new content was merged, or a prune or a soft deletion changed it — and the row is about to be written. **Not** called for a task that finds nothing to persist and only trims the stream. |
| `taskComplete` | `{ docRef, duration, error }` | The task finished. Fires from a `finally`, so it also covers trim-only passes and failures: `error` is the `Error` that aborted the task, or `null`. `duration` is milliseconds since the matching `taskStart` `timestamp`. |

Not every `taskStart` is followed by a `docUpdate` — a task on a document whose stream holds
nothing that changes it (auth checks only, or content already persisted) takes the trim-only path —
but every `taskStart` is followed by a `taskComplete`.

`docUpdate` receives the same fields as [`yhub.getDoc`](#yhubgetdocdocref-include-opts) with
`{ gc: true, nongc: true, contentmap: true, contentids: true }`, plus `docRef`: `gcDoc`,
`nongcDoc`, `contentmap` and `contentids` are populated, `lastPersistedClock` / `lastClock`
bracket what this compaction is persisting (the row is written at `lastClock`; `streamClock` is
the stream's last entry, an auth check included, and is what gets trimmed), and `tombstone` is set
when the document is soft-deleted. `references` and `awareness` are always `null` — the worker resolves references for
its own bookkeeping and does not expose them here.

The callbacks are invoked synchronously and their return value is ignored, so an `async` callback
is not awaited and its rejection surfaces as an unhandled rejection. A callback that throws
*synchronously* propagates into the task: from `docUpdate` that aborts the compaction before the
document is stored, leaving the task to be retried after `worker.taskDebounce`. Keep them cheap and
handle your own errors.

```js
worker: {
  taskConcurrency: 10,
  events: {
    taskStart: ({ docRef }) => metrics.increment('compaction.started', { org: docRef.org }),
    docUpdate: ({ docRef, gcDoc }) => metrics.gauge('doc.bytes', gcDoc.byteLength, { org: docRef.org }),
    taskComplete: ({ docRef, duration, error }) => {
      metrics.timing('compaction.duration', duration, { org: docRef.org })
      if (error != null) log.error({ err: error, docRef }, 'compaction failed')
    }
  }
}
```

#### `yhub.destroy(opts?)`

Shut the instance down gracefully. Once the returned promise resolves, nothing the instance opened
keeps the process alive, so it exits by itself.

```ts
yhub.destroy(opts?: { drainMs?: number }): Promise<void>
```

| Option | Type | Default | Description |
|---|---|---|---|
| `drainMs` | `number` | `0` | How long to wait for running compaction tasks to finish, and for websocket clients to acknowledge the close. |

1. **Worker**: stops claiming tasks and waits up to `drainMs` for the running ones, renewing their
   leases meanwhile, so no other worker claims a long compaction while it drains.
2. **Server** (at the same time as the worker): stops accepting connections, closes every
   websocket with `4503` `'server shutting down'` (exported as `wsCloseDraining`) and waits up to
   `drainMs` for the clients to acknowledge. Whatever is left is then terminated without a close
   frame, and in-flight REST requests are dropped.
3. Closes the compute pool, the redis connections and the postgres pool. Commands already sent get
   up to 10 seconds to be answered, so the departures of the closing connections still reach
   redis. Then the redis connections are dropped, so a redis that stopped answering can't hold
   the shutdown. A task still running at this point fails, and another worker claims it within
   twice `worker.taskDebounce`.

`4503` is transient: clients reconnect, and land on another instance behind the load balancer.
Idempotent: later calls return the first call's promise, whatever their `drainMs`.

`bin/server.js`, `bin/worker.js` and `bin/yhub.js` call it on `SIGTERM` and `SIGINT` with
`drainMs` from `YHUB_SHUTDOWN_DRAIN_MS` (default 15 000 — an upper bound: the shutdown is over as
soon as the running compactions are). Pressing Ctrl-C a second time kills the process at once. Wire
it the same way when you embed y/hub:

```js
const yhub = await createYHub(config)
const destroy = () => yhub.destroy({ drainMs: 15_000 })
process.once('SIGTERM', destroy)
process.once('SIGINT', destroy)
```

#### `yhub.getDoc(docRef, include, opts?)`

Retrieve the current state of a document, merging any in-memory Redis updates with the persisted state.

```ts
yhub.getDoc(
  docRef: { org: string, docid: string, branch: string },
  include: {
    gc?: boolean,
    nongc?: boolean,
    contentmap?: boolean,
    contentids?: boolean,
    references?: boolean,
    awareness?: boolean
  },
  opts?: { gcOnMerge?: boolean }  // default: true
): Promise<{
  gcDoc: Uint8Array | null,
  nongcDoc: Uint8Array | null,
  contentmap: Uint8Array | null,
  contentids: Uint8Array | null,
  references: Array<{ assetId, asset }> | null,
  awareness: Uint8Array | null,     // an awareness message with the clients that are present
  awarenessClock: number | null,    // with `awareness`: the stamp of its last change - where a subscriber resumes
  lastClock: string,         // the last message that changed the document (an update, a prune, its deletion) - what compaction persists at, the listing's `t`
  streamClock: string,       // the stream's last entry of any kind, an auth check included - where a subscriber resumes
  lastPersistedClock: string // the clock of the persisted rows
}>
```

Only fields listed in `include` with a truthy value are populated; the rest are `null`. Set `gcOnMerge: false` to keep full history in the returned `gcDoc`.

`tombstone` is always returned — `null` for a document that was never deleted — and is read in the same statement as the document, so it costs no extra round trip.

**`getDoc` does not refuse a deleted document; it reports one.** Deciding what that means belongs to the caller: the built-in endpoints throw `DocDeletedError` (exported from `@y/hub`), which `registerApi` answers with `404 { code: 'doc-deleted' }`; the WebSocket path closes with `4404`; the compact worker carries on, because it still has to trim the stream. A custom endpoint that reads a document is in the same position and should do the same:

```js
const { gcDoc, tombstone } = await req.yhub.getDoc(req.docRef, { gc: true })
if (tombstone != null) throw new DocDeletedError(req.docRef, tombstone)
```

**Example**

```js
import * as Y from '@y/y'

const { gcDoc } = await yhub.getDoc(
  { org: 'my-org', docid: 'my-doc', branch: 'main' },
  { gc: true }
)
const ydoc = Y.createDocFromUpdate(gcDoc)
```

#### `yhub.unsafePersistDoc(docRef, update, attributions)`

Attribute and persist a Yjs update directly to the database, without distributing it via Redis or WebSocket. Multiple calls for the same document are merged on next retrieval.

> **Warning:** connected clients will not see the changes until they reconnect. A poller of
> [updated documents](#updated-documents) that reads while the call is running can miss the
> document until its next change (see **Clocks** there).

```ts
yhub.unsafePersistDoc(
  docRef: { org: string, docid: string, branch: string },
  update: Uint8Array,          // encoded Yjs update (e.g. Y.encodeStateAsUpdate)
  attributions: { by?: string } // optional author user-id
): Promise<void>
```

**Example**

```js
import * as Y from '@y/y'

const ydoc = new Y.Doc()
ydoc.getText('content').insert(0, 'Hello from a script')

await yhub.unsafePersistDoc(
  { org: 'my-org', docid: 'my-doc', branch: 'main' },
  Y.encodeStateAsUpdate(ydoc),
  { by: 'import-script' }
)
```

#### `yhub.pruneDoc(docRef, filters)`

Permanently prune *churned* history — content that was both inserted **and** deleted within the
filtered range. The prune is distributed via the Redis stream and baked into persistence on the next
compaction. This is the programmatic equivalent of `POST /api/prune/v1/{org}/{docid}`.

> **Warning:** pruning is irreversible. Live content (inserted but never deleted) and the current
> visible document state are never affected.

```ts
yhub.pruneDoc(
  docRef: { org: string, docid: string, branch: string },
  filters: {
    from?: number,
    to?: number,
    by?: string,
    contentIds?: Uint8Array,                              // encoded Y.ContentIds
    withCustomAttributions?: Array<{ k: string, v: string }> | null
  }
): Promise<void>
```

Provide at least one filter. If no churned content matches the filters, the call is a no-op.

**Example**

```js
const docRef = { org: 'my-org', docid: 'my-doc', branch: 'main' }

// Compact all churn from the last hour
await yhub.pruneDoc(docRef, { from: Date.now() - 60 * 60 * 1000, to: Date.now() })

// Compact the entire document history
await yhub.pruneDoc(docRef, { from: 0, to: Number.MAX_SAFE_INTEGER })
```

#### `yhub.recheckAuth(docRef, opts?)`

Force a permission re-check for the WebSocket connections of a document — use it when permissions
changed and connected clients should be affected immediately, not just on their next connect. The
directive is distributed via the Redis stream, so it reaches connections on **all** servers. Each
matching connection re-evaluates `yhub.auth.getDocumentPermissions([docRef], authInfo)` and is
disconnected with close code `4401` (`'permission revoked'`) when the permissions the socket
consumes changed: the `ydoc` mask, the `awareness` mask, the effective `ws` endpoint mask, or — on
`gc=false` connections — whether full history is still granted. Downgrades and upgrades alike
bounce (the client reconnects, re-authenticates, and resyncs at its new access level; a
still-revoked client is rejected with `403 Forbidden` at upgrade), while REST-only facets (`delete`,
`history.rollback`/`prune`/`version`/`publish`, the other `endpoint` entries) never bounce a live connection. A failing auth plugin fails closed: the connection is disconnected, but with the
transient close code `1013` (`'auth recheck failed'`) — clients keep reconnecting and recover once
the auth backend does.

```ts
yhub.recheckAuth(
  docRef: { org: string, docid: string, branch: string },
  opts?: {
    users?: Array<string | { [key: string]: any }> | null,  // default: null = every connection
    forceDisconnect?: boolean                               // default: false
  }
): Promise<void>
```

**Matchers.** `users: null` matches every connection in the document. A string matches connections with
that `userid`. A plain object matches a connection when each of its top-level properties deep-equals
the corresponding property of the connection's authInfo — the authInfo may have additional
properties, so `{ userid: 'X' }` matches the authInfo `{ userid: 'X', name: 'Kevin' }`, and `{}`
matches everything — anonymous connections (authInfo `null`) included, which nothing else
matches. Properties are compared with deep equality as a whole (no recursive subset
matching: `{ roles: ['editor'] }` does not match an authInfo with `roles: ['editor', 'admin']`).
Matchers must be plain JSON-ish values from trusted code — values that don't survive lib0
`encodeAny` are unsupported: functions never match, while a `Date` or `Map` decodes to the empty
object `{}` and therefore matches **every** connection.

**`forceDisconnect: true`** disconnects matching connections *without* re-checking. This drops
sessions, it does not revoke access: clients auto-reconnect and re-authenticate within
milliseconds, so revoke in your auth backend first. Force-disconnecting every connection of a busy
document causes a reconnect thundering herd — all clients re-run the upgrade auth and initial sync at
once.

**Client handling.** `4401` is a permanent close code — stop auto-reconnecting and re-authenticate
(rule and snippet under [Errors](#errors)). `@y/websocket` reconnects indefinitely by default:
without that handler a kicked, still-revoked client retries every ≤2.5s, hitting your auth backend
with a `403` each time.

**Auth plugin contract.** The re-check reuses the `authInfo` captured at connect
(`authenticate` cannot be re-run — the original HTTP request is gone). `getDocumentPermissions`
must consult a live authority (database, permission service) for the re-check to be meaningful;
if permissions are derived from claims embedded in the authInfo itself (e.g. permission objects
listed in a JWT payload), a re-check recomputes the same stale answer — rely on `forceDisconnect`
plus short token TTLs, or a revocation list inside `getDocumentPermissions`, instead.

There is deliberately no built-in REST route: expose it as a [custom API endpoint](#custom-api-endpoints)
gated by a named `endpoint` grant if you need HTTP access:

```js
// callable only by subjects whose permissions grant e.g. endpoint: { 'recheck-auth': 'c---' }
createApiEndpoint('recheck-auth', {
  post: { handler: async req => { await req.yhub.recheckAuth(req.docRef, await req.any()) } }
})
```

> **Rolling upgrades:** servers and workers running a version older than this feature fail reading
> a document stream that contains an `auth:check:v1` entry (for up to `minMessageLifetime`). Deploy the
> new version to all processes before the first `recheckAuth` call.

#### `yhub.deleteDoc(docRef, opts?)`

Delete a document. **Deletion is per branch** — deleting a document with all of its branches means
deleting each of them. Deleting a whole document or a whole organization at once is not supported yet.

```ts
yhub.deleteDoc(
  docRef: { org: string, docid: string, branch: string },
  opts?: { hard?: boolean, by?: string | null }  // default: { hard: false, by: null }
): Promise<{ org, docid, branch, deletedAt: number, hard: boolean, purgedAt: number|null, by: string|null }>
```

A **soft** deletion (the default) only records that the document is gone. Reads report it as deleted,
connected clients are disconnected, but its rows and S3 objects are left alone and **compaction
keeps running** — so updates that were still on the Redis stream are persisted rather than trimmed
away unpersisted, and [`restoreDoc`](#yhubrestoredocdocref) brings the document back with its full
history. Erasing the content later is left to a retention task built on
[`getTombstones`](#yhubgettombstonesorg-filters) — see [Retention](#retention).

A **hard** deletion additionally clears the stream and erases every row and asset immediately, and
cannot be undone. The stream then holds only the notice that disconnects the clients, and is
removed once that notice is older than `redis.minMessageLifetime`, like any other stream. Compaction never persists a hard-deleted document again — the barrier lives inside
the `INSERT` itself, so it also catches a compaction that was already merging when the deletion
landed, and `unsafePersistDoc`, which bypasses both stream and API.

Idempotent: a repeated deletion keeps the original `deletedAt` (a retry must not extend a
retention window), and a soft deletion can be upgraded to a hard one, never the reverse. Re-running
a hard deletion re-runs the purge, which is how a compaction that was still in flight the first
time gets cleaned up.

`hard` is deliberately not reachable over REST. `purpose` is advisory — an auth plugin that ignores
it grants deletion to everyone who can write — so irreversible erasure stays programmatic, like
`recheckAuth`.

**What "hard delete" guarantees.** The document becomes unrecoverable *through the API*, and objects
referenced by persistence plugins are handed to them for deletion. It is not a guarantee that every byte
has already left the store — plugins may defer (`S3PersistenceV1` does, to let concurrent readers
finish) — nor that every byte is reachable to begin with: branches excluded by `S3PersistenceV1`'s
`branches` allowlist, and rows written before offloading covered them, keep their blobs inline in
`yhub_ydoc_v1` — a deleted row survives until autovacuum and lives on in WAL, replicas, and any
earlier base backup.

On a versioning-enabled bucket, `S3PersistenceV1` deletes the object version recorded at store
time by default (`deleteVersions: true`). Versions it has no record of — objects stored before the
version was recorded, duplicates left by a crashed or concurrent compaction, or objects no row
ever referenced — are not searched for and deleted; expiring them is the operator's job, e.g. via
bucket lifecycle rules. Best-effort caveats apply here too: a deferred deletion is dropped if the
process exits within its grace window (`deleteDelay`, 10 seconds by default, and not worth
lowering — it is what lets an in-flight reader finish). A deletion that fails with a transient error
(a dropped connection, a timeout, `5xx`, throttling) is retried by the AWS SDK
(`client.maxAttempts`, 3 attempts by default); anything else, and a deletion whose retries fail too,
is logged and dropped. With `deleteVersions: false` nothing is erased at all: deletes leave markers,
and cleanup — or restoration of the raw bytes — is the operator's job.

**Writes after a deletion** are not rejected at the Redis layer: a client that has not noticed yet can
still push updates onto the stream. They are never persisted for a hard-deleted document, and are trimmed
away with the rest of the stream.

**Client handling.** Connected clients are disconnected with close code `4404`
(`'document deleted'`, exported as `wsCloseDocDeleted`) — permanent, so the band rule under
[Errors](#errors) already stops the reconnect loop. A deleted document additionally warrants
dropping the local copy, which no generic handler can do for you:

```js
provider.on('connection-close', event => {
  if (event?.code === 4404) indexeddbProvider.clearData()
})
```

Without that, a local copy in IndexedDB outlives the deletion and re-syncs into any document later
created under the same docid.

#### `yhub.restoreDoc(docRef)`

Undo a soft deletion, making the document readable again. Its content was never touched, so it comes
back with its full history. Refuses a hard deletion, and a soft one whose content was already purged
— in both cases dropping the record would resurrect a partial document, since `getDoc` merges every
row it finds and a straggling compaction may have left some behind. Restoring a document that was
never deleted is a no-op.

#### `yhub.getTombstones(org, filters?)`

```ts
yhub.getTombstones(
  org: string,
  filters?: { purged?: boolean, before?: number }
): Promise<Array<{ org, docid, branch, deletedAt: number, hard: boolean, purgedAt: number|null, by: string|null }>>
```

The deletions recorded for `org`. `purged: false` selects the documents whose content still exists,
and `before` bounds `deletedAt` (unix ms).

#### Retention

y/hub ships no retention sweeper; deciding when a soft-deleted document is due is up to the
integrator. A daily task is the whole of it:

```js
const RETENTION = 30 * 24 * 60 * 60 * 1000
const due = await yhub.getTombstones(org, { purged: false, before: Date.now() - RETENTION })
for (const doc of due) {
  await yhub.deleteDoc(doc, { hard: true })   // upgrades the deletion and erases the content
}
```

Erasing content is deliberately not a verb of its own. It is only safe once `hard` is set — that is
what arms the barrier in `Persistence.store` against a compaction still in flight — so purging a
merely soft-deleted document would let a straggler write its rows straight back. Hard-deleting an
already-soft-deleted document keeps the original `deletedAt`, so a sweep does not restart anyone's
retention window, and re-running it over a document it already handled is a no-op.

`purgedAt` records that the document's rows are gone and its assets have been handed to the
persistence plugins for deletion — not that every byte has already left the store, since a plugin
may defer (`S3PersistenceV1` does, to let concurrent readers finish). Rows are always dropped before
the assets they point at, so an interrupted purge leaves an orphaned object, never a reference to a
missing one.

#### `yhub.getPresence(org, opts?)`

```ts
yhub.getPresence(
  org: string,
  opts?: { docs?: Array<{ docid: string, branch: string }>, since?: string }
): Promise<{
  docs: Array<{ docid: string, branch: string, userids: Array<string> }>,
  next?: string,
  full?: boolean
}>
```

Which users are connected to which documents of `org`, by `userid`. A user is present in a
document while a websocket that is authenticated as that user is connected to it. Awareness plays
no part: a connection that never sent a state is listed. Not listed are a connection that
connected with `presence=false`, an anonymous connection, a REST request (also a `PATCH` that
writes awareness) and an [agent](#yhubagenttaskdocref-opts-handler).

* **With `docs`:** one entry per document that was asked for, in that order. `userids` is empty if
  nobody is present. The answer has no `next` and no `full`. The cost follows the list, not the
  size of the org.
* **Without options:** every document of the org in which somebody is present. `full` is `true`.
* **With `since`:** the documents whose presence changed after it, each with everybody who is
  present. A document that emptied has no `userids`. If the changes cannot answer the cursor,
  `full` is `true` and the answer is every document in which somebody is present: whatever the
  caller held before is void. That is the case for a cursor older than `redis.minMessageLifetime`,
  for one that Redis never handed out, and after Redis lost its record.
* **`next`** is the `since` of the next call: a string to store and hand back, not a time.
* A user with two tabs on a document is listed once. The answer holds `userid`s and nothing else:
  no connection ids, no count, no times.
* The method works in every process, also in one that runs only a worker.

```js
// the people in the documents of a search result
const docs = hits.map(({ docid }) => ({ docid, branch: 'main' }))
const present = await yhub.getPresence(org, { docs })
```

```js
// follow an org
/** @type {Map<string, Array<string>>} document → userids */
const present = new Map()
let since
const poll = async () => {
  const { full, docs, next } = await yhub.getPresence(org, { since })
  if (full) present.clear()
  docs.forEach(({ docid, branch, userids }) => {
    const doc = `${docid}:${branch}`
    userids.length > 0 ? present.set(doc, userids) : present.delete(doc)
  })
  since = next
}
```

**How current the answer is.** A server renews its connections every 15 seconds, and a connection
is present while its last renewal is at most 30 seconds old (the `outdatedTimeout` of
`@y/protocols/awareness`).

* An open and a close are in the next answer.
* The users of a server that died leave an answer for `docs`, and an answer with `full`, 30 seconds
  after its last renewal.
* A caller that follows with `since` is told once a worker checked the org: 60 seconds after that
  renewal at the earliest, and `worker.taskDebounce` later at the latest. Until then it holds the
  users of the dead server.
* A server that stalls for more than 15 seconds, or cannot reach Redis for that long, can lose its
  users from the answers until its next renewal, which is announced to a caller with `since`.
  While Redis is not ready a server tries every 5 seconds, so its users are back that soon after
  Redis is.

**There is no permission.** The method is for the code of whoever runs the hub, and there is no
REST endpoint. What that code owes the users:

* y/hub records who is connected to which document in every deployment, whether or not
  `getPresence` is called. There is no option that turns it off. Whoever runs the hub is the
  controller of that data, or processes it for one.
* Tell the users, and give them a way out: a client that connects with `presence=false` is not
  listed. An operator who has no use for presence has every client send it. The servers then
  write nothing.
* Show a user only the documents that user may open, for example by passing the answer through
  [`yhub.auth.filterAuthorizedDocuments`](#batch-checks-filterauthorizeddocuments). An answer for
  a whole org tells who works on which document, also on the ones a viewer cannot open.
* Where the users are employees: involve the works council, the CSE or the unions before the
  answer is used, and make a data protection impact assessment if it is used to oversee people.
* Whoever stores the answers builds a history of who read what. That is a purpose of its own, with
  its own legal basis and its own retention.
* The same holds for what y/hub logs already: one info line per websocket that connects or closes,
  with `userid`, document and IP address. How long those lines are kept is the operator's decision.

The design, its measurements and the legal reading behind these notes are in
[proposals/presence-index.md](proposals/presence-index.md).

#### `yhub.agentTask(docRef, opts, handler)`

Run an LLM agent task against a document. The handler receives a freshly hydrated `Y.Doc` (snapshot of the document's current state) and a new `Awareness` instance bound to it. Edits made inside the handler are streamed to all connected clients in real time with attribution derived from the options. The returned promise resolves with the handler's return value **only after** the agent's awareness has been cleared.

```ts
yhub.agentTask(
  docRef: { org: string, docid: string, branch: string },
  opts: {
    author?: string,             // user-id recorded as `insert` / `delete`
    displayedAuthor?: string,    // awareness `user.name` (defaults to `author`)
    promptBy?: string,           // sugar for customAttributions: [{ k: 'promptBy', v: promptBy }]
    customAttributions?: Array<{ k: string, v: string }>,
    clearAwareness?: number | false  // seconds; 0 = immediate (default); false = leave in place
  },
  handler: (ydoc: Y.Doc, awareness: Awareness) => Promise<R> | R
): Promise<R>
```

Behavior:

* The handler's `ydoc` is a snapshot at task start; concurrent edits from other clients during the task are **not** merged back in. The handler's own edits are still distributed live.
* `author` flows into the standard `insert` / `delete` content attributions, the same way the authenticated user-id does on the WS and REST paths. `customAttributions` entries become `insert:${k}` / `delete:${k}` attributions, matching the `customAttributions` shape accepted by `PATCH /api/ydoc/v1` and the WebSocket query param. `promptBy` is sugar for one such entry and is merged with any explicit `customAttributions`.
* `displayedAuthor` is pre-seeded into the agent's awareness as `{ user: { name: displayedAuthor } }` so other clients can render the agent (cursor labels, presence panels). It is **never** recorded in the contentmap. The handler can replace or augment it with `awareness.setLocalState(...)`. Like every awareness state, the agent's state is stamped with a `userid`: its `author` (`null` without one).
* On success, awareness is cleared after `clearAwareness` seconds (default `0` = immediately; `false` = don't clear). With `false`, the state stays for 30 seconds — an awareness state that is not renewed expires. On any error — from the handler or from the underlying stream forwarding — awareness is cleared **immediately** regardless of `clearAwareness`, and the error is re-thrown from the returned promise.

**Example**

```js
await yhub.agentTask(
  { org: 'my-org', docid: 'my-doc', branch: 'main' },
  {
    author: 'agent-user-id',
    displayedAuthor: 'Claude',
    promptBy: 'kevin-user-id',
    customAttributions: [{ k: 'model', v: 'opus-4.7' }],
    clearAwareness: 20
  },
  async (ydoc, awareness) => {
    // awareness already advertises { user: { name: 'Claude' } }
    ydoc.get().applyDelta(delta.create().insert('Hello from the agent').done())
  }
)
```
