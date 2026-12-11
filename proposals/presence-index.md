# Presence index: which users are connected to which documents

- Status: implemented
- Created: 2026-12-09
- Last updated: 2026-12-11

Implemented (§12), with three changes to the scripts of the prototype (appendix A). The checks
of §9.1 are tests now. The numbers of §9 are the prototype's, and §9.2 has those of the scripts
as they run. §10.1 says what can be left in Redis, and when everything is gone. No question is
open (§13).

**Decided:**
- Presence follows the websocket, not awareness. It is a data structure of its own, written by
  the server that holds the socket.
- One zset per document holds its connections.
- One zset per org lists the documents with connections and says when their presence changed. A
  server stamps a document when a connection is added or removed. A document that emptied keeps
  its stamp with a negative sign.
- The worker cleans up. It removes the connections that a dead server left, and sets the org's
  zset right. Once it ran for a document, everything about that document is consistent. A
  heartbeat cleans up nothing.
- What brings the worker is a task: one per org with connections, in the org's task queue,
  every `taskDebounce`.
- A read cleans up what it finds expired, in a call of its own after it answered. Nothing
  depends on that.
- A read is plain commands, with the Redis time in the same transaction.
- A document is stamped only when its presence changed. The mark of every five minutes is
  dropped: the worker's stamp tells a reader with a cursor of closed connections.
- No read of everything is forced at intervals.
- The API answers for a whole org or for a set of documents. JavaScript only, for now.
- Presence is always on. No option turns it off.
- A connection stays out of it with a parameter in the url of its websocket.
- A heartbeat that brings back a connection that was not present anymore is a change (§4).
- No write repairs an org whose queue was deleted by hand. Such an org stays broken, with its
  compact tasks, until it is healed as a whole (§10.1).
- One path deletes a queue: the visit that finds it empty. The completion of a presence task
  does not (§10.1).

## 1. Overview

**The request.** An API, in JavaScript only for now, that answers which users, by `userid`, are
connected to which documents of an org. It answers for the whole org, or quickly for a set of
documents, for example those of a search result. A caller that polls gets only the documents
whose presence changed.

**The plan in brief:**
- **A user is present in a document** while a websocket that is authenticated as that user is
  connected to it (§2). Awareness plays no part. Its script and its keys do not change.
- **One zset per document** maps `<userid>:<connection id>` to the time of the connection's last
  heartbeat (§3).
- **One zset per org,** `presence_docs`, maps every document to the stamp of the last change of
  its presence. It is the list of the org's documents and the index of the changes in one.
- **Every server writes what it knows** (§4). It adds a connection when its socket opens,
  removes it when the socket closes, and renews its connections every 15 s. A connection
  without a heartbeat for `outdatedTimeout`, 30 s, is not present. A websocket that connects
  with `presence=false` is not written (§7).
- **The worker cleans up** (§5). An org with connections has one task in its queue. Every
  `taskDebounce` a worker checks the org's documents with it: connections without a heartbeat
  for 60 s go, and the index is set right.
- **A read is plain commands** (§6): the zsets with their scores and the Redis time, in one
  transaction. JavaScript decides who is present. A reader that meets an expired document
  cleans it up with the worker's script.
- **`yhub.getPresence(org, { docs })`** answers for a set of documents.
  **`yhub.getPresence(org, { since })`** answers with the documents that changed (§7).

**How a server that died is noticed** (§6):
- **A read of its documents** leaves its users out 30 s after its last heartbeat.
- **A reader with a cursor** is told by the worker's first run after 60 s: with `taskDebounce`
  of 10 s, between 60 s and about 72 s after the last heartbeat.
- **If nobody reads,** the worker still cleans up.

**Cost** (§9, §10):
- **Awareness:** none. Its path is untouched.
- **The servers' writes:** one script call when a websocket opens and one when it closes, 8 µs
  to 16 µs of Redis time each, and one per document and server in 15 s, 6 µs to 35 µs. For
  10,000 connections the heartbeats are 0.11 % to 0.6 % of a Redis core.
- **The worker's checks:** 6 µs of Redis CPU per document and 0.2 ms per org, every
  `taskDebounce`. With 10 s that is 0.12 % to 0.23 % of a core for an org with 2,000
  documents, and 4 % for 2,000 orgs with one document each.
- **Reads:** 20 documents take 0.04 ms to 0.07 ms of Redis CPU. The changes take 0.03 ms when
  nothing changed. Everything takes 1.5 ms to 9 ms per 10,000 connections, and 0.7 MB to 1.2 MB
  on the wire.
- **Memory:** 77 to 305 bytes per connection.
- **The server process:** 0.04 ms of CPU per websocket that opens and 0.7 µs per connection
  and second for the heartbeat, by the means of runs that spread about as much (§9.6).

**Law** (§11): shipping the feature is lawful, and the obligations lie with whoever deploys it.
A connection can stay out, which answers that a user is listed also where the document does
not show them. And every deployment keeps who is connected to what, whether its operator uses
the answer or not (§11.6).

## 2. What "present" means

**Presence follows the websocket.** A user is present in a document while at least one websocket
that is authenticated as that user is connected to it, and the server that holds the socket is
alive.

| | Listed |
|---|---|
| A websocket of an authenticated user | Yes, from `open` to `close`. Its permissions do not matter, nor whether it ever sent an awareness state |
| A websocket that connected with `presence=false` | No (§7) |
| A second websocket of the same user to the document | The user is listed once. Each connection has an entry of its own (§3) |
| An anonymous connection | No. It has no `userid` |
| A REST request, also one that writes awareness with `PATCH /ydoc` | No |
| An agent (`yhub.agentTask`) | No. It has no websocket |

**What follows from the socket:**
- **Awareness is untouched.** Its script runs on every cursor move, and it does not change.
- **The server knows exactly** when a socket opens and when it closes. Nothing has to be derived
  from client messages.
- **It lists more people than the document shows.** A connection without awareness `u`, or a
  client that never set a state, is listed. That is the point for a search result, and it is
  what §11 has to deal with.

**A connection's id** is `<server id>-<n>`: an id that the server process draws when it starts,
and the number that `WSUser` already counts. It has no colon. The server id is a random number
of 32 bits in base 36, so that a member stays short (§3).

## 3. Keys

**Per org, tag `{<org>}`:**

| Key | Type | Holds | Removed |
|---|---|---|---|
| `<p>:presence:{<org>}:<docid>:<branch>` | zset | `<userid>:<connection id>` → ms of the connection's last heartbeat | A member: when its socket closes. Or once it is older than 60 s, by the worker or by a reader's cleanup. The key: TTL of 60 s after its last heartbeat |
| `<p>:presence_docs:{<org>}` | zset | doc member → the stamp of the last change of the document's presence. Negative if nobody is connected | A member with a negative stamp: by the worker, once the stamp is older than `minMessageLifetime`. The key has no TTL. It is gone when it is empty |
| `<p>:task:{<org>}` | the org's task queue, a stream | One entry `presence` while the org has a `presence_docs`, next to its compact tasks | The entry: by the run that leaves no `presence_docs` |

- **The member** of a document's zset is the `userid`, uri-encoded (`keys.uriEncode`), a colon,
  and the connection id. The doc member is that of `doc_updated`.
- **A heartbeat is the Redis `TIME`** in ms, never the clock of a server.
- **A stamp** is `max(TIME in ms × 1000, the highest stamp of either sign + 1)`, as in
  `aw_updated` and `org_updated`. The stamps of an org strictly increase.
- **A document's zset is small.** Redis keeps it in its compact encoding while it has at most
  128 members of at most 64 bytes, which allows a `userid` of about 50 bytes (§9.5).
- **The layout version stays 2.** The release adds keys and a task type, and renames nothing.

**The times.** T is `outdatedTimeout`, 30 s, the same as for awareness.

| | | Why |
|---|---|---|
| A server renews its connections | every T / 2 = 15 s | |
| A connection is present | while its last heartbeat is newer than T | One heartbeat may be lost, or 15 s late |
| A connection is removed | once its last heartbeat is older than 2 × T, by the worker's next run | Between T and 2 × T it is stored and not present |
| A worker checks an org | every `taskDebounce`: 10 s as `bin` sets it, 120 s as the library does | It is the wait of every task |
| A document that emptied stays in the index | `minMessageLifetime`, 60 s by default | So long a reader with a cursor may take until its next read |

**What the index does,** in one zset:

1. **It lists the documents with connections:** the members with a positive stamp.
2. **It says what changed:** the members whose stamp is after a cursor. A server stamps a
   document when it adds or removes a connection. A heartbeat does not move the stamp.
