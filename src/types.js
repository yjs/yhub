import * as s from 'lib0/schema'
import * as object from 'lib0/object'

/**
 * # Asset
 *
 * Types of content we deal with (v1 encoded ydocs, v2 encoded ydocs, v1 encoded contentmaps, ..)
 *
 * # AssetIds
 *
 * Describe how to retrieve any asset.
 */

/**
 * An org name: a nonempty string. Every key of an org carries the redis cluster hash tag
 * `{<org>}`, and `{}` is no hash tag - the keys of an org named `''` would fall into different
 * slots. Every schema that carries an org name parses it with this one. A route needs no check:
 * a path with an empty `{org}` segment matches none.
 */
export const $org = /** @type {s.Schema<string>} */ (s.$custom(o => s.$string.check(o) && o !== ''))

/**
 * A learn clock, the cursor of the global updated listing (see `redis/global.js`): `<ms>-<seq>`
 * with `seq` below 1000, or a plain `<ms>`, which is read as `<ms>-0`.
 */
export const $learnClock = /** @type {s.Schema<string>} */ (s.$custom(o => s.$string.check(o) && /^\d+(-\d{1,3})?$/.test(o)))

export const $ydocAssetId = s.$({
  type: s.$literal('id:ydoc:v1'),
  org: $org,
  docid: s.$string,
  branch: s.$string,
  t: s.$string,
  gc: s.$boolean
})

export const $contentMapAssetId = s.$({
  type: s.$literal('id:contentmap:v1'),
  org: $org,
  docid: s.$string,
  branch: s.$string,
  t: s.$string
})

export const $contentidsAssetId = s.$({
  type: s.$literal('id:contentids:v1'),
  org: $org,
  docid: s.$string,
  branch: s.$string,
  t: s.$string
})

export const $contentMapAsset = s.$({
  type: s.$literal('asset:contentmap:v1'),
  contentmap: s.$uint8Array
})

export const $contentidsAsset = s.$({
  type: s.$literal('asset:contentids:v1'),
  contentids: s.$uint8Array
})

export const $ydocAsset = s.$({
  type: s.$literal('asset:ydoc:v1'),
  update: s.$uint8Array
})

export const $retrievableAsset = s.$({
  type: s.$literal('asset:retrievable:v1'),
  plugin: s.$string
})

export const $assetId = s.$union($ydocAssetId, $contentMapAssetId, $contentidsAssetId)

export const $asset = s.$union($ydocAsset, $contentMapAsset, $contentidsAsset, $retrievableAsset)

/**
 * @typedef {s.Unwrap<typeof $retrievableAsset>} RetrievableAsset
 */

/**
 * @typedef {s.Unwrap<typeof $asset>} Asset
 */

/**
 * @typedef {s.Unwrap<typeof $assetId>} AssetId
 */

/**
 * Helpful utility to implement a generic storage module.
 *
 * @param {AssetId} assetId
 */
export const assetIdToString = assetId => {
  switch (assetId.type) {
    case 'id:ydoc:v1':
      return `${assetId.type}/${encodeURIComponent(assetId.org)}/${encodeURIComponent(assetId.docid)}/${encodeURIComponent(assetId.branch)}/${assetId.gc ? 1 : 0}/${encodeURIComponent(assetId.t)}`
    case 'id:contentmap:v1':
    case 'id:contentids:v1':
      return `${assetId.type}/${encodeURIComponent(assetId.org)}/${encodeURIComponent(assetId.docid)}/${encodeURIComponent(assetId.branch)}/${encodeURIComponent(assetId.t)}`
  }
  s.$never.expect(assetId)
}

/**
 * @param {string} assetIdString
 * @returns {AssetId}
 */
export const assetIdFromString = assetIdString => {
  const parts = assetIdString.split('/')
  const type = parts[0]
  switch (type) {
    case 'id:ydoc:v1':
      return {
        type,
        org: decodeURIComponent(parts[1]),
        docid: decodeURIComponent(parts[2]),
        branch: decodeURIComponent(parts[3]),
        gc: parts[4] === '1',
        t: decodeURIComponent(parts[5])
      }
    case 'id:contentmap:v1':
    case 'id:contentids:v1':
      return {
        type,
        org: decodeURIComponent(parts[1]),
        docid: decodeURIComponent(parts[2]),
        branch: decodeURIComponent(parts[3]),
        t: decodeURIComponent(parts[4])
      }
  }
  throw new Error(`Unknown asset type: ${type}`)
}

export const $updateMessage = s.$({
  type: s.$literal('ydoc:update:v1'),
  update: s.$uint8Array,
  contentmap: s.$uint8Array
})

/**
 * Directive to permanently prune churned history. `prune` is an `IdSet` (serialized with
 * `Y.encodeIdSet`) of content that was inserted and later deleted; it is garbage-collected
 * from the nongc doc and removed from the contentmap when documents are merged.
 */
export const $pruneMessage = s.$({
  type: s.$literal('prune:v1'),
  prune: s.$uint8Array
})

/**
 * Directive to re-check permissions of the websocket connections of a document (see
 * `YHub.recheckAuth`). `users` is an array of authInfo matchers — `null` matches every
 * connection. `forceDisconnect` disconnects matching connections without re-checking access.
 */
export const $authCheckMessage = s.$({
  type: s.$literal('auth:check:v1'),
  users: s.$array(s.$union(s.$string, s.$objectAny)).nullable,
  forceDisconnect: s.$boolean
})

/**
 * Directive that a document was deleted (see `YHub.deleteDoc`). Payload-free: connections are
 * kicked identically for hard and soft deletions, and anything that needs the distinction reads
 * the deletion record from postgres. That also makes it replay-idempotent, so - unlike
 * `auth:check:v1` - it survives `unquarantine` re-injection without a special case.
 */
