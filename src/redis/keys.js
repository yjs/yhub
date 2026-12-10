/**
 * The redis key layout (proposals/document-stream.md §2). Every key and channel name is built
 * and taken apart here, and nowhere else.
 *
 * `<p>` is the prefix. `<org>`, `<docid>` and `<branch>` are `uriEncode`d, so they contain
 * neither `:` nor braces. Every key that belongs to an org carries the hash tag `{<org>}`: on a
 * redis cluster all of them live in one slot, and a script that touches a document runs on it.
 * Only the org indexes, tagged `{orgs}`, live outside an org's slot.
 *
 * Per org:
 *
 *   <p>:doc:{<org>}:<docid>:<branch>               stream   the document stream
 *   <p>:aw:{<org>}:<docid>:<branch>                hash     awareness: clientid → `<clock>:<state json>`
 *   <p>:aw_updated:{<org>}:<docid>:<branch>        zset     awareness: clientid → stamp of its last change
 *   <p>:presence:{<org>}:<docid>:<branch>          zset     presence: connection → ms of its last heartbeat
 *   <p>:presence_docs:{<org>}                      zset     presence: doc member → stamp of its last change
 *   <p>:notify:{<org>}:<docid>:<branch>            channel  notifications (sharded pub/sub)
 *   <p>:doc_updated:{<org>}                        zset     doc member → ms of its last change
 *   <p>:task:{<org>}                               stream   the org's tasks: compact, presence
 *   <p>:compaction_disabled:{<org>}                set      doc members with compaction off
 *   <p>:quarantine:{<org>}:<docid>:<branch>:<qid>  stream   a quarantined document stream
 *   <p>:cache:{<org>}:<docid>:<branch>:…           string   a cached api response
 *
 * Global:
 *
 *   <p>:org_updated:{orgs}                         zset     `<org>:<t>` → learn stamp (ms × 1000 + seq)
 *   <p>:org_last_change:{orgs}                     hash     org → ms of its last change
 *   <p>:next_task_id:{orgs}                        zset     org → when its oldest waiting task began to wait
 *   <p>:cleanup:{orgs}                             hash     primary → the cleanup's scan cursor
 *   <p>:layout:{orgs}                              string   the version of this layout
 */

/**
 * @typedef {import('../types.js').DocRef} DocRef
 */

/**
 * Percent-encode a docRef component for use inside a redis key.
 *
 * `encodeURIComponent` leaves `!'()*` unescaped, and `*` is a redis glob metacharacter - a docid
 * like `draft*` would otherwise widen any `SCAN` pattern built from it to match foreign
 * documents. The rest of redis' glob syntax (`?`, `[`, `]`, `\`, `^`) is already escaped; `-` is
 * only special inside `[..]`, which cannot occur once `[` is escaped. `:`, `{` and `}` are
 * escaped too, so the key's separator and its hash tag stay unambiguous.
 *
 * @param {string} str
 */