3. **It keeps a document that emptied for a while.** The last close turns the stamp negative.
   A reader with a cursor asks for the stamps above its cursor and for those below the
   negative of its cursor, and so hears of the documents that emptied without reading them.
   They sort by age among themselves, so the worker removes the old ones with a range by
   score.

**What it does not do:**
- **It does not know of a document whose server died.** The stamp of that document does not
  move. The worker looks at the document, finds it without connections, and turns the stamp
  negative (§5).
- **Nothing renews it.** If Redis loses the index, or one member of it, no write would bring it
  back. So every heartbeat reads its document's stamp, and stamps the document if the index
  does not list it as open (§4).

## 4. Writing

**Every server writes presence.** No option turns it off.
- **On `open`** of a websocket with a `userid`, and without `presence=false` (§7): it adds the
  connection, with one call of the script for the document.
- **After a call that enqueued the org's task** (§5) it marks the org (`markOrgUpdated`), so
  that its next flush lists the org for the workers, as after any write that creates a task.
  The script answers whether it did. That is the first open of an org, and a heartbeat that
  finds the index gone.
- **On `destroy`:** it removes the connection, with one call.
- **Every 15 s:** it walks `server.users`, groups the connections by document, and renews them
  with one call per document, all in one pipeline. This is the one new timer (§8).
- **A call that fails** is logged. Nothing is retried: the next heartbeat sends the same again.
- **While Redis is not ready, no heartbeat is sent.** node-redis would queue the round until
  Redis is back, and every round meanwhile would queue another, with connections that the
  server closed since. The round after one that was not sent comes after T / 6, 5 s, instead
  of 15 s: the connections of the server are back that soon after Redis is. An open and a
  close are still sent, and wait in that queue: each is one call, and they arrive in their
  order. On a cluster the client stays ready while one node is unreachable, so the heartbeats
  of that node's orgs still queue, and are sent when the node is back.
- **A server that shuts down** closes its sockets, which removes them. What a crash leaves
  behind is the worker's.

**The script,** `writePresence`, on three keys: the document's zset, the org's index and the
org's task queue. It takes the connections to add or renew, and the connections to remove.

1. **Add or renew:** `ZADD` every such connection with the Redis time.
2. **Remove:** `ZREM` the others.
3. **TTL:** if the call renewed something, the document's zset lives for another 2 × T.
4. **Stamp the document** in the index if
   - a connection was added that the zset did not hold, or one was removed,
   - a connection came back: it was stored and not present, because its last heartbeat was
     older than T. The script counts the connections that are not present before and after
     step 1,
   - or the index does not say what is the case: the zset exists and the stamp is missing or
     negative, or the zset is gone and the stamp is positive.

   The stamp is positive if the zset exists, and negative if not.
5. **The task:** a stamp that creates the index enqueues the org's `presence` task (§5). The
   script returns 1 then, and 0 otherwise.

- **It writes what the server knows, and cleans up nothing.** It does not look at the other
  connections of the document, and at no other document.
- **A heartbeat reads the index and does not write it:** one `ZSCORE`. It stamps its document
  only
  - if Redis lost the document's zset or its member in the index,
  - if the worker closed the document while the server was stalled,
  - or if one of its connections was not present anymore: the server was stalled for more than
    T. A read of the document left the user out meanwhile, so a reader with a cursor has to
    hear that the user is back. Without this it would hear nothing until the document's
    presence next changes. It costs two `ZCOUNT` per call, 0.3 µs to 1 µs (§9.2), and after
    a stall every document of the server is announced once.
- **A second tab is a change.** The document is stamped when a connection comes or goes, also
  if its user has another one. A reader gets the same answer again.
- **It is a script and not plain commands** because the scores are the Redis time, and because
  a stamp has to be higher than every stamp before it.

## 5. The worker

**The task.** An org has one task of the new type `presence` in its queue `task:{<org>}` while
it has an index.
- **The write that creates the index enqueues it,** in the same script.
- **A run completes it,** and the completion enqueues its successor if the index still exists.
  Both happen in one script. So "the org has an index" and "the org has a presence task" stay
  the same fact.
- **It is claimed like every task:** by a visit, once it idled for `taskDebounce`. Its org is
  listed by the server's flush (§4), and by the cleanup of the queues if that flush was lost.

**A run:**
1. Read the documents with a positive stamp.
2. `cleanPresence` for each of them, in pipelines of 500.
3. `completePresence`: forget the documents with a negative stamp older than
   `minMessageLifetime`, acknowledge and delete the task, and enqueue the successor if the
   index exists. It computes what is old before its first write. Redis does not undo a script
   that fails halfway, and one that failed after it deleted the task would leave an index
   without a task.

**The script per document,** `cleanPresence`, on the document's zset and the index:
1. **A document that the index does not hold** is left alone. Its next heartbeat lists it.
2. **Trim:** remove the connections whose heartbeat is older than 2 × T.
3. **If the zset exists,** stamp the document if the trim removed something, or if the stamp
   is negative.
4. **If the zset is gone** and the stamp is positive, turn it negative.

**Once the worker ran for a document:**
- its zset holds no connection that is older than 2 × T,
- the index lists it as open if and only if it has connections,
- and every reader with a cursor hears of what the run changed with its next read.

A run that finds nothing stale stamps nothing, and no reader hears of it.

**What a run does not need:**
- **No read.** It finds a document that only a dead server held, and that nobody asks for.
- **No heartbeat.** It works when every server of the org died.

**What the workers add to their loop:**
- **One visit and one run per org with connections, every `taskDebounce`.** Until now an org
  has tasks only while one of its documents has a stream to compact, and a worker unlists it
  once its queue is empty.
- **A run takes a slot** of `taskConcurrency` for its duration: 14 ms to 26 ms for 2,000
  documents, 136 ms to 149 ms for 20,000 (§9.3).
- **No event.** `worker.events` report compact tasks. A presence task has no document.
- **No info line.** A run is logged at debug, and "picked up tasks" counts the compact tasks.
  A presence task comes back every `taskDebounce`, for every org with a websocket.

**A worker of 0.12.0** claims the task, does not know its type, and leaves it. A visit hands it
to a worker again after `taskDebounce`. While such workers run, the cleanup comes later, and
each of them logs a warning per visit. Upgrading the workers before the servers avoids both
(§12).

**Without a worker,** a read of documents is still right, because it looks at the scores. A
reader with a cursor is told of a dead server only when a read cleans up (§6), and the index
keeps the documents that nobody reads.

## 6. Reading

A read is plain commands. A transaction holds at most 500 documents, and a longer list is
several transactions in one pipeline.

**A set of documents:** one transaction with `ZRANGE <key> 0 -1 WITHSCORES` per document, and
`TIME`. It is the pattern of `getUpdatedDocs`. The index is not read.

**Everything:**
1. One transaction: the documents with a positive stamp, the highest and the lowest stamp, and
   `TIME`.
2. The zset of every such document, all in one pipeline. It is no transaction: 10,000 commands
   in one would hold Redis for milliseconds. The time of step 1 decides. Scores only move
   forward, so a connection that is present at that time, and still stored, is present.
3. **The next cursor** is the highest stamp of either sign, or `TIME in ms × 1000 − 1` if that
   is later. Whatever changes afterwards is stamped above it.

**The changes,** for a cursor:
1. One transaction: the documents with a stamp above the cursor, the documents with a stamp
   below the negative of the cursor, the highest and the lowest stamp, and `TIME`.
2. **If the index does not exist,** the answer is everything, which is nothing. The worker
   emptied the index, or Redis lost it. In the second case the reader may hold a document
   that nobody will announce as emptied. An org without a connection answers every call so.
3. **If the cursor is older than `minMessageLifetime`,** the index may have forgotten a
   document that emptied since. The answer is everything. So it is for a cursor above every
   stamp, which comes from a Redis whose clock was ahead.
4. Otherwise the zsets of the documents of the first kind are read as a set of documents. Those
   of the second kind emptied. They are in the answer without a `userid`, and are not read.

No other case answers with everything, and nothing does so at intervals.

**In JavaScript:**
- **A connection is present** if its score is newer than `TIME` − T. The `userid`s of a
  document are those of its present connections, each once.
- **A document in which nobody is present** is left out of an answer with everything. In the
  other two it has no `userid`s.

**The cleanup of a reader.** After it has answered, a reader calls `cleanPresence`, the
worker's script, for every document
- that the index listed as open and whose zset is gone,
- or whose zset holds a connection older than 2 × T.