export const $tombstoneMessage = s.$({
  type: s.$literal('ydoc:tombstone:v1')
})

/**
 * A message of a document stream. The stream carries what must be replayable: the content of the
 * document (see `isContentMessage`) and the auth checks. Awareness is not on it - redis holds its
 * current state instead (see `redis/awareness.js`).
 */
export const $message = s.$union($updateMessage, $pruneMessage, $authCheckMessage, $tombstoneMessage)

/**
 * @typedef {s.Unwrap<typeof $message>} Message
 */

/**
 * What a write publishes on the notify channel of its document: the clock it wrote. A stream
 * clock is the id of a stream entry, an awareness clock is a stamp (see `redis/awareness.js`).
 * Built in lua.
 */
export const $notification = s.$union(
  s.$object({ type: s.$literal('stream:v1'), clock: s.$string }),
  s.$object({ type: s.$literal('awareness:v1'), clock: s.$string })
)

/**
 * Whether a message of this type changes what a reader of the document gets: an update (content),
 * a prune (history) or the document's deletion. An auth check is transient: it matters while it
 * is live and leaves no trace in the document. The clock a document is persisted at and the
 * updated-documents index count exactly the content messages.
 *
 * @param {Message['type']} type
 */
export const isContentMessage = type => type === 'ydoc:update:v1' || type === 'prune:v1' || type === 'ydoc:tombstone:v1'

/**
 * Whether this release knows the message type `type`. A type it does not know is one that a
 * newer release wrote. A reader skips such a message. A worker must not trim what it cannot
 * merge: it leaves the stream to a worker that knows the type (`runTask`).
 *
 * @param {string} type
 */
export const isKnownMessage = type => type === 'auth:check:v1' || isContentMessage(/** @type {Message['type']} */ (type))

export const $docRef = s.$object({ org: $org, docid: s.$string, branch: s.$string })

/**
 * @typedef {s.Unwrap<typeof $docRef>} DocRef
 */

/**
 * The record of a deleted document (table `yhub_ydoc_tombstones_v1`), keyed by docRef. `deletedAt` and
 * `purgedAt` are unix milliseconds read from redis `TIME`, so they are free of server clock skew
 * and share the clock domain of `yhub_ydoc_v1.created`. `purgedAt` is null until the content has
 * actually been erased - immediately for a hard deletion, whenever the retention task runs for a
 * soft one.
 *
 * @typedef {{ org: string, docid: string, branch: string, deletedAt: number, hard: boolean, purgedAt: number|null, by: string|null }} Tombstone
 */

/**
 * `s.$object` accepts unknown keys - a strict object refuses them.
 *
 * @template {{ [key: string]: s.Schema<any> }} S
 * @param {S} shape
 */
const $strictObject = shape => s.$intersect(
  s.$object(shape),
  /** @type {s.Schema<{}>} */ (s.$custom(o => object.keys(o).every(k => object.hasProperty(shape, k))))
)

/**
 * A named version: the annotation of a point `t` in the history of a document (unix ms - an
 * `activity.to`), stored in `yhub_ydoc_versions_v1`. The client supplies `name` (`''` = unnamed)
 * and `custom`, any lib0-any value; the rest is the server's. Unknown keys are refused.
 * `updatedAt` strictly increases with every write - a write in the millisecond of the previous one
 * lands a millisecond later - so it identifies the state a client read (see `$versionPatch`).
 */
export const $version = $strictObject({
  type: s.$literal('version:v1'),
  t: s.$uint,
  name: s.$string,
  createdAt: s.$uint,
  updatedAt: s.$uint,
  createdBy: s.$string.nullable,
  updatedBy: s.$string.nullable,
  custom: s.$any,
  // reserved for future use - no effect yet beyond freezing the version (see `history.publish`)
  published: s.$boolean,
  // when and by whom the version was published - null while it isn't
  publishedAt: s.$uint.nullable,
  publishedBy: s.$string.nullable
})

/**
 * @typedef {s.Unwrap<typeof $version>} Version
 */

// `published` defaults to false - a write that omits it can only unpublish, never publish
const versionInputShape = { type: s.$literal('version:v1'), name: s.$string, custom: s.$any.optional, published: s.$boolean.optional }

/**
 * What a client writes to create a named version: the client's part of `$version`. Without `t`,
 * the version names the last update of the document.
 */
export const $versionCreate = $strictObject({ ...versionInputShape, t: s.$uint.optional })

/**
 * What a client writes to create or replace the named version at `t`.
 */
export const $versionPut = $strictObject({ ...versionInputShape, t: s.$uint })

/**
 * What a client writes to replace the named version at `t` - only while it is still the state
 * the client read, the one with this `updatedAt`.
 */
export const $versionPatch = $strictObject({ ...versionInputShape, t: s.$uint, updatedAt: s.$uint })

/**
 * Thrown at a callsite that read a deleted document (see `YHub.deleteDoc`). `getDoc` itself never
 * throws it - it reports the deletion as `tombstone` and each caller decides. Most refuse; the
 * compact worker is the one that carries on, because it still has to trim the stream.
 */
export class DocDeletedError extends Error {
  /**
   * @param {DocRef} docRef
   * @param {Tombstone} tombstone
   */
  constructor (docRef, tombstone) {
    super(`document was deleted: ${docRef.org}/${docRef.docid}/${docRef.branch}`)
    this.docRef = docRef
    this.tombstone = tombstone
  }
}

export const $compactTask = s.$({
  type: s.$literal('compact'),
  docRef: $docRef
})

/**
 * The task of an org with connections: check its presence (see `redis/presence.js`).
 */
export const $presenceTask = s.$({
  type: s.$literal('presence'),
  org: s.$string
})