export const uriEncode = str => encodeURIComponent(str).replace(
  /[!'()*]/g,
  c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')
)

/**
 * Inverse of `uriEncode`. It is exactly `decodeURIComponent`: the extra characters `uriEncode`
 * escapes are ordinary `%XX` sequences. Named for symmetry, so call sites pair visibly.
 *
 * @param {string} str
 */
export const uriDecode = str => decodeURIComponent(str)

/**
 * @param {string} org
 */
const orgTag = org => `{${uriEncode(org)}}`

/**
 * @param {DocRef} docRef
 */
const docPath = docRef => `${orgTag(docRef.org)}:${uriEncode(docRef.docid)}:${uriEncode(docRef.branch)}`

/**
 * Take a key of the form `<prefix>:<kind>:<rest>` apart with `pattern`, which matches `<rest>`.
 *
 * @param {string} key
 * @param {string} prefix
 * @param {string} kind
 * @param {RegExp} pattern
 * @return {RegExpMatchArray}
 */
const match = (key, prefix, kind, pattern) => {
  const head = `${prefix}:${kind}:`
  const m = key.startsWith(head) ? key.slice(head.length).match(pattern) : null
  if (m == null) throw new Error(`Malformed ${kind} key "${key}" (prefix "${prefix}")`)
  return m
}

/**
 * The document stream of `docRef`.
 *
 * @param {DocRef} docRef
 * @param {string} prefix
 */
export const encodeDocKey = (docRef, prefix) => `${prefix}:doc:${docPath(docRef)}`

/**
 * @param {string} key
 * @param {string} prefix
 * @return {DocRef}
 */
export const decodeDocKey = (key, prefix) => {
  const m = match(key, prefix, 'doc', /^\{([^{}]+)\}:([^:]*):([^:]*)$/)
  return { org: uriDecode(m[1]), docid: uriDecode(m[2]), branch: uriDecode(m[3]) }
}

/**
 * Matches the document stream of every org.
 *
 * @param {string} prefix
 */
export const docKeyPattern = prefix => `${prefix}:doc:{*`

/**
 * The awareness states of `docRef`: clientid → `<clock>:<state json>`.
 *
 * @param {DocRef} docRef
 * @param {string} prefix
 */
export const encodeAwarenessKey = (docRef, prefix) => `${prefix}:aw:${docPath(docRef)}`

/**
 * When each awareness state of `docRef` last changed: clientid → stamp.
 *
 * @param {DocRef} docRef
 * @param {string} prefix
 */
export const encodeAwarenessUpdatedKey = (docRef, prefix) => `${prefix}:aw_updated:${docPath(docRef)}`

/**
 * The connections to `docRef` - see `presence.js`.
 *
 * @param {DocRef} docRef
 * @param {string} prefix
 */
export const encodePresenceKey = (docRef, prefix) => `${prefix}:presence:${docPath(docRef)}`

/**
 * The documents of `org` with connections, and when their presence last changed - see
 * `presence.js`.
 *
 * @param {string} org
 * @param {string} prefix
 */
export const encodePresenceDocsKey = (org, prefix) => `${prefix}:presence_docs:${orgTag(org)}`

/**
 * The sharded pub/sub channel that announces every write to `docRef`.
 *
 * @param {DocRef} docRef
 * @param {string} prefix
 */
export const encodeNotifyChannel = (docRef, prefix) => `${prefix}:notify:${docPath(docRef)}`

/**
 * The zset of `org`'s documents with live stream content, scored by the ms of the stream id of
 * their last change (see `isContentMessage`; the write script adds the member, the trim script
 * removes it together with the emptied stream - the two share a lifetime). It is the fresh half
 * of the updated-documents listing; the persisted half is `yhub_ydoc_v1.created` and the
 * tombstones.
 *
 * @param {string} org
 * @param {string} prefix
 */
export const encodeDocUpdatedKey = (org, prefix) => `${prefix}:doc_updated:${orgTag(org)}`

/**
 * The doc member: how a document is named inside its org. It is the member of `doc_updated`, of
 * `compaction_disabled` and of `presence_docs`, and the payload of a compact task.
 *
 * @param {DocRef} docRef
 */
export const encodeDocMember = docRef => `${uriEncode(docRef.docid)}:${uriEncode(docRef.branch)}`

/**
 * Strict: a member has exactly one `:`, because `uriEncode` escapes every other one.
 *
 * @param {string} member
 * @return {{ docid: string, branch: string }}
 */
export const decodeDocMember = member => {
  const parts = member.split(':')
  if (parts.length !== 2) throw new Error(`Malformed doc member "${member}"`)
  return { docid: uriDecode(parts[0]), branch: uriDecode(parts[1]) }
}

/**
 * The task queue of `org`: one compact task per live stream with compaction enabled, and one
 * presence task while the org has a `presence_docs`.
 *
 * @param {string} org
 * @param {string} prefix
 */
export const encodeTaskKey = (org, prefix) => `${prefix}:task:${orgTag(org)}`

/**
 * @param {string} key
 * @param {string} prefix
 * @return {string} org
 */
export const decodeTaskKey = (key, prefix) => uriDecode(match(key, prefix, 'task', /^\{([^{}]+)\}$/)[1])

/**
 * Matches the task queue of every org.
 *
 * @param {string} prefix
 */
export const taskKeyPattern = prefix => `${prefix}:task:{*`

/**
 * The doc members of `org` whose compaction is disabled.
 *
 * @param {string} org
 * @param {string} prefix
 */
export const encodeCompactionDisabledKey = (org, prefix) => `${prefix}:compaction_disabled:${orgTag(org)}`

/**
 * @param {string} key
 * @param {string} prefix
 * @return {string} org
 */
export const decodeCompactionDisabledKey = (key, prefix) => uriDecode(match(key, prefix, 'compaction_disabled', /^\{([^{}]+)\}$/)[1])

/**
 * Matches the disabled set of every org.
 *
 * @param {string} prefix
 */
export const compactionDisabledKeyPattern = prefix => `${prefix}:compaction_disabled:{*`

/**
 * The quarantined stream `qid` of `docRef`. With `qid` `''`, the prefix all of them share.
 *
 * @param {DocRef} docRef
 * @param {string} prefix
 * @param {string} qid
 */
export const encodeQuarantineKey = (docRef, prefix, qid) => `${prefix}:quarantine:${docPath(docRef)}:${qid}`

/**
 * @param {string} key
 * @param {string} prefix
 * @return {{ docRef: DocRef, qid: string }}
 */
export const decodeQuarantineKey = (key, prefix) => {
  const m = match(key, prefix, 'quarantine', /^\{([^{}]+)\}:([^:]*):([^:]*):([^:]+)$/)
  return { docRef: { org: uriDecode(m[1]), docid: uriDecode(m[2]), branch: uriDecode(m[3]) }, qid: m[4] }
}

/**
 * Matches the quarantined streams of every org.
 *
 * @param {string} prefix
 */
export const quarantineKeyPattern = prefix => `${prefix}:quarantine:{*`

/**
 * Key prefix of every cached response of `docRef`, terminated by its separator so that it cannot
 * also match a document whose branch merely starts with these characters.
 *
 * @param {DocRef} docRef
 * @param {string} prefix
 */
export const encodeCacheKeyPrefix = (docRef, prefix) => `${prefix}:cache:${docPath(docRef)}:`

/**
 * Matches every key of `org`: all of them carry its hash tag, and no docid or branch can contain
 * one (`uriEncode`). For the org `orgs` it matches the org indexes too, which share that tag.
 *
 * @param {string} org
 * @param {string} prefix
 */
export const orgKeyPattern = (org, prefix) => `${prefix}:*:${orgTag(org)}*`

/**
 * The zset of every org that ever changed a document - see `global.js`.
 *
 * @param {string} prefix
 */
export const encodeOrgUpdatedKey = prefix => `${prefix}:org_updated:{orgs}`

/**
 * The hash of every org's last-change clock - see `global.js`.
 *
 * @param {string} prefix
 */
export const encodeOrgLastChangeKey = prefix => `${prefix}:org_last_change:{orgs}`

/**
 * The zset of the orgs that have tasks - see `global.js`.
 *
 * @param {string} prefix
 */
export const encodeNextTaskKey = prefix => `${prefix}:next_task_id:{orgs}`

/**
 * The hash of the cleanup's scan cursors, one per primary - see `global.js`.
 *
 * @param {string} prefix
 */
export const encodeCleanupKey = prefix => `${prefix}:cleanup:{orgs}`

/**
 * The version of this layout. Redis holds it under `encodeLayoutKey`, and a process compares it
 * with its own when it starts (`createStream`): it starts on the keys of no other layout, because
 * it would not find what was written there, and nothing would show it.
 *
 * A release that renames a key or changes what a key holds raises the version, and its migration
 * writes the new one. A release that only adds keys keeps it: an older release does not miss
 * what it never read.
 *
 * Version 1 is the layout of 0.11, which stored no version (see `encodeTaskKey011`).
 */
export const layoutVersion = '2'

/**
 * The version of the layout that the keys under `prefix` have - see `global.js`.
 *
 * @param {string} prefix
 */
export const encodeLayoutKey = prefix => `${prefix}:layout:{orgs}`

/**
 * The task queue of 0.11, the one key of its layout that a process looks for: 0.11 creates it
 * with its first task at the latest and never deletes it, and the migration (`migrate.js`)
 * deletes it as its last step. While it exists, the keys under `prefix` are those of 0.11.
 *
 * @param {string} prefix
 */
export const encodeTaskKey011 = prefix => `${prefix}:worker`