All calls go in one pipeline. A read of a set of documents does not read the index, so it
finds only the second kind.
- **Nothing depends on it.** The worker does the same within `taskDebounce`.
- **It tells the readers with a cursor earlier.** The call stamps the document, as the
  worker's does.
- **It decides by the Redis time of that moment.** A connection that sent a heartbeat since
  the read stays.
- **A reader with a cursor rarely cleans.** It reads only the documents that changed.
- **A read that finds nothing expired writes nothing.**

**What a reader can rely on:**
- **A document in an answer comes with everybody who is present in it.** The reader replaces
  what it held. An answer can be applied twice.
- **A close is announced at once** to a reader with a cursor.
- **A heartbeat is no change.**
- **A read of a set of documents, and a read of everything, are right 30 s after a server
  died.** They look at the scores.
- **A reader with a cursor holds the users of a dead server** until the worker's first run
  that comes 60 s after the server's last heartbeat. That run comes within `taskDebounce`, the
  worker's wait of 1.5 s at most, and the time the task waits for a free slot:
  - 60 s to about 72 s with `taskDebounce` of 10 s, 60 s to about 3 minutes with 120 s,
  - earlier if a read of the document, or of everything, comes after those 60 s,
  - the same for a document that only the dead server held, and if it held the last
    connections of the org.
- **A server that was only stalled** gets its documents announced again with its next
  heartbeat: the heartbeat finds its connections not present anymore, or gone (§4).
- **Nothing is announced at intervals.** A document is in an answer with a cursor only when
  a connection came, went or was cleaned up.

## 7. API and the url parameter

```js
/**
 * @param {string} org
 * @param {{ docs?: Array<{ docid: string, branch: string }>, since?: string }} [opts]
 * @return {Promise<{
 *   docs: Array<{ docid: string, branch: string, userids: Array<string> }>,
 *   next?: string,
 *   full?: boolean
 * }>}
 */
yhub.getPresence(org, opts)
```

- **With `docs`:** one entry per document that was asked for, in that order. `userids` is empty
  if nobody is present. The answer has no `next` and no `full`.
- **Without options:** every document of the org in which somebody is present. `full` is true.
- **With `since`:** the documents whose presence changed after it, each with everybody who
  is present. A document that emptied has no `userid`s. If the cursor cannot
  be answered with the changes (§6), `full` is true and the answer is everything.
- **`next`** is the `since` of the next call. It is a string that a caller stores and hands
  back. It is no time that the API promises.
- **The answer holds `userid`s and nothing else:** no connection ids, no count of connections,
  no times.
- **There is no permission.** The method is for the code of whoever runs the hub. §11.7 says
  what that code owes the users.
- **It works in every process,** also in one that runs only a worker, and reads what the
  servers wrote.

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

**The url parameter.** `ws://{host}/api/ws/v1/{org}/{docid}?presence=false`
- **A websocket that connects with it is not listed.** The server writes nothing for it.
- **Without it, or with any other value, the connection is listed.** It is read at the upgrade
  like `gc`, and holds for the life of the socket.
- **It is the client's.** The application decides which of its users are listed, and yhub
  cannot list a connection against its client.
- **It is the only switch.** An operator who wants no presence at all has every client send it.
  The servers then write nothing, no org gets a presence task, and the heartbeat finds nothing
  to renew.

**No configuration.** There is no option in the config and no environment variable.
- **While servers of the release before are still running,** their connections are not listed.

## 8. Time

| | |
|---|---|
| New timer | One per server process. Every `outdatedTimeout` / 2 it renews its connections. After a round that was not sent, because Redis was not ready, it comes again after `outdatedTimeout` / 6. It stops when the server is destroyed |
| No new timer in the worker | A presence task waits `taskDebounce`, like every task |
| New comparisons, in JavaScript | A score against the Redis `TIME` − `outdatedTimeout`: present or not. A score against `TIME` − 2 × `outdatedTimeout`: clean up or not. A cursor against `TIME` − `minMessageLifetime`: the changes or everything |
| New comparisons, in Redis | A score against 2 × `outdatedTimeout`, in the trim. A negative stamp against `minMessageLifetime` |
| New TTL | A document's zset: 2 × `outdatedTimeout` |

Nothing waits, and no call is retried. A heartbeat that was not sent is not kept: the next
round, which comes sooner, sends what the server holds then.

## 9. Measurements

The prototype ran against the dev Valkey 9.1.2 over loopback, from one process, with RESP3 as
yhub uses it. "Redis CPU" is the CPU time of the Valkey process per call, which includes reading
the commands and writing the replies. "In the script" is the time of `EVALSHA` in
`INFO commandstats`. Read them as orders of magnitude: runs differ by up to 20 %.

### 9.1 Checks of the prototype

With `outdatedTimeout` lowered to 300 ms, `minMessageLifetime` to 4 s and `taskDebounce` to
500 ms. The worker's side claims with the visit script of `redis/org-tasks.js`. Each of these
gave the answer that §4, §5 and §6 name.

1. An open: the document with its user, and the org's queue holds one `presence` task. A
   heartbeat: no change. A second user: the document with both. A second tab: the same answer
   again. A close: the document with who remains. A second document adds no task.
2. A set of documents with one that nobody is in: it comes with no `userid`s.
3. The last close: the stamp is negative, a reader with a cursor gets the document with nobody,
   and a read of everything does not list it. An open turns the stamp positive again.
4. A worker that runs every `taskDebounce` and finds nothing stale: it announces nothing in
   4.2 s, and the task has one successor at a time. A document that emptied leaves the index
   with the first run after `minMessageLifetime`.
5. A server dies while another one keeps a connection in the same document. After T a read of
   the document does not list its connections. A worker that runs before 2 × T finds nothing,
   and a reader with a cursor is not told. The heartbeat of the other server trims nothing.
6. After 2 × T and `taskDebounce` a worker runs. The reader with a cursor gets the document
   they shared with who remains, and the document that only the dead server held with nobody,
   which it did not read. A second reader with a cursor gets both too.
7. The server was only stalled: its heartbeat announces both documents again.
8. The server dies again, and somebody reads before a worker runs. A reader with a cursor
   reads no document, so it cleans nothing. A read of everything is right and cleans up the
   two documents, with two script calls. That announces them before any worker ran. A read
   that finds nothing expired calls no script.
9. A worker of the release before claims the task and leaves it. Nobody can claim it for
   `taskDebounce`. Then a worker of this release runs it.
10. A failover loses the index and the queue: the reader with a cursor gets everything, which
    is nothing. The heartbeats list their documents again, with the task, and the reader
    gets them as changes.
11. A cursor that is older than `minMessageLifetime`, and one above every stamp: everything.
12. Every server dies while a reader polls and a worker runs. The reader holds nobody after
    2 × T and a run at the latest. `minMessageLifetime` later the index is gone, the task was
    completed without a successor, and the queue is gone. From then on the reader gets
    everything, which is nothing.
13. Nobody reads. A server with 50 documents dies while another keeps one document alive. After
    2 × T, two runs and `minMessageLifetime`, the index holds the one document and the queue
    one task.

They also passed with a task per document (§9.5).

**As tests.** `tests/presence.tests.js` runs these checks against the implementation, with the
real times. Instead of waiting, a test moves the heartbeats and the stamps that Redis holds
into the past, and deletes a document's zset where its TTL would have. It adds:

14. A server stalls for more than T and less than 2 × T, and a reader with a cursor reads
    the document meanwhile. The server's next heartbeat announces the user again. The one
    after it announces nothing.
15. A cursor that is no number, empty, zero, negative or a fraction: everything.
16. The index is deleted by hand and the task stays: the next heartbeat enqueues a second
    task. Both recur, and both end with the index.
17. Real websockets on a real server, with a worker, `taskDebounce` of 300 ms and
    `minMessageLifetime` of 3 s: an open, a second user, a second tab, `presence=false`, an
    anonymous connection, the server's heartbeat, which sends nothing while Redis is not
    ready, a connection that a dead server left, and the closes. Once everybody left, Redis
    holds no key of the org, and the org is not listed for the workers.

**A random walk against a model.** Three servers open, renew and close the connections of
three users in four documents. They die right after a heartbeat and come back. 11 s, 22 s or
44 s pass. A worker runs. Redis loses the index with the queue, or the zset of a document. A
run of the suite makes 30 walks of 40 steps, with a seed that the runner prints. After every
step:
- a read of the four documents answers exactly who is present by the model,
- and so does a read of everything,
- a reader with a cursor holds everybody who is present, and after a run of the worker nobody
  whose connection is gone,
- the org has a presence task if and only if it has an index,
- and every zset of a document carries a TTL.