export const $task = s.$union($compactTask, $presenceTask)

/**
 * @typedef {s.Unwrap<typeof $task>} Task
 */

/**
 * @template {{[K:string]:any}} Conf
 * @template {string} Key
 * @template Result
 * @typedef {(Conf[Key] extends true ? Result : (Conf[Key] extends boolean ? (Result|null) : null))} IfHasConf
 */

// @todo rename 'gc' and 'nongc' to 'gcDoc' and `nongcDoc`
/**
 * @template {{ gc?: boolean, nongc?: boolean, contentmap?: boolean, references?: boolean, contentids?: boolean, awareness?: boolean }} [Include=any]
 * @typedef {import('lib0/ts').Prettify<{
 *   lastClock: string,
 *   streamClock: string,
 *   lastPersistedClock: string,
 *   tombstone: Tombstone|null,
 *   gcDoc: IfHasConf<Include, 'gc', Uint8Array<ArrayBuffer>>,
 *   nongcDoc: IfHasConf<Include, 'nongc', Uint8Array<ArrayBuffer>>,
 *   contentmap: IfHasConf<Include, 'contentmap', Uint8Array<ArrayBuffer>>,
 *   references: IfHasConf<Include, 'references', Array<{ assetId: AssetId, asset: Asset|null }>>,
 *   contentids: IfHasConf<Include, 'contentids', Uint8Array<ArrayBuffer>>,
 *   awareness: IfHasConf<Include, 'awareness', Uint8Array<ArrayBuffer>>,
 *   awarenessClock: IfHasConf<Include, 'awareness', number>,
 *   authChecks: Array<s.Unwrap<typeof $authCheckMessage>>
 * }, 1>} DocTable
 */

/**
 * `delete` removes a single asset that is no longer referenced - a superseded version during
 * compaction, or every version of a document during `YHub.purgeDoc`. Both reach it through
 * `Persistence.deleteReferences`, which drops the referencing row first, so an asset deletion
 * that is delayed or lost leaks an orphaned object rather than leaving a row pointing at
 * nothing.
 *
 * @typedef {object} PersistencePlugin
 * @property {null|((api: import('./index.js').YHub)=>Promise<any>?)} [PersistPlugin.init]
 * @property {null|((assetId: AssetId, asset: Asset)=>Promise<RetrievableAsset?>)} [PersistPlugin.store]
 * @property {null|((assetId: AssetId, assetInfo: Asset)=>Promise<Asset?>)} [PersistPlugin.retrieve]
 * @property {null|((assetId: AssetId, assetInfo: Asset)=>Promise<boolean>)} [PersistPlugin.delete]
 */

/**
 * @type {s.Schema<PersistencePlugin>}
 */
export const $persistencePlugin = s.$object({
  init: /** @type {s.Schema<()=>any>} */ (s.$function).nullable.optional,
  store: /** @type {s.Schema<()=>any>} */ (s.$function).nullable.optional,
  retrieve: /** @type {s.Schema<()=>any>} */ (s.$function).nullable.optional,
  delete: /** @type {s.Schema<()=>any>} */ (s.$function).nullable.optional
})

/**
 * @typedef {{ userid: string }} UserAuthInfo
 */

/**
 * One entry of a permissions answer of the auth plugin definition: a resource it was asked about
 * and the input-form permissions on it (null: none).
 *
 * @template {import('./permissions.js').PermissionScope} S
 * @typedef {{ resource: import('./permissions.js').PermissionResourceId<S>, permissions: import('./permissions.js').ToPermissionType<S> | null }} PermissionsAnswer
 */

/**
 * One entry of a permissions answer of `yhub.auth`: a resource it was asked about and the
 * normalized permissions on it (null: none).
 *
 * @template {import('./permissions.js').PermissionScope} S
 * @typedef {{ resource: import('./permissions.js').PermissionResourceId<S>, permissions: import('./permissions.js').ToNormalizedPermissionType<S> | null }} NormalizedPermissionsAnswer
 */

/**
 * The definition of an auth plugin - what `createAuthPlugin` takes. `authenticate` establishes
 * who is asking, the `get[Scope]Permissions` functions answer what they may do with resources of
 * one scope - a typed permission object (see `@y/hub/permissions` and proposals/permissions.md) -
 * and the `filterAuthorized[Scope]` functions which of many resources hold one requirement.
 *
 * Every member is optional, async, and receives the yhub instance first. A missing member falls
 * through to the `AuthPlugin` default: `authenticate` answers an anonymous caller (null), a
 * permissions getter throws `Method unimplemented` (a logged 500), a filter asks its scope's
 * permissions getter. We believe a concrete function per scope avoids mistakes: each is typed for
 * exactly one scope - its resource shape and its permission type - so a document grant can't
 * answer an org question, and a scope is answered only where it is defined. A member yhub doesn't
 * know (a typo) throws in `createAuthPlugin`.
 *
 * The list-taking functions answer for every resource they are given, in order: entry `i` of a
 * permissions answer is `{ resource: resourceIds[i], permissions }` (pass the given object back) -
 * yhub checks the length and every resource, and validates every permission object against its
 * scope's schema; a violation is a plugin bug (rest 500). yhub asks for one resource per rest
 * request, ws upgrade and recheck today, and never calls a function with an empty list.
 *
 * Denial is a value: null permissions (or an object granting nothing) for a resource, null for the
 * whole list, a resource left out of a filter answer - never throw to deny. A throw is an
 * infrastructure failure: rest requests and the websocket upgrade answer 503 (a branded apiError
 * passes its status through), a websocket recheck disconnects 1013 (transient), never 4401. The
 * permissions must be deterministic per (scope, resource, authInfo) between upgrade and recheck -
 * wall-clock-relative grants (`from: now - 30d`) flap connections; compute such bounds when the
 * grant is stored, not when it is read.
 *
 * @template {UserAuthInfo} AuthInfo
 * @typedef {object} AuthPluginDef
 * @property {(yhub: import('./index.js').YHub, req: import('uws').HttpRequest) => Promise<AuthInfo|null>} [AuthPluginDef.authenticate] - establish who is asking: return the caller's identity (`{ userid, ... }`) or null for an anonymous caller - the permissions are then asked with `authInfo: null` and may still grant (public documents). Throw a branded `apiError(401, ...)` (from `@y/hub`) to reject a presented credential, `apiError(503, ...)` to signal a temporary auth-backend outage - rest requests and the websocket upgrade respond with that status. Any other throw is an infrastructure failure and answers 503. Called synchronously with the live uws request: read it before the first `await`.
 * @property {(yhub: import('./index.js').YHub, authInfo: AuthInfo|null) => Promise<import('./permissions.js').GlobalPermissionsV1|null>} [AuthPluginDef.getGlobalPermissions] - the global permissions of `authInfo` - there is one global resource, so no list
 * @property {(yhub: import('./index.js').YHub, orgs: Array<import('./permissions.js').PermissionResourceId<'org'>>, authInfo: AuthInfo|null) => Promise<Array<PermissionsAnswer<'org'>>|null>} [AuthPluginDef.getOrgPermissions] - the permissions of `authInfo` on each of `orgs` ({ org })
 * @property {(yhub: import('./index.js').YHub, branches: Array<import('./permissions.js').PermissionResourceId<'branch'>>, authInfo: AuthInfo|null) => Promise<Array<PermissionsAnswer<'branch'>>|null>} [AuthPluginDef.getBranchPermissions] - the permissions of `authInfo` on each of `branches` ({ org, branch })
 * @property {(yhub: import('./index.js').YHub, docRefs: Array<DocRef>, authInfo: AuthInfo|null) => Promise<Array<PermissionsAnswer<'document'>>|null>} [AuthPluginDef.getDocumentPermissions] - the permissions of `authInfo` on each of `docRefs` ({ org, docid, branch })
 * @property {(yhub: import('./index.js').YHub, orgs: Array<import('./permissions.js').PermissionResourceId<'org'>>, required: import('./permissions.js').OrgPermissionsV1, authInfo: AuthInfo|null) => Promise<Array<import('./permissions.js').PermissionResourceId<'org'>>|null>} [AuthPluginDef.filterAuthorizedOrgs] - which of `orgs` hold `required`, see `filterAuthorizedDocuments`
 * @property {(yhub: import('./index.js').YHub, branches: Array<import('./permissions.js').PermissionResourceId<'branch'>>, required: import('./permissions.js').BranchPermissionsV1, authInfo: AuthInfo|null) => Promise<Array<import('./permissions.js').PermissionResourceId<'branch'>>|null>} [AuthPluginDef.filterAuthorizedBranches] - which of `branches` hold `required`, see `filterAuthorizedDocuments`
 * @property {(yhub: import('./index.js').YHub, docRefs: Array<DocRef>, required: import('./permissions.js').DocumentPermissionsV1, authInfo: AuthInfo|null) => Promise<Array<DocRef>|null>} [AuthPluginDef.filterAuthorizedDocuments] - the batch check: which of `docRefs` `authInfo` holds `required` on (an input-form requirement, `{ type: 'permissions:document:v1', ydoc: '-r--' }`), in any order and compared by value, so they may be fresh objects built from database rows (an entry yhub did not ask about is ignored). It must agree with `getDocumentPermissions`: a document is listed iff `hasPermissions` of its normalized permissions and `required` holds - that is the default, which asks `getDocumentPermissions` about all of them at once; define it only for a cheaper check. yhub asks it from `GET /updated/v1/{org}`, once per page.
 */

/**
 * The type of `req.query` when the endpoint method declares no `$query` spec.
 *
 * @typedef {{ [key: string]: any }} ApiQueryAny
 */

/**
 * The request object passed to custom api endpoint handlers (`server.api`). All properties are
 * plain snapshots taken before the handler runs - safe to access at any time. The only exception
 * is `aborted`, which flips to true once the client disconnects.
 *
 * @template [Query=ApiQueryAny]
 * @template [Body=undefined]
 * @typedef {object} ApiRequestBase
 * @property {import('./index.js').YHub} ApiRequestBase.yhub
 * @property {'get'|'post'|'put'|'patch'|'delete'} ApiRequestBase.method
 * @property {string} ApiRequestBase.path - the request path, e.g. '/api/comments/v1/acme/readme'
 * @property {{ [name: string]: string }} ApiRequestBase.params - the named path segments declared via `path`
 * @property {{ [name: string]: string }} ApiRequestBase.headers - lowercased request headers
 * @property {UserAuthInfo|null} ApiRequestBase.authInfo - what `authenticate` returned; null for an anonymous caller
 * @property {boolean} ApiRequestBase.aborted - true once the client disconnected. Check between expensive steps and return early.
 * @property {Query} ApiRequestBase.query - the url query attributes as a plain object. Coerced & validated by the method's `$query` spec when declared; raw strings otherwise. Attributes not declared in the spec pass through as raw strings.
 * @property {Body} ApiRequestBase.body - the request body, decoded by its content type and validated (json: coerced) against the method's `$body` spec when declared; `undefined` otherwise (use `bytes()`/`any()`)
 * @property {() => Promise<Uint8Array<ArrayBuffer>>} ApiRequestBase.bytes - the raw request body
 * @property {() => Promise<any>} ApiRequestBase.any - the request body, lib0-any-decoded
 */