Every walk ends with everybody closed or dead. After 2 × T, a run, `minMessageLifetime` and
another run, Redis holds no key of the org.

- **The walk is what (14) is in the script for.** Without the check of §4 for a connection
  that comes back, one of six runs of the walk failed: a reader with a cursor did not hold a
  user who was present.
- **One exemption.** After Redis lost the index, a read of everything misses a document until
  its next heartbeat. The walk sends the heartbeats of the live servers right after the loss,
  and does not compare the documents that only a dead server holds.
- **The whole suite passed with them** in its three modes, on Valkey 9.1.2: a single node,
  the cluster and sentinels. (17) also leaves a websocket open when its hub shuts down: the
  shutdown removes the connection.

### 9.2 The servers' writes

10,000 connections with a `userid` of 36 bytes. Time in the script per call, over five runs.

| Connections per document | 1 | 5 | 20 |
|---|---|---|---|
| Heartbeat of a document | 6 µs to 7 µs | 10 µs to 11 µs | 32 µs to 35 µs |
| Heartbeats of all 10,000 connections, Redis CPU in 15 s | 66 ms to 86 ms | 24 ms to 25 ms | 17 ms to 19 ms |

- **A heartbeat call costs 7 µs to 38 µs of Redis CPU,** a little more than its script. One
  run of the five gave 52 µs in the script at 20 connections per document.
- **It is the cheapest script so far.** With the trim and the two ranges of the plan before,
  a heartbeat took 9 µs to 11 µs, 16 µs to 20 µs and 37 µs.
- **An open took 9 µs to 16 µs and a close 8 µs to 14 µs,** whatever the document held. They
  happen once per websocket, next to an authentication and an initial sync.
- **In a larger org,** 100,000 connections in 20,000 documents, a heartbeat takes 10 µs to
  12 µs. An open and a close take the same as above.
- **As implemented,** with the check for a connection that comes back (§4), in the script per
  call, over ten rounds of heartbeats, while a test suite ran on the machine:

  | Connections per document | 1 | 5 | 20 |
  |---|---|---|---|
  | Heartbeat | 5.7 µs to 6.4 µs | 10 µs to 14 µs | 31 µs to 42 µs |
  | The same without the check | 5.4 µs to 6.0 µs | 9 µs to 11 µs | 30 µs to 33 µs |
  | Open | 10 µs | 10 µs to 14 µs | 10 µs |
  | Close | 9 µs | 8 µs to 9 µs | 8 µs |

  The check costs 0.3 µs to 1 µs per heartbeat call, by the lower ends. The upper ends moved
  with the load of the machine.

### 9.3 The worker

**A run over one org,** with nothing stale. In the script per document, then the Redis CPU and
the time of the whole run.

| Documents of the org | 500 | 2,000 | 10,000 | 20,000 |
|---|---|---|---|---|
| In the script, per document | 5 µs to 6 µs | 5 µs to 9 µs | 5 µs to 6 µs | 5 µs |
| Redis CPU of the run | 3 ms to 4 ms | 12 ms to 23 ms | 58 ms to 70 ms | 115 ms to 126 ms |
| Time of the run | 4 ms to 5 ms | 14 ms to 26 ms | 73 ms to 88 ms | 136 ms to 149 ms |

- **The run after every server of the org died** stamps every document: 8 µs to 12 µs per
  document, 17 ms to 26 ms of Redis CPU for 2,000 documents and 182 ms to 205 ms for 20,000.

**Many orgs.** A worker with 5 slots looped as `worker.js` does, with the pick script of
`redis/global.js`, the visit script of `redis/org-tasks.js`, the score and the run, with
`taskDebounce` of 10 s, for 30 s. Two runs.

| Orgs, documents each | Redis CPU per org and run | Of that in scripts | Of a Redis core, at one run per org in 10 s |
|---|---|---|---|
| 2,000, 1 | 190 µs to 207 µs | 100 µs to 112 µs | 3.8 % to 4.1 % |
| 2,000, 5 | 214 µs | 116 µs to 119 µs | 4.3 % |
| 10,000, 1 | 164 µs to 175 µs | 91 µs to 97 µs | 16 % to 18 % |

- **An org costs about 0.2 ms of Redis CPU per run,** whatever it holds: the pick, the visit,
  the score, the read of the index and the completion with its successor. A document adds
  6 µs.
- **The last column is computed** from the first. Measured over the 30 s, which held 2 to 2.9
  rounds: 3.6 % to 3.9 %, 2.8 % to 3.3 % and 14.5 % to 16.2 %.
- **The one worker kept up.** With 10,000 orgs it did about 900 runs a second, and its loop
  still found nothing due 13 times in the 30 s.
- **The cost scales with `taskDebounce`.** With 120 s it is a twelfth.

**What presence costs Redis,** with `taskDebounce` of 10 s:

| | Heartbeats | The worker | Together | The plan before |
|---|---|---|---|---|
| One org, 10,000 connections in 2,000 documents | 0.16 % of a core | 0.12 % to 0.23 % | 0.3 % to 0.4 % | 0.23 % to 0.29 % |
| One org, 10,000 connections in 10,000 documents | 0.44 % to 0.57 % | 0.6 % to 0.7 % | 1.0 % to 1.3 % | 0.7 % to 0.8 % |
| 10,000 orgs, one connection each | 0.44 % to 0.57 % | 16 % to 18 % | 17 % to 18 % | 0.7 % to 0.8 % |

- **"The plan before"** is §9.5: the heartbeat trims and marks, and no worker takes part.

### 9.4 Reads

The reads are the commands of the plan before, and these are the numbers of its run: Redis
CPU, then the time of the call in node, then what Redis sent.

| Connections, per document | 10,000, 1 | 10,000, 5 | 10,000, 20 | 100,000, 5 |
|---|---|---|---|---|
| Documents | 10,000 | 2,000 | 500 | 20,000 |
| Everything | 9 ms, 25 ms, 1.2 MB | 2.9 ms, 9 ms, 0.8 MB | 1.5 ms, 8 ms, 0.7 MB | 27 ms, 108 ms, 8.0 MB |
| 20 documents | 0.04 ms, 0.2 ms, 1.7 KB | 0.05 ms, 0.3 ms, 7 KB | 0.07 ms, 0.5 ms, 29 KB | 0.06 ms, 0.3 ms, 7 KB |
| The changes: none | 0.03 ms, 0.2 ms, 0.3 KB | 0.04 ms, 0.2 ms, 0.3 KB | 0.03 ms, 0.2 ms, 0.3 KB | 0.03 ms, 0.3 ms, 0.3 KB |
| The changes: 7 documents | 0.07 ms, 0.5 ms, 1.7 KB | 0.06 ms, 0.5 ms, 3.7 KB | 0.07 ms, 0.5 ms, 11 KB | 0.10 ms, 0.5 ms, 3.7 KB |
| The changes: 33 documents | 0.07 ms, 0.5 ms, 7 KB | 0.10 ms, 0.5 ms, 16 KB | 0.17 ms, 0.8 ms, 51 KB | 0.10 ms, 0.5 ms, 16 KB |
| The changes: 100 documents | 0.12 ms, 0.7 ms, 20 KB | 0.16 ms, 0.9 ms, 49 KB | 0.27 ms, 1.4 ms, 154 KB | 0.19 ms, 1.2 ms, 49 KB |
| The changes: 1,000 documents | 1.0 ms, 3.6 ms, 201 KB | 1.4 ms, 5.8 ms, 482 KB | | 1.8 ms, 5.3 ms, 482 KB |
| The changes: 100 documents that emptied | 0.04 ms, 0.2 ms, 5 KB | 0.03 ms, 0.2 ms, 5 KB | 0.03 ms, 0.2 ms, 5 KB | 0.05 ms, 0.2 ms, 5 KB |

- **A read of a set of documents does not depend on the size of the org.** Neither does a read
  of the changes.
- **A read of everything costs the caller more than Redis:** 8 ms to 25 ms of node time per
  10,000 connections, for parsing and grouping.
- **Changes are not rare in a large org.** If a user stays in a document for five minutes,
  10,000 connections open and close 66 times a second. A read of the changes once a second
  then holds about 66 documents.
- **A reader that cleans up** pays what the worker pays per document, 8 µs to 12 µs, for the
  documents it found expired.
- **Memory,** with the key and the index: 305 bytes per connection at 1 per document, 185 at 2,
  116 at 5, 77 at 20. The index takes 100 bytes per document.

- **A reader that polls every second while nothing changes** costs 2 ms of Redis CPU in a
  minute, and is sent 18 KB. That is computed from the row "none".