/**
 * @template [Query=ApiQueryAny]
 * @template [Body=undefined]
 * @typedef {ApiRequestBase<Query, Body> & { org: string, docid: string, branch: string, docRef: DocRef, permissions: import('./permissions.js').DocumentPermissionsV1Normalized | null }} ApiDocumentRequest
 */
/**
 * @template [Query=ApiQueryAny]
 * @template [Body=undefined]
 * @typedef {ApiRequestBase<Query, Body> & { org: string, docid: null, branch: null, docRef: null, permissions: import('./permissions.js').OrgPermissionsV1Normalized | null }} ApiOrgRequest
 */
/**
 * @template [Query=ApiQueryAny]
 * @template [Body=undefined]
 * @typedef {ApiRequestBase<Query, Body> & { org: null, docid: null, branch: null, docRef: null, permissions: import('./permissions.js').GlobalPermissionsV1Normalized | null }} ApiGlobalRequest
 */
/**
 * @typedef {ApiDocumentRequest | ApiOrgRequest | ApiGlobalRequest} ApiRequest
 */

/**
 * A method definition of a custom api endpoint: the `handler` plus per-method options. `$query`
 * declares the supported query attributes as a shape object - values are schemas (`s.$number`),
 * literals (`'a'`), or arrays of those (= unions) - or a prebuilt `s.$object(..)` schema. Query
 * values arrive as strings and are coerced to number/boolean where the schema asks for it, then
 * validated before the handler runs - failing requests are answered 400.
 *
 * `$body` (not on `get`) declares the request body the same way. The body is decoded by its
 * content type and passed as `req.body`: `application/json` bodies are coerced against the schema
 * (binary fields arrive as base64 strings), lib0-any bodies express exact types and are validated
 * as-is - failing requests are answered 400 with `code: 'invalid-body'`.
 *
 * @template Req
 * @typedef {{ $query?: { [key: string]: any }, $body?: { [key: string]: any }, handler: (req: Req) => any }} ApiMethodDef
 */

/**
 * The method definitions of a custom api endpoint. Every method - builtin and custom alike - is
 * gated by the `endpoint` facet of the request's permissions before the handler runs: the mask
 * position follows the HTTP verb (`get`→`r`, `post`→`c`, `put`/`patch`→`u`, `delete`→`d`). The
 * semantic facets are the handler's business: a handler that reads or writes the document states
 * the facets it needs on `req.permissions` itself (`checkPermissions(req.permissions, createDocumentPermissions({ ydoc: '-r--' }))`
 * before calling `yhub.getDoc`; `req.permissions` is null when the auth plugin answered null).
 * Likewise identity: `req.authInfo` is null for an anonymous caller - a handler that needs one
 * answers its own 401.
 * Handler return values: a `Response` is written as-is, `null`/`undefined`
 * responds "204 No Content", a string responds as text/plain, a Uint8Array is sent raw
 * (application/octet-stream), `encodedAny(bytes)` sends pre-encoded lib0-any bytes
 * (application/x-lib0any), and anything else is lib0-any-encoded (application/x-lib0any). Object
 * and `encodedAny` results are served as json instead when the request sends
 * `Accept: application/json` - see API.md.
 *
 * @template Req
 * @typedef {object} ApiEndpointMethods
 * @property {ApiMethodDef<Req>} [ApiEndpointMethods.get]
 * @property {ApiMethodDef<Req>} [ApiEndpointMethods.post]
 * @property {ApiMethodDef<Req>} [ApiEndpointMethods.put]
 * @property {ApiMethodDef<Req>} [ApiEndpointMethods.patch]
 * @property {ApiMethodDef<Req>} [ApiEndpointMethods.delete]
 */

/**
 * A custom rest endpoint served at `/{apiPrefix}/{name}/{version}/...` (default prefix: `api`,
 * see `server.apiPrefix`) - see API.md. One name may serve
 * several routes with distinct url depths (e.g. a collection plus an item route via
 * `path: '/:commentId'`). Handlers are typed by `scope`: doc-scoped handlers receive a non-null
 * `docRef`, org-scoped handlers receive `org` only, global handlers neither.
 *
 * Fields: `version` (default: 'v1'), `scope` (default: 'document'), `path` (additional named path
 * segments, e.g. '/:commentId'), `cors` (overrides `server.cors` for this endpoint - `null`
 * disables cors on it). Each method is defined as a `{ $query?, handler }` object - see
 * `ApiMethodDef`. Names of built-in endpoints (`ydoc`, `rollback`, `prune`, `changeset`,
 * `activity`, `version`, `updated`, `ws`) are reserved and refused in any version - one name in the `endpoint`
 * permission facet must mean one route family (`ws` is the websocket route's entry: `r` opens
 * the socket, `u` admits doc updates over it).
 *
 * @typedef {{ name: string, version?: string, scope?: 'document', path?: string, cors?: Partial<CorsConfig>|null } & ApiEndpointMethods<ApiDocumentRequest>} ApiDocumentEndpoint
 */
/**
 * @typedef {{ name: string, version?: string, scope: 'org', path?: string, cors?: Partial<CorsConfig>|null } & ApiEndpointMethods<ApiOrgRequest>} ApiOrgEndpoint
 */
/**
 * @typedef {{ name: string, version?: string, scope: 'global', path?: string, cors?: Partial<CorsConfig>|null } & ApiEndpointMethods<ApiGlobalRequest>} ApiGlobalEndpoint
 */
/**
 * @typedef {ApiDocumentEndpoint | ApiOrgEndpoint | ApiGlobalEndpoint} ApiEndpoint
 */

/**
 * The type of `req.query` for a `$query` spec `Q` - `ApiQueryAny` when no spec is declared.
 *
 * @template Q
 * @typedef {[Q] extends [undefined] ? ApiQueryAny : s.ReadSchemaUnwrapped<Q>} ApiQueryType
 */
/**
 * The type of `req.body` for a `$body` spec `B` - `undefined` when no spec is declared.
 *
 * @template B
 * @typedef {[B] extends [undefined] ? undefined : s.ReadSchemaUnwrapped<B>} ApiBodyType
 */
/**
 * @template {'document'|'org'|'global'} Scope
 * @template Query
 * @template [Body=undefined]
 * @typedef {Scope extends 'document' ? ApiDocumentRequest<Query, Body> : Scope extends 'org' ? ApiOrgRequest<Query, Body> : ApiGlobalRequest<Query, Body>} ApiScopedRequest
 */

/**
 * Define a custom api endpoint (`server.api`) with scope-aware handler typings and a preserved
 * literal name. Purely a typing helper - plain object literals work identically inside the
 * config; use this for endpoints defined in separate modules. When a method declares a `$query`
 * spec (e.g. `get: { $query: { limit: s.$number }, handler }`), that method's `req.query` is
 * typed by the spec; without one it is `{ [key: string]: any }`. Likewise `$body` (not on `get`)
 * types that method's `req.body`.
 *
 * @template {string} Name
 * @template {'document'|'org'|'global'} [Scope='document']
 * @template [QGet=undefined]
 * @template [QPost=undefined]
 * @template [QPut=undefined]
 * @template [QPatch=undefined]
 * @template [QDelete=undefined]
 * @template [BPost=undefined]
 * @template [BPut=undefined]
 * @template [BPatch=undefined]
 * @template [BDelete=undefined]
 * @param {Name} name
 * @param {{ version?: string, scope?: Scope, path?: string, cors?: Partial<CorsConfig>|null, get?: { $query?: QGet, handler: (req: ApiScopedRequest<Scope, ApiQueryType<QGet>>) => any }, post?: { $query?: QPost, $body?: BPost, handler: (req: ApiScopedRequest<Scope, ApiQueryType<QPost>, ApiBodyType<BPost>>) => any }, put?: { $query?: QPut, $body?: BPut, handler: (req: ApiScopedRequest<Scope, ApiQueryType<QPut>, ApiBodyType<BPut>>) => any }, patch?: { $query?: QPatch, $body?: BPatch, handler: (req: ApiScopedRequest<Scope, ApiQueryType<QPatch>, ApiBodyType<BPatch>>) => any }, delete?: { $query?: QDelete, $body?: BDelete, handler: (req: ApiScopedRequest<Scope, ApiQueryType<QDelete>, ApiBodyType<BDelete>>) => any } }} opts
 * @return {ApiEndpoint & { name: Name }}
 */
export const createApiEndpoint = (name, opts) => /** @type {any} */ ({ name, ...opts })

export const $cors = s.$object({
  /**
   * Allowed origin(s). `'*'` allows every origin - it cannot be combined with `credentials`,
   * which browsers reject. An array is an allowlist: the request's `Origin` is echoed back when
   * it matches (the header holds a single value), and `Vary: Origin` is sent so caches don't
   * mix origins up; a single origin behaves as a one-entry allowlist. A request from an origin that doesn't match is denied. An entry may start
   * its host with `*.` - `https://*.example.com` matches every host under `example.com`
   * (subdomains of subdomains included) but never the apex, and ports must be spelled out.
   * Mind that a wildcard on a shared or public suffix (`https://*.co.uk`,
   * `https://*.github.io`) allowlists every site anyone can host under it - see API.md.
   * Websocket upgrades and api requests are origin-gated beyond cors itself: cross-origin is
   * denied unless allowed here or same-origin (see `trustSameOrigin`).
   */
  origin: s.$union(s.$string, s.$array(s.$string)),
  /**
   * Send `Access-Control-Allow-Credentials: true`, letting browsers send cookies and http auth.
   * Requires a concrete `origin`. (default: false)
   */
  credentials: s.$boolean.optional,
  /**
   * Trust browser requests whose `Origin` names the request's own `Host`: they pass the origin
   * gate without being listed in the allowlist. The scheme is not compared - behind a
   * tls-terminating proxy the server sees http while the browser says https (see API.md) - but
   * a browser that sends `Sec-Fetch-Site` (all since 2023) must also report `same-origin` (or
   * `none`), which closes the scheme gap the comparison cannot see. Set
   * to false to enforce the allowlist for every browser origin, same-origin included. Affects
   * only the origin gate on websocket upgrades and api requests - a same-origin response needs
   * no Access-Control header. (default: true)
   */
  trustSameOrigin: s.$boolean.optional,
  /**
   * Request headers browsers may send, as `Access-Control-Allow-Headers` on the preflight.
   * (default: `['Content-Type', 'Authorization']` - `Authorization` is never a "simple" header,
   * and omitting it would fail every authorized browser request at the preflight). A `'*'`
   * entry is accepted without `credentials`, but the Fetch wildcard never covers
   * `Authorization` - list it alongside: `['*', 'Authorization']`.
   */
  allowHeaders: s.$array(s.$string).optional,
  /**
   * Response headers browsers may read, as `Access-Control-Expose-Headers`.
   */
  exposeHeaders: s.$array(s.$string).optional,
  /**
   * Seconds a browser may cache the preflight, as `Access-Control-Max-Age`. A non-negative
   * integer. (default: 3600)
   */
  maxAge: s.$number.optional
})

/**
 * @typedef {s.Unwrap<typeof $cors>} CorsConfig
 */

/**
 * The urls of a cluster's nodes or of sentinels: one, or a list. yhub asks them one after the
 * other until one answers, and learns the other nodes or sentinels from it. The user, the
 * password, the database and `rediss:` are those of the first url.
 */