### 9.5 What was compared on the way

- **A task per document** instead of one per org. A worker with 5 slots looped over one
  org's queue for 20 s, with `taskDebounce` of 10 s. A document then costs 66 µs to 82 µs of
  Redis CPU per run, against 6 µs: 1.6 % of a core for 2,000 documents and 6.5 % for 10,000.
  Every document needs a visit that claims it and a completion that enqueues its successor.
- **A list of the orgs to check** instead of a task in the org's queue: a zset on the slot of
  `{orgs}` maps an org to the time of its last check, the servers list their orgs with every
  heartbeat round, and the pick of the worker's loop is the claim.
  - It costs 69 µs to 104 µs of Redis CPU per org and run, against 164 µs to 214 µs. With a
    period of 30 s, 10,000 orgs take 2.3 % of a Redis core, against 16 % to 18 % with a task
    every 10 s.
  - Only its scheduling was checked: a picked org is not due for a period, the document of a
    dead server is closed after 2 × T and a period, an org without an index is unlisted,
    and a lost list is back with the next heartbeat round.
  - Not taken: one task per org, in its queue, was decided.
- **A mark every five minutes:** the worker's check also stamped a document whose stamp was
  five minutes old, so that a reader with a cursor gets every document again. For 2,000
  unchanged documents that reader is sent 0.2 MB in a minute instead of 18 KB. Dropped: the
  worker's stamp tells that reader of closed connections.
- **The plan before:** the heartbeat trims, a reader's trim closes a document, and every
  write marks the documents whose stamp is five minutes old. It needs no worker and costs
  less in Redis (§9.3). A document of a dead server that nobody reads stayed in the index.
- **One zset per org** (`userid:docid:branch:connection → heartbeat`) against one per document.
  The org zset takes 151 bytes per connection whatever the spread, and 2 ms of Redis CPU to
  read 10,000 connections. It cannot answer for one document. That is why it was not taken.
- **A `userid` of 80 bytes** takes a document's zset out of the compact encoding: 348 bytes per
  connection at 5 per document, against 209 for the org zset.
- **Reading with a script against plain commands.** Plain commands take half the Redis CPU: for
  10,000 documents 10.5 ms against 20 ms, for 2,000 documents 2.7 ms against 5.6 ms.
- **Finding the documents with `SCAN MATCH`** instead of an index: 1.7 ms and 11 round trips
  per 10,000 keys of the whole Redis, not of the org.
- **Two zsets per org:** an index that every heartbeat writes, which finds the documents of a
  dead server by their score, and a zset of the changes. It costs a script on the read path
  and one more write per heartbeat. It was dropped for the one zset of this plan.

### 9.6 The benchmarks, before and after

Y2.1 to Y2.3 and Y3.3 of `benchmarks/`, with one server and one worker: on the last commit
without presence, two passes, and on the implementation, three. Every connection of the
benchmarks has a `userid`, so every one is listed. Each cell has the passes in their order.

| | Before | After |
|---|---|---|
| Y2.1, 1,500 clients connect to 1,500 documents: time | 368 ms, 334 ms | 354 ms, 331 ms, 333 ms |
| Its sync time, p50 | 286 ms, 248 ms | 276 ms, 275 ms, 277 ms |
| Its server CPU | 274 ms, 257 ms | 368 ms, 319 ms, 281 ms |
| Y2.2, 1,500 clients connect to one document: time | 374 ms, 424 ms | 410 ms, 403 ms, 412 ms |
| Its server CPU | 311 ms, 344 ms | 401 ms, 378 ms, 351 ms |
| Y2.3, 1,500 idle connections in 10 documents for 15 s: server CPU | 77 ms, 66 ms | 101 ms, 87 ms, 74 ms |
| The same per connection and second | 3.4 µs, 2.9 µs | 4.5 µs, 3.9 µs, 3.3 µs |
| Y3.3, 200 clients write to 200 documents: server CPU | 675 ms, 649 ms | 688 ms, 713 ms, 568 ms |
| Its worker CPU | 1,821 ms, 1,643 ms | 1,776 ms, 1,808 ms, 1,635 ms |

- **The passes of one tree spread about as much as the trees differ.** The third pass after
  is inside the two before, in every row.
- **An open costs the server 0.04 ms of CPU by the means,** and 0.07 ms at most: 50 ms to
  57 ms more for 1,500 opens, on the 0.2 ms that a connection took. The time to connect and
  the sync times did not move.
- **An idle connection costs 0.7 µs of server CPU per second by the means:** the heartbeat.
- **Writes and compaction** show no difference.
- **Nothing is left.** After every benchmark, with its clients closed and its org purged,
  Redis held no key of the benchmark.
- **Not run:** the other benchmarks, and none with more than one server or worker.

## 10. Costs and limits

- **Every deployment pays the writes,** whether it calls `getPresence` or not: one script call
  per websocket that opens and one per close, and the heartbeats, 0.11 % to 0.6 % of a Redis
  core per 10,000 connections (§9.2). In the server process an open costs 0.04 ms of CPU
  more than before, by the means of the benchmark (§9.6).
- **Every org with a connection has a task,** for as long as it has one, and a worker visits
  it every `taskDebounce`: 0.2 ms of Redis CPU per org and 6 µs per document (§9.3). With
  10 s, 10,000 such orgs take a sixth of a Redis core. An idle tab keeps its org in the
  workers' loop.
- **The cleanup waits with the compact tasks.** A presence task takes one of the worker's
  slots, and under overload the orgs are served oldest task first. So the cleanup is late when
  compaction is.
- **A burst every 15 s.** A server sends the heartbeats of all its documents in one pipeline.
  For 10,000 documents those are 66 ms to 86 ms of Redis time, as 10,000 short calls between
  which other commands run.
- **One more key per document** that has connections, next to `aw` and `aw_updated`.
- **`presence_docs` has no TTL.** It stays until a worker emptied it, and Redis cannot evict
  it under `volatile-lru`. §10.1 says when that is, and when it does not happen.
- **A reader with a cursor learns late of a server that died:** 60 s after its last
  heartbeat at the earliest, and `taskDebounce` later at the latest (§6). A read of a set of
  documents is right after 30 s.
- **A connection of a dead server stays in a document that another server holds** until the
  worker's run or a reader's cleanup. No read lists it after 30 s.
- **A server that stalls** for more than 15 s, or cannot reach Redis for that long, can lose
  its users from the answers until its next heartbeat.
- **A read of everything grows with the org:** as many commands as documents (§9.4). It is not
  one snapshot: the documents are read after the index.
- **A `userid` of more than about 50 bytes** costs three times the memory (§9.5).
- **Not everybody who edits is listed:** an anonymous connection, a REST request and an agent
  are not (§2).
- **Somebody is listed who is invisible in the document,** unless the connection asked not to
  be (§7, §11.6).
- **Redis may evict a document's zset.** It carries a TTL, so under `volatile-lru`
  (DEPLOYMENT.md) it can go when memory is short. The next heartbeat writes it again within
  15 s, and the document is announced again. Until then a read misses those connections.
- **After a failover** the new primary may lack the last writes. A lost open is back with the
  next heartbeat. A lost close expires. The index and the task are written by the same script,
  so the primary has both or neither.
- **An index without a task** can only come from a change by hand, such as a deleted queue.
  The worker then never checks that org. Reads stay right, and readers still clean up
  (§10.1).
- **A task without an index,** after the index was deleted by hand: the next heartbeat
  enqueues a second task. Both recur until the index is empty.
- **After Redis lost the index,** a read of everything misses a document until its next
  heartbeat, 15 s at most.
- **The times are the clock of the Redis primary.** A failover to a node whose clock is ahead
  by more than 15 s makes everybody not present until the next heartbeat. One whose clock is
  behind can stamp a change below a reader's cursor. That reader holds the document wrongly
  until its presence next changes.
- **"Where is this user" needs a read of everything.** There is no index by user, and none is
  planned (§11.6).

### 10.1 What is left in Redis

Two questions: can something of presence stay in Redis for good, and is everything gone once
everybody disconnected?

**In short:**
- **What names a user always expires.** A document's zset is the only key that holds
  `userid`s. It carries a TTL of 60 s from its first write on, and needs nobody to remove it.
- **The rest is removed by the worker:** the index, the task, the queue and the listing of the
  org. With a worker of this release running, nothing stays. With `bin`'s defaults Redis holds
  no key of the org 78 s after the last close, and 141 s after the last heartbeat of a server
  that died (measured below).
- **Without such a worker it stays,** until one runs. It names documents, not users.

**Who removes what:**