const $seedUrls = /** @type {s.Schema<string|Array<string>>} */ (s.$union(s.$string, s.$custom(o => s.$array(s.$string).check(o) && o.length > 0)))

/**
 * What the redis config of every mode holds.
 */
const redisShared = {
  /**
   * Where yhub connects first. What it names depends on `mode`: the node, nodes of the cluster,
   * or sentinels. Its user, password and database are those of the redis nodes in every mode,
   * and `rediss:` turns on TLS for every connection. The credentials may also come from
   * `clientOptions` - as a `credentialsProvider`, they stay out of the url and out of the config.
   */
  url: s.$string,
  /**
   * Prepended to every redis key. Must not contain `{`: the keys carry a redis cluster hash tag.
   */
  prefix: s.$string,
  /**
   * Minimum lifetime of y* update messages in redis streams. A server needs at least 20
   * seconds: it holds every gap of its pub/sub connection against this lifetime, and a
   * reconnect alone can take 10 seconds to be confirmed. (default: 60 seconds)
   */
  minMessageLifetime: s.$number.optional,
  /**
   * TTL for cached API responses in seconds. (default: 5 seconds)
   */
  cacheTtl: s.$number.optional,
  /**
   * Ms between flushes of the orgs this process changed to the global `{prefix}:org_updated:{orgs}`
   * index (`GET /api/updated/v1`). An org moves at most once per interval and process, so a
   * longer one gives a lagging consumer more time to reach it. (default: 1000)
   */
  orgUpdatedFlushInterval: s.$number.optional,
  /**
   * Additional options passed to the Redis client - on a cluster and with sentinels, to the
   * client of every redis node. Merged before YHub's required url, RESP3 and socket defaults.
   * Custom scripts are merged with YHub scripts.
   * @type {s.$Optional<s.Schema<Omit<import('@redis/client').RedisClientOptions, 'url' | 'RESP'>>>}
   */
  clientOptions: /** @type {s.$Optional<s.Schema<Omit<import('@redis/client').RedisClientOptions, 'url' | 'RESP'>>>} */ (s.$any.optional),
  /**
   * Custom socket options passed to the Redis client (e.g. `{ tls: true, rejectUnauthorized: false, ca: '...' }`).
   * Merged into the default socket config (which sets connectTimeout and reconnectStrategy).
   * @type {s.$Optional<s.Schema<import('@redis/client').RedisClientOptions['socket']>>}
   */
  socket: /** @type {s.$Optional<s.Schema<import('@redis/client').RedisClientOptions['socket']>>} */ (s.$any.optional)
}

/**
 * The redis config, one shape per `mode`. See DEPLOYMENT.md.
 */
export const $redisConfig = s.$union(
  s.$object({
    ...redisShared,
    /**
     * A single node, which `url` names. (the default)
     */
    mode: s.$literal('standalone').optional
  }),
  s.$object({
    ...redisShared,
    /**
     * A redis cluster. `url` names one of its nodes, or several, from which the client discovers
     * the others.
     */
    mode: s.$literal('cluster'),
    url: $seedUrls
  }),
  s.$object({
    ...redisShared,
    /**
     * A master that sentinels watch. `url` names one sentinel, or several, from which the client
     * learns the master and the other sentinels.
     */
    mode: s.$literal('sentinel'),
    url: $seedUrls,
    /**
     * The name of the master in the sentinels' configuration (`sentinel monitor <name> ...`).
     */
    sentinelName: s.$string,
    /**
     * Additional options passed to node-redis's `createSentinel`: further sentinels to ask first
     * (`sentinelRootNodes`), the sentinels' own credentials (`sentinelClientOptions`),
     * `nodeAddressMap`, `scanInterval`.
     *
     * yhub pings every sentinel connection once a second and drops one that was silent for 3
     * seconds, so that the client asks another sentinel. `sentinelClientOptions.pingInterval`
     * and `sentinelClientOptions.socket.socketTimeout` change the two. Change them together:
     * without the ping, the timeout closes a connection that is only idle.
     *
     * `replicaPoolSize` is not fully supported, and yhub logs a warning when it is set:
     * node-redis then sends plain reads to the replicas, which can be behind what the master
     * just announced (DEPLOYMENT.md, "Redis Sentinel").
     * @type {s.$Optional<s.Schema<Partial<Omit<import('@redis/client').RedisSentinelOptions, 'name' | 'nodeClientOptions' | 'scripts' | 'RESP'>>>>}
     */
    sentinelOptions: /** @type {s.$Optional<s.Schema<Partial<Omit<import('@redis/client').RedisSentinelOptions, 'name' | 'nodeClientOptions' | 'scripts' | 'RESP'>>>>} */ (s.$any.optional)
  })
)