| What | Removed by | At the latest | Needs |
|---|---|---|---|
| A connection in its document's zset | Its server, when the socket closes. If the server died: the worker's run or a reader's cleanup, once it is older than 2 × T | With the key | Nothing: the key expires |
| A document's zset | Redis. `ZREM` of the last connection deletes it at once. Otherwise the TTL, which every call that adds or renews sets | 60 s after its last heartbeat | Nothing: no worker, no index, no read |
| A document in `presence_docs` | The worker. A run turns the stamp negative once the zset is gone. A run forgets the document `minMessageLifetime` later | 2 × T + `minMessageLifetime` + two waits for a run | A worker of this release |
| `presence_docs` | Redis, with its last member | The same | The same |
| The `presence` task | The run that leaves no index: it enqueues no successor | The same run | The same |
| The org's queue | The next visit, which finds it empty | `taskDebounce` later | A worker |
| The org in `next_task_id` | The worker whose visit found no queue | The same step | A worker |

**A zset of a document that the index does not list cannot stay.**
- **The TTL does not depend on the index.** The script sets it in the call that adds the
  connection, and no other path creates the key. `ZADD`, `ZREM` and the trim leave a TTL in
  place.
- **Tested:** after every step of the random walk (§9.1), every zset of a document carries a
  TTL, also after the index was lost.
- **A zset of a live server** is listed again by its next heartbeat, with a task.

**A `presence_docs` that nobody empties** needs a break in this chain:

| Link | What keeps it |
|---|---|
| The org has an index ⇒ its queue holds a presence task | The script that creates the index enqueues the task. The script that completes the task enqueues the successor if the index exists. Redis replicates a script as one unit, so a failover has both or neither |
| Only its completion removes the task | A run that fails, or that a worker abandons, leaves the task in the queue, and a visit hands it out again after `taskDebounce`. The other code that removes entries takes compact tasks: `dequeue`, and the discard of an entry that cannot be decoded |
| The queue has a task ⇒ a worker visits the org | The server marks the org after the call that enqueued the task. If that flush is lost, the worker's cleanup scan finds the queue and lists the org. An org is unlisted only by the worker whose visit found no queue, and that worker looks again afterwards |
| A visit ⇒ a run of this release | A worker of 0.12.0 claims the task and leaves it |

**Measured:** one worker, `taskDebounce` of 10 s, `minMessageLifetime` of 60 s, after 30 s with
one connection per org. Seconds after the close, or after the last heartbeat.

| | The connection is closed | Its server died | Closed, and no server listed the org |
|---|---|---|---|
| The document's zset is gone | 0 s | 60 s | 0 s |
| `presence_docs` is gone | 67 s | 130 s | 60 s |
| The queue is gone and the org unlisted | 78 s | 141 s | 71 s |

- **The bounds:** `minMessageLifetime` + `taskDebounce` + the worker's wait of 1.5 s for the
  index after a close, 72 s. After a server died the same again on top of 2 × T, 143 s. The
  queue follows `taskDebounce` later. With `taskDebounce` of 120 s, the library's default, the
  index is gone after 3 minutes and after 6.
- **The third column** is a server that crashed between its first open and its flush. The
  workers' cleanup scan listed the org: it was not listed after 30 s, and a run forgot its
  document at the first moment that `minMessageLifetime` allows. The scan takes 1,000 keys of
  Redis per 100 iterations of a worker's loop, so with many keys such an org waits longer.
- **The tests** end the same way (§9.1): the walk and the websocket test compare every key of
  the org with nothing.

**Where something stays:**

| Case | What stays | Until |
|---|---|---|
| No worker runs | The index, with every document that had a connection since the last run, 100 bytes each. The task, the queue, the listing. No zset of a document | A worker runs. Measured: 3.5 s after it started, with `minMessageLifetime` of 3 s. A document that a dead server held is listed as open until then |
| Only workers of 0.12.0 run: an upgrade of the servers first, or a return to 0.12.0 | The same. And a warning per org and `taskDebounce` | A worker of this release runs. DEPLOYMENT.md has the order for both directions |
| The queue is deleted by hand while the org has an index. Or Redis evicts it under an `allkeys` policy, which DEPLOYMENT.md rules out | The index. It grows by every document that is opened: nothing enqueues a task, since the index exists. Measured: after another open and close the index held both documents and the org had no queue. The streams of the org are broken the same way: a stream that lost its compact task gets no new one | Somebody repairs the org. Deleting a queue is not supported |
| The index is deleted by hand while the task stays | Two tasks | The index empties. Tested (§9.1, 16) |
| The stamps are ahead of the Redis clock: a failover from a primary whose clock was ahead | A document that emptied | The skew later than otherwise. Measured: 8.5 s instead of 3.5 s with a skew of 5 s |
| A member of the index that is no doc member, written by hand | The index: every run throws when it decodes the member | Somebody removes the member |
| The org always has a connection | 132 bytes in its queue for every worker process that ever claimed a task there. Redis keeps a record per consumer of a group | A visit finds the queue empty and deletes it: everybody left, and no compact task waits |

- **The last row is not new, and is wider now.** The queue of an org was deleted whenever it
  was empty. With a presence task it is not empty while the org has a connection. Ten workers
  that restart once a day leave 0.5 MB per such org in a year.
- **What stays without a worker names no user.** The index holds doc members and stamps, the
  task holds nothing.

**Not taken: a write that enqueues the task when the org has an index and no queue.**
- **It would repair half.** The presence task would be back with the next open or close. The
  compact tasks of the deleted queue would not: a compact task is enqueued by the write that
  creates a stream, by its predecessor and by `enableCompaction`.
- **The org stays broken as a whole** until it is healed as a whole. A heal per org, run by
  hand, that checks every such state is a task of its own and no part of this plan.
- **Its price** would have been one `EXISTS` in a call that stamps a document.

**Not taken: the completion of a presence task deletes a queue that it leaves empty.**
- **One path deletes a queue:** the visit that finds it empty. A second one would have to be
  kept in step with it.
- **So the records of the last row stay** while an org has a connection.
- **Compared:** an `XLEN` and a `DEL` per run for the deletion. A sweep of the consumers that
  hold no task with `XINFO CONSUMERS` took 20 µs to 50 µs per run with up to 5 of them,
  against 100 µs in scripts for the whole run of an org.

**Not taken: a TTL on `presence_docs`.**
- **It cannot remove everything.** The task stays in the queue, and a queue cannot expire: it
  holds the compact tasks.
- **It breaks the chain above.** An index that expires while its task waits is created again
  by the next heartbeat, with a second task.
- **It makes the index evictable** under `volatile-lru`, with the same result.
- **Without a worker nothing else is cleaned up either.** The streams of the documents grow
  until one runs.

## 11. Law: is this lawful in the EU, and is it wanted

This is an engineer's reading, made to shape the API. It is no legal advice, and a deployment
needs its own assessment. Every reference below was looked up for this proposal (§11.8). No
passage is quoted, because several sources were read through a tool that paraphrases.

### 11.1 What the feature is, in terms of the GDPR

- **It is personal data.** A `userid` together with "is connected to this document now" relates
  to an identifiable person, also when the id is a pseudonym (Art. 4(1), Recitals 26 and 30).
- **The people are often employees,** and whoever can ask is often their employer, or the vendor
  of the product they work in. That is the case the rules on monitoring at work are written for.
- **What is new.** yhub already records who changed what and when: the attributions behind the
  activity endpoint. Its info log has a line for every websocket that connects and closes, with
  `userid`, document and IP address. The index adds who is connected to a document *without
  changing it*, for a whole org or a list of documents, in one call. In short: who reads what.
- **It lists a user also where the document does not show them.** Presence follows the
  websocket, so a connection without a cursor is listed too, unless it connected with
  `presence=false`.

### 11.2 Shipping it

**Lawful.** Nothing that was found forbids offering such a feature.
- **The duties of the GDPR lie with the controller,** which is whoever deploys yhub, or their
  customer. Art. 25 (data protection by design and by default) addresses the controller.
- **A producer is not addressed, but is not out of the picture.** Recital 78 encourages producers
  to build products with which a controller can meet its duties. The EDPB calls them key enablers
  and tells controllers not to choose products that do not support Art. 25 (Guidelines 4/2019,
  §1, §94–96). Presence is part of every deployment, so the design decides whether a customer in the
  EU can run the hub.
- **The AI Act** does not apply. It regulates AI systems, which infer (Art. 3(1)), and a list of
  who is present infers nothing. **The Platform Work Directive** (EU) 2024/2831 restricts
  automated monitoring by digital labour platforms and matters only to a deployer that is one
  (read from a summary). **Not checked:** the Cyber Resilience Act, which puts duties on software
  makers from the end of 2027.