export const $config = s.$object({
  redis: $redisConfig,
  /**
   * postgres://username:password@host:port/database. The credentials may also come from
   * `postgresOptions` - as a `password` function, they stay out of the url and out of the config.
   */
  postgres: s.$string,
  /**
   * Options passed to the postgres.js client, spread over yhub's `{ connect_timeout: 60 }` - e.g.
   * `{ max: 20, idle_timeout: 60, connection: { statement_timeout: 30000 } }`, or the credentials
   * `{ username, password: () => password }`. See API.md.
   * @type {s.$Optional<s.Schema<import('postgres').Options<{}>>>}
   */
  postgresOptions: /** @type {s.$Optional<s.Schema<import('postgres').Options<{}>>>} */ (s.$any.optional),
  persistence: s.$array($persistencePlugin),
  /**
   * Experimental: merge updates with the native yrs binding (`@y-crdt/yn`) instead of `@y/y`.
   * Prunes always run on `@y/y`. See README.md. (default: false)
   */
  useYNative: s.$boolean.optional,
  /**
   * The auth plugin: a subclass of `AuthPlugin`, built by `createAuthPlugin` (or written by hand,
   * without its guards - see `AuthPlugin`). yhub instantiates it with itself at startup
   * (`yhub.auth`). Required with `server` - `createYHub` throws without it. A hub without a server
   * may omit it (default: `AuthPlugin` - anonymous callers, no permissions getters).
   * @type {s.$Optional<s.Schema<new (yhub: any) => import('./auth.js').AuthPlugin<any>>>}
   */
  auth: /** @type {s.$Optional<s.Schema<new (yhub: any) => import('./auth.js').AuthPlugin<any>>>} */ (s.$function.optional),
  /**
   * The pool of worker threads that runs CPU-intensive Yjs work (merging, pruning, state vectors,
   * changesets, activity, rollback). See API.md.
   */
  computePool: s.$object({
    /**
     * Number of worker threads. (default: number of cpus - 1)
     */
    maxThreads: s.$number.optional,
    /**
     * Maximum number of tasks waiting for a free thread. Each one holds its documents in memory
     * until a thread takes it. A task beyond the limit is rejected with an error whose `code` is
     * `'COMPUTE_QUEUE_FULL'`: rest requests answer 503, a websocket's initial sync closes with
     * 1013. (default: unlimited)
     */
    maxQueue: s.$number.optional,
    /**
     * Maximum time in ms a task may run, and may wait for a thread. A running task that exceeds
     * it has its thread killed - it can't be cancelled cooperatively - which rejects the task so
     * its caller can retry; a queued task is rejected. (default: 30 minutes)
     */
    taskTimeout: s.$number.optional,
    /**
     * node's `resourceLimits` of each thread (see `Worker`). A thread that exceeds them dies,
     * which rejects its task, and is replaced - the process survives. V8 applies
     * `--max-old-space-size` and `--max-heap-size` to every thread, so with either flag
     * `maxOldGenerationSizeMb` has no effect - the pool warns at startup. (default: none)
     */
    resourceLimits: s.$object({
      maxYoungGenerationSizeMb: s.$number.optional,
      maxOldGenerationSizeMb: s.$number.optional,
      codeRangeSizeMb: s.$number.optional,
      stackSizeMb: s.$number.optional
    }).optional
  }).optional,
  worker: s.$object({
    taskConcurrency: s.$number,
    /**
     * After this timeout, a worker will pick up a task and clean up a stream. Every worker should
     * use the same value. (default: 120 seconds)
     */
    taskDebounce: s.$number.optional,
    /**
     * Maximum time in ms a compaction task may run. A task that exceeds it - stuck where it can't
     * be killed, e.g. on a wedged s3 or postgres socket - is abandoned: its lease is no longer
     * renewed, so another worker reclaims the document instead of it staying leased forever.
     * (default: 30 minutes)
     */
    taskTimeout: s.$number.optional,
    /**
     * Observability callbacks invoked by the compaction worker. Every payload identifies its
     * document with `docRef`. Called synchronously and never awaited; a synchronous throw
     * propagates into the task. See API.md.
     */
    events: s.$object({
      docUpdate: /** @type {s.$Optional<s.Schema<(event:DocTable<{ gc: true, nongc: true, contentmap: true, contentids: true }> & { docRef: DocRef }) => void>>} */ (s.$function.optional),
      taskStart: /** @type {s.$Optional<s.Schema<(event: { docRef: DocRef, timestamp: number }) => void>>} */ (s.$function.optional),
      taskComplete: /** @type {s.$Optional<s.Schema<(event: { docRef: DocRef, duration: number, error: Error|null }) => void>>} */ (s.$function.optional)
    }).optional
  }).nullable.optional,
  server: s.$object({
    port: s.$number,
    /**
     * Custom rest endpoints served under `/{apiPrefix}/{name}/{version}/...`. See API.md.
     * @type {s.$Optional<s.Schema<Array<ApiEndpoint>>>}
     */
    api: /** @type {s.$Optional<s.Schema<Array<ApiEndpoint>>>} */ (s.$array(s.$objectAny).optional),
    /**
     * First path segment under which all endpoints are served - built-in and custom rest
     * endpoints plus the websocket route `/{apiPrefix}/ws/v1/...` - e.g. 'collaboration' serves
     * everything at `/collaboration/{name}/{version}/...` (default: 'api'). A single path segment.
     */
    apiPrefix: s.$string.optional,
    /**
     * Maximum expected Ydoc size in bytes. Used as baseline to calculate WebSocket
     * maxPayloadLength and maxBackpressure. Updates are never split across frames, so this
     * must exceed the largest document. (default: 500MB)
     */
    maxDocSize: s.$number.optional,
    /**
     * Milliseconds without a message to a client after which the server sends it an empty
     * awareness message. Clients reconnect when they receive nothing for a while (y-websocket:
     * `socketTimeout`, 45s) - websocket pings don't reach client code, so an idle document would
     * otherwise reconnect-loop. `null` disables. (default: 20000)
     */
    wsKeepAliveInterval: s.$number.nullable.optional,
    /**
     * Maximum size of the client's part of a named version: the characters of its `name` plus the
     * bytes of its lib0-any encoded `custom` data. Versions ride along in activity responses, so
     * keep it small. (default: 64K)
     */
    maxVersionSize: s.$number.optional,
    /**
     * Cross-origin resource sharing. While this is unset, no `Access-Control-*` header is sent
     * and cross-origin websocket upgrades and api requests are denied - only same-origin pages
     * and non-browser clients can use the api. Individual endpoints may override it via their
     * `cors` field. See API.md.
     */
    cors: $cors.nullable.optional
  }).nullable.optional
})

/**
 * @typedef {s.Unwrap<typeof $config>} YHubConfig
 */