### 11.3 Using it

Whether a deployment is lawful depends on what it uses the answer for.

| Purpose | Reading |
|---|---|
| Show the people who work on a document, or a team, where their colleagues are | Plausible on a legitimate interest or on the contract (Art. 6(1)(f), (b)). The users must be told (Art. 13) and can object (Art. 21). The intrusion is small if a viewer sees only documents that the viewer can open anyway |
| Let an administrator or an employer see who has what open | Not forbidden as such, and it is monitoring. It has to be proportionate, the least intrusive means that serves a stated purpose, and prevention counts for more than detection (WP249). A DPIA is likely due (below). The rules of §11.4 apply |
| Store the answers: who read what, when and for how long | A record of behaviour. Constant monitoring of employees is what the CNIL calls excessive, and retention is what regulators and courts sanctioned in the cases of §11.4. The bar is the highest here, and the API does nothing to make this use easy (§11.6) |

- **Consent does not carry it at work.** An employee can rarely refuse without fearing a
  disadvantage, so consent is valid only in exceptional cases (EDPB Guidelines 05/2020, §21–23;
  WP249, p. 3).
- **A DPIA is likely due** once the answer is used to oversee employees. Systematic monitoring
  and vulnerable data subjects, which names employees, are two of the nine criteria of WP248, and
  two usually suffice. The French list of processing that needs a DPIA names the constant
  monitoring of employees' activity. The German list is narrower.
- **The Strasbourg court** weighs six things when an employer monitors (Bărbulescu v. Romania,
  Grand Chamber, 5 September 2017, §121): whether the employee was told in advance, how far the
  monitoring goes and how many people see its results, whether there are legitimate reasons,
  whether a less intrusive means would do, what the consequences are for the employee, and which
  safeguards exist.

### 11.4 What national law adds for employers

Art. 88 lets a member state make its own rules for data at work. Those below bind the employer,
not the maker of the software, and they are why a customer will ask how the feature is turned
off. No option of the hub does it. The answer is the parameter of §7.

- **Germany.** The works council co-determines technical devices that are meant to monitor the
  behaviour or the performance of employees (§ 87(1) Nr. 6 BetrVG).
  - "Meant to" is read as objectively suitable. What the employer intends does not matter (BAG,
    13 December 2016, 1 ABR 7/15).
  - There is no threshold below which a device is too minor (BAG, 23 October 2018, 1 ABN 36/18,
    on attendance kept in a spreadsheet).
  - For Office 365 with Teams, the suitability was not even disputed. The court noted that an
    administrator can see when users were connected (BAG, 8 March 2022, 1 ABR 20/21).
  - My reading: the hub is such a device, because it records per person who is connected to
    which document. It was one before, since it attributes every change to a user. Presence
    adds the readers. Suitability is what counts, so this holds whether or not anybody calls
    `getPresence`. At a customer with a works council the hub is a matter for an agreement,
    which will want to say who may call the method, or that every client sends
    `presence=false`.
  - § 26 BDSG, the German rule on employee data, asks that the processing is necessary for the
    employment. The CJEU held that a national rule which only repeats that condition of the GDPR
    is to be disregarded (C-34/21, 30 March 2023, on the rule of Hesse). The data protection
    authority of Hesse reads § 26 as worded almost alike, so that private employers rely on
    Art. 6 directly.
- **France.** The works council (CSE) is informed and consulted before means that allow the
  activity of employees to be checked are introduced (Code du travail, L.2312-38). Nothing may be
  collected by a device that the employee was not told about (L.1222-4). The CNIL names three
  conditions, which are proportionality, consultation and information, and calls constant
  surveillance excessive.
  - A company was fined €40,000 for software that flagged inactivity and took screenshots, with
    no legal basis and no DPIA (CNIL, SAN-2024-021, December 2024).
  - In the Amazon France Logistique case (CNIL, SAN-2023-021, €32 million), the Conseil d'État
    held on 23 December 2025 that the idle-time indicators themselves were lawful on a legitimate
    interest. It upheld that keeping them for 31 days without distinction was not, and reduced
    the fine to €15 million (n° 492830).
- **Italy.** Tools that also allow workers to be monitored from a distance may serve only
  organisational, safety or asset-protection needs. They need an agreement with the unions or an
  authorisation, and the worker must be informed. Tools that the worker uses to do the work are
  exempt (Art. 4 of Law 300/1970).
  - The Garante asks that the metadata of work email be kept for a few days, indicatively not
    more than 21 (guidance of 6 June 2024).
  - It fined a regional administration €50,000 for keeping email metadata for 90 days and
    browsing logs for 12 months without an agreement and without a DPIA, although the logs were
    never used against anyone (29 April 2025, n. 243).
- **Austria and the Netherlands** require the consent of the works council for control measures
  that touch human dignity (§ 96(1) Z 3 ArbVG), and for facilities that are suited to observe
  presence, behaviour or performance (WOR Art. 27(1)(l), from a secondary source).
- **Not found:** a decision of an authority or a court that is about a presence or online status
  as such.

What was sanctioned in these cases is data that was kept, monitoring without a legal basis or an
assessment, and tools that the workers' representatives were not asked about. None is about a
state that is shown and then gone.

### 11.5 Is it wanted

- **In a document: yes.** It is the awareness feature that every collaborative editor has.
- **Beyond the document, products show it, and give the user a switch.**
  - Google's activity dashboard shows the editors of a file who viewed it and when. A user can
    turn off their view history, an administrator can turn the feature off, and Google says it
    is not meant for auditing.
  - Figma shows who is viewing a file and who viewed it before. A user can turn their view
    history off, and an organization cannot decide that for them.
  - Notion shows page owners who viewed a page, and a user can choose not to be recorded.
  - Slack shows an active or away dot to coworkers. A user can set it to away.
- **For managers, per person: no.** Microsoft made Productivity Score generally available on 29
  October 2020, with figures per user. After a week of public criticism it removed the user names
  on 1 December 2020. Since September 2021 the usage reports of Microsoft 365 show pseudonyms by
  default.

So presence among people who share a document is expected. Where a product widened it, the user
got a switch. Where it became a manager's view of single persons, it was taken back.

### 11.6 What follows for the API

**In the plan:**
1. **Always on.** Every server writes presence, and no option turns it off. Art. 25(2) asks
   that by default only what the purpose needs is processed, and an operator who never calls
   `getPresence` has no purpose for it.
   - What keeps it small: it is what every server holds in memory anyway, Redis holds a
     connection until the worker's first run that comes 60 s after its last heartbeat, and
     nothing but that cleanup reads it unless the operator writes the code.
   - What remains: a data protection officer or a works council can ask why the hub keeps it.
     The answer that the plan offers is that every client sends `presence=false` (§7).
2. **The current state and nothing else** (Art. 5(1)(c), (e)). The answer holds `userid`s per
   document: no time, no "since when", no "last seen", no number of connections. Redis holds
   the time of a connection's last heartbeat, and the worker drops the entry with its first
   run that comes 60 s after it. Per document Redis holds one stamp, of when a connection
   last came, went or was cleaned up, and not whose. The task in the org's queue names
   nobody.
3. **An anonymous connection is never listed.**
4. **One org per call.** There is no index by user, and no call that follows one person across
   documents or orgs.
5. **No events.** yhub pushes nothing and calls no webhook when a user comes or goes, and the
   index writes no log line. A history exists only if the caller builds one.
6. **JavaScript only.** No route exists that a browser or a third party could call. Whoever
   exposes the answer writes the gate, and is the one who knows the purpose.
7. **A connection can stay out** (§7). While presence followed awareness, nobody was listed
   whom the document did not show, and a client that cleared its state was out. Now every
   authenticated connection is listed unless it connects with `presence=false`. A user can
   object (Art. 21), and the products of §11.5 that show who views a file all have the
   switch. The parameter gives the application the means. Whether a user gets the switch is
   the application's decision, and yhub cannot see it.

**Recommended on top:**
- **Ask for the documents that the viewer may open.** A search result is filtered by permission
  already, so a read of its documents shows nobody a document they did not know. An answer for
  the whole org tells who works on which document, also on those of HR or of legal. Before it
  is shown to a user, it is filtered with `yhub.auth.filterAuthorizedDocuments`. Art. 25(2)
  asks that data is not open to an indefinite number of people by default.
- **When a REST endpoint follows:** a permission of its own at the org scope, and the filter is
  not optional there.
- **Names are not needed for statistics.** An operator who wants usage numbers should count, as
  Microsoft ended up doing. yhub offers no such call, and needs none for this request.

### 11.7 What the docs tell an operator

API.md gets a short note next to the method:
- yhub keeps who is connected to which document, in every deployment. The operator is the
  controller of that data, or processes it for one.
- Tell the users, and give them a way out: a client that connects with `presence=false` is
  not listed.
- An operator who has no use for presence has every client send `presence=false`.
- Where the users are employees: involve the works council, the CSE or the unions before the
  answer is used, and make a DPIA if it is used to oversee people.
- Show a user only the documents that user may open.
- Whoever stores the answers builds a history of who read what. That is a purpose of its own,
  with its own basis and its own retention.
- The same holds for what yhub logs already: one info line per websocket that connects or
  closes, with `userid`, document and IP address. How long those lines are kept is the
  operator's decision.

### 11.8 Sources

As read on 2026-12-09. The GDPR was read on a mirror, because EUR-Lex refused the tool.
- GDPR articles and recitals: `gdpr-info.eu/art-4-gdpr/` and the like for Art. 5, 6, 13, 21, 25,
  35, 88 and Recitals 26, 30, 78.
- EDPB Guidelines 4/2019 on Art. 25, v2.0:
  `edpb.europa.eu/system/files/documents/files/file1/edpb_guidelines_201904_dataprotection_by_design_and_by_default_v2.0_en.pdf`
- EDPB Guidelines 05/2020 on consent, v1.1:
  `edpb.europa.eu/system/files/documents/files/file1/edpb_guidelines_202005_consent_en.pdf`
- WP249, Opinion 2/2017 on data processing at work: `ec.europa.eu/newsroom/article29/items/610169`
- WP248 rev.01, guidelines on DPIAs: `ec.europa.eu/newsroom/article29/items/611236`
- DPIA lists: `cnil.fr/sites/default/files/atoms/files/liste-traitements-avec-aipd-requise-v2.pdf`,
  `datenschutzkonferenz-online.de/media/ah/20181017_ah_DSK_DSFA_Muss-Liste_Version_1.1_Deutsch.pdf`
- Germany: `gesetze-im-internet.de/betrvg/__87.html`, `gesetze-im-internet.de/bdsg_2018/__26.html`,
  `bundesarbeitsgericht.de/entscheidung/1-abr-7-15/`,
  `bundesarbeitsgericht.de/wp-content/uploads/2021/01/1-ABN-36-18.pdf`,
  `bundesarbeitsgericht.de/entscheidung/1-abr-20-21/`. C-34/21 from the court's press release
  54/23, not from the judgment: `curia.europa.eu/jcms/upload/docs/application/pdf/2023-03/cp230054en.pdf`.
  Hesse: `datenschutz.hessen.de/sites/datenschutz.hessen.de/files/2023-05/handreichung_beschaeftigtendatenschutz_eugh-urteil.pdf`
- France: `cnil.fr/fr/controle-de-lactivite-des-personnes-employees`,
  `code.travail.gouv.fr/code-du-travail/l2312-38`, `code.travail.gouv.fr/code-du-travail/l1222-4`,
  `cnil.fr/fr/node/166632` (SAN-2024-021),
  `conseil-etat.fr/fr/arianeweb/CE/decision/2025-12-23/492830`. The CNIL's own page on the Amazon
  decision is no longer online, so its date and amount come from press reports.
- Italy: `normattiva.it/uri-res/N2Ls?urn:nir:stato:legge:1970-05-20;300~art4`,
  `garanteprivacy.it/home/docweb/-/docweb-display/docweb/10026277`,
  `garanteprivacy.it/home/docweb/-/docweb-display/docweb/10134221`
- Austria: `ris.bka.gv.at/NormDokument.wxe?Abfrage=Bundesnormen&Gesetzesnummer=10008329&Paragraf=96`
- Bărbulescu v. Romania, no. 61496/08: `hudoc.echr.coe.int/eng?i=001-177082`
- Products: `support.google.com/docs/answer/7378739`,
  `help.figma.com/hc/en-us/articles/29638316371479-See-viewer-history-for-your-files`,
  `notion.com/help/page-analytics`,
  `slack.com/help/articles/201864558-Set-your-Slack-status-and-availability`,
  `microsoft.com/en-us/microsoft-365/blog/2020/12/01/our-commitment-to-privacy-in-microsoft-productivity-score/`,
  `techcommunity.microsoft.com/blog/microsoft_365blog/privacy-changes-to-microsoft-365-usage-analytics/2694137`

## 12. Steps

All of them are done, as planned unless a step says otherwise.

1. **`redis/keys.js`:** `encodePresenceKey(docRef)` and `encodePresenceDocsKey(org)`. The table
   at the top has the two keys.
2. **`redis/org-tasks.js`:** the task type `presence`. Its Lua to enqueue one,
   `luaEnqueuePresence`, next to `luaEnqueue`. `visit` hands out
   `{ type: 'presence', org, redisClock }` for such an entry. `size` counts the compact tasks.
3. **`redis/presence.js`,** new: it owns the two keys. It exports the scripts `writePresence`,
   `cleanPresence` and `completePresence` as `scripts`, and `encodeConnection`. Marked
   `@internal`:
   - `writePresence(stream, docRef, add, remove)`, which marks the org after a call that
     enqueued the task (§4),
   - `renewPresence(stream, connections)`, the heartbeat: one call per document,
   - `readPresence(stream, org, { docs, since })`, which also sends the reader's cleanup,
   - `checkPresence(stream, org, taskId)`, the worker's run.
4. **`stream.js`:** registers the scripts. `getPendingTasksSize()` counts the compact tasks
   only: a queue holds a presence task for as long as a websocket is open, so it reads the
   entries instead of `XLEN`.
5. **`types.js`:** `$task` is the union of the compact task and the presence task.
6. **`worker.js`:** `runTask` runs a `presence` task with `checkPresence`. `inflightKey` and the
   renewal of the leases take the org from either task. No event, no compute thread, no
   persistence. Its log lines are at debug (§5).
7. **`server.js`:** the server id, the parameter `presence` at the upgrade, the calls in `open`
   and `destroy`, and the heartbeat, which stops when the server is destroyed. Nothing was
   added to `bin/env-conf.js` or `.env.template`.
8. **`index.js`:** `yhub.getPresence`.
9. **`tests/presence.tests.js`** (§9.1). The tests move scores and stamps into the past instead
   of waiting. They run with `test:cluster` and `test:sentinel` like every other test.
   - Every other test that opens a websocket writes presence, and its org has a presence task
     until the worker emptied the index.
   - `taskEntries` and `pendingTasks` of `tests/utils.js` leave the presence task out, and
     `presenceTasks` lists it. No other test had to change.
10. **Docs:** API.md has the method, `presence=false` next to `gc` in the list of websocket
    parameters, and the notes of §11.7. DEPLOYMENT.md has:
    - the two keys, of which only the document's carries a TTL,
    - that presence is cleaned up by the workers, at the pace of `YHUB_WORKER_TASK_DEBOUNCE`,
    - that the workers are upgraded before the servers, and the order for going back to 0.12.0
      (§10.1).

    CHANGELOG.md has both under "Unreleased", and CLAUDE.md the module.
11. **Benchmarks:** presence is on in every run. `Cluster.pendingTasks()` counts the compact
    tasks, because `drain()` waits until it is 0 while clients are connected. §9.6 has the
    runs before and after.

Awareness, the agents and the REST handlers did not change.

## 13. Questions

No question is open. The answers are in "Decided" at the top, and what was not taken is in
§9.5 and §10.1.

## Appendix A. The prototype and the implementation

The scripts are in `src/redis/presence.js`: `writePresence`, `cleanPresence` and
`completePresence`, with the Lua of the stamp (`luaMark`). The Lua that enqueues the task is
`luaEnqueuePresence` in `src/redis/org-tasks.js`.

The numbers of §9 are those of a prototype of these scripts. Its JavaScript, its checks and its
measurements were throwaway and are not in the repository. The implementation differs from it
in three places:

| | Prototype | Implementation | Why |
|---|---|---|---|
| `writePresence`, a connection that comes back | A renewed connection is no change | It is one if the connection was not present anymore: two `ZCOUNT` around the `ZADD`s | A reader with a cursor that read the document during the stall is told (§4) |
| `writePresence`, its answer | Always 1 | 1 if it enqueued the org's task | The server marks the org only then, and also after a heartbeat that created the index again |
| `completePresence`, its order | Acknowledges, then computes what is old | Computes what is old before its first write | A script that fails halfway is not undone |

`cleanPresence` is the prototype's.
