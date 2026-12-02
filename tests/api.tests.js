import * as Y from '@y/y'
import * as t from 'lib0/testing'
import * as promise from 'lib0/promise'
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import * as utils from './utils.js'
import * as delta from 'lib0/delta'
import * as keys from '../src/redis/keys.js'
import { redisClockToMs } from '../src/redis/clock.js'
import * as array from 'lib0/array'
import * as math from 'lib0/math'
import * as fs from 'node:fs'
import * as prng from 'lib0/prng'
import * as buffer from 'lib0/buffer'
import * as awarenessProtocol from '@y/protocols/awareness'
import { WebSocket } from 'ws'

/**
 * @param {string} path
 */
const fetchYhubResponse = async path => {
  const response = await fetch(`http://${utils.yhubHost}${path}`)
  if (response.ok) {
    const data = await response.arrayBuffer()
    const decoder = decoding.createDecoder(new Uint8Array(data))
    return decoding.readAny(decoder)
  } else {
    throw new Error('Unexpected error reading from the api: ' + await response.text())
  }
}

/**
 * @param {string} path
 * @param {any} body
 */
const postYhubRequest = async (path, body) => {
  const encoder = encoding.createEncoder()
  encoding.writeAny(encoder, body)
  const response = await fetch(`http://${utils.yhubHost}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: encoding.toUint8Array(encoder)
  })
  const data = await response.arrayBuffer()
  const decoder = decoding.createDecoder(new Uint8Array(data))
  return decoding.readAny(decoder)
}

/**
 * @param {string} path
 * @param {any} body
 */
const patchYhubRequest = async (path, body) => {
  const encoder = encoding.createEncoder()
  encoding.writeAny(encoder, body)
  const response = await fetch(`http://${utils.yhubHost}${path}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: encoding.toUint8Array(encoder)
  })
  const data = await response.arrayBuffer()
  const decoder = decoding.createDecoder(new Uint8Array(data))
  return decoding.readAny(decoder)
}

/**
 * @param {t.TestCase} tc
 */
export const testChangesetRestApi = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = createWsClient()
  console.log('creating documents')
  ydoc.get().applyDelta(delta.create().insert('hello world').done()) // change time: 1
  await promise.wait(100)
  ydoc.get().applyDelta(delta.create().delete(6).retain(5).insert('!').done()) // change time: 2
  await promise.wait(100)
  ydoc.get().applyDelta(delta.create().insert('hi ').done()) // change time: 3
  await promise.wait(3000)
  // fetch timestamps
  console.log('finished creating documents - fetching activity')
  const activity = (await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false`)).activity
  console.log('received activity', activity)
  t.assert(activity.length === 3)
  {
    const changeset = await fetchYhubResponse(`/api/changeset/v1/${org}/${ydoc.guid}?from=${activity[1].from}&to=${activity[1].to}&ydoc=true&delta=true&attributions=true`)
    console.log(changeset)
    // `ydoc` is a single gc:false doc baked at `to`; apply to a gc:false doc to keep deleted content
    const ydocAtTo = new Y.Doc({ gc: false })
    Y.applyUpdate(ydocAtTo, changeset.ydoc)
    console.log('ydoc @ to: ', JSON.stringify(ydocAtTo.get().toDelta().toJSON()))
    console.log('delta: ', JSON.stringify(changeset.delta))
    // @ts-ignore
    t.assert(changeset.delta.children.map(c => c.insert).join('') === 'hello world!')
    // round-trip: rendering the returned ydoc with the returned attributions reproduces the server delta
    const clientDelta = ydocAtTo.get().toDelta({ renderer: Y.createAttributionsRenderer(Y.decodeContentMap(changeset.attributions)) }).toJSON()
    console.log('client delta: ', JSON.stringify(clientDelta))
    t.compare(clientDelta, changeset.delta)
  }
  { // rollback
    const rollbackResult = await postYhubRequest(`/api/rollback/v1/${org}/${ydoc.guid}`, { from: activity[1].from, to: activity[1].to }) // undo (delete "hello" & insert "!")
    console.log(rollbackResult)
    await promise.wait(3000)
    const { ydoc: xdoc } = await createWsClient({ waitForSync: true })
    const rollbackContent = xdoc.get().toDelta()
    console.log(rollbackContent.toJSON())
    t.compare(rollbackContent, delta.create().insert('hello hi world').done())
  }
}

/**
 * `/activity?ydoc=true` returns a single shared gc:false doc plus, per entry, a `renderedContent`
 * IdSet (and `attributions` when requested). Rendering each entry client-side with
 * `AttributionsRenderer` on the shared doc must reproduce the server-computed `delta`. Querying with
 * `from` set to the last change leaves the earlier delete unattributed, so it is garbage-collected
 * out of the shared doc — exercising the partial-gc path and its re-apply on the client.
 *
 * @param {t.TestCase} tc
 */
export const testActivityYdocRoundTrip = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = createWsClient()
  ydoc.get().applyDelta(delta.create().insert('hello world').done())
  await promise.wait(100)
  ydoc.get().applyDelta(delta.create().delete(6).retain(5).insert('!').done()) // -> 'world!'
  await promise.wait(100)
  ydoc.get().applyDelta(delta.create().insert('hi ').done()) // -> 'hi world!'
  await promise.wait(3000)
  const all = (await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false`)).activity
  t.assert(all.length === 3)
  // `from` alone keeps everything at or after it (the window once collapsed to `[from, from]`),
  // and a `to` below `from` is lifted to it
  t.assert((await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false&from=${all[1].from}`)).activity.length === 2)
  t.assert((await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false&from=${all[1].from}&to=1`)).activity.length === 1)
  // bounds are validated as uints by the query validator - never a requirement error (500)
  for (const path of [`/api/activity/v1/${org}/${ydoc.guid}?from=1.5`, `/api/activity/v1/${org}/${ydoc.guid}?to=-1`, `/api/changeset/v1/${org}/${ydoc.guid}?from=1.5`]) {
    const bad = await fetch(`http://${utils.yhubHost}${path}`, { headers: { accept: 'application/json' } })
    t.assert(bad.status === 400 && (await bad.json()).code === 'invalid-query', `${path} is a 400`)
  }
  const res = await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false&from=${all[2].from}&ydoc=true&delta=true&attributions=true`)
  t.assert(res.ydoc != null && Array.isArray(res.activity) && res.activity.length === 1, 'ydoc=true wraps { ydoc, activity }')
  const shared = new Y.Doc({ gc: false })
  Y.applyUpdate(shared, res.ydoc)
  const root = shared.share.keys().next().value || ''
  // alive content survives the gc + re-apply (would break if gc'ing the unattributed delete detached 'world')
  const aliveDelta = /** @type {any} */ (shared.get(root).toDelta().toJSON())
  t.assert(aliveDelta.children.map(/** @param {any} c */ c => c.insert).join('') === 'hi world!', 'alive content survives gc + re-apply')
  res.activity.forEach((/** @type {any} */ act) => {
    t.assert(act.renderedContent != null && act.attributions != null, 'entry carries renderedContent + attributions')
    const clientDelta = shared.get(root).toDeltaDeep({ renderer: Y.createAttributionsRenderer(Y.decodeContentMap(act.attributions), { renderedContent: Y.decodeIdSet(act.renderedContent) }) }).toJSON()
    t.compare(clientDelta, act.delta, 'client render matches server delta')
  })
}

/**
 * `groupExclude` exempts the listed userids from grouping: their consecutive edits stay
 * individual entries while grouping stays on for everyone else.
 *
 * @param {t.TestCase} tc
 */
export const testActivityGroupExclude = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = await createWsClient({ waitForSync: true })
  ydoc.get().applyDelta(delta.create().insert('hello').done())
  await promise.wait(100)
  ydoc.get().applyDelta(delta.create().insert('world').done())
  await promise.wait(3000)
  // the two edits land < groupMaxGap apart, so default grouping merges them
  t.assert((await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=true`)).activity.length === 1)
  const excluded = (await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=true&groupExclude=user1`)).activity
  t.assert(excluded.length === 2 && excluded.every((/** @type {any} */ a) => a.by === 'user1'), "the exempt user's edits stay individual entries")
  // excluding someone else leaves grouping untouched
  t.assert((await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=true&groupExclude=agent-1,agent-2`)).activity.length === 1)
}

/**
 * `groupByUser=false` reports the entry's authors as an array - always, even for the single user
 * this hub authenticates. Cross-author merging is covered in computeWorker.tests.js, where a
 * contentmap can carry more than one author.
 *
 * @param {t.TestCase} tc
 */
export const testActivityGroupByUser = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = await createWsClient({ waitForSync: true })
  ydoc.get().applyDelta(delta.create().insert('hello').done())
  await promise.wait(3000)
  // the default is unchanged: a scalar author
  t.compare((await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}`)).activity.map((/** @type {any} */ a) => a.by), ['user1'])
  t.compare((await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?groupByUser=false`)).activity.map((/** @type {any} */ a) => a.by), [['user1']])
}

/**
 * Pruning permanently compacts churned history: content that was both inserted and deleted within
 * the requested range is destroyed, so it no longer shows up in the activity API. Fresh insertions
 * (never deleted) and the visible document content are untouched.
 *
 * @param {t.TestCase} tc
 */
export const testPruneHistory = async tc => {
  const { org, yhub, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = createWsClient()
  ydoc.get().applyDelta(delta.create().insert('hello world').done()) // 'hello ' is churn, 'world' survives
  await promise.wait(100)
  ydoc.get().applyDelta(delta.create().delete(6).done()) // delete 'hello ' -> 'world'
  await promise.wait(100)
  ydoc.get().applyDelta(delta.create().insert('hi ').done()) // fresh insertion -> 'hi world'
  await utils.waitTasksProcessed(yhub)
  // before pruning: insert('hello world'), delete('hello '), insert('hi ') => 3 activity events
  const before = (await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false`)).activity
  console.log('activity before prune', before)
  t.assert(before.length === 3)
  const from = Math.min(...before.map((/** @type {{ from: number }} */ a) => a.from))
  const to = Math.max(...before.map((/** @type {{ to: number }} */ a) => a.to))
  // prune content inserted AND deleted within [from, to] -> the churned 'hello '
  const pruneResult = await postYhubRequest(`/api/prune/v1/${org}/${ydoc.guid}`, { from, to })
  t.assert(pruneResult.success === true)
  await utils.waitTasksProcessed(yhub)
  // after pruning: the delete event for 'hello ' is gone (its insert+delete churn pruned) => 2 events
  const after = (await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false`)).activity
  console.log('activity after prune', after)
  t.assert(after.length === 2, 'pruning removes the churned insert+delete from history')
  // the visible document is unchanged by pruning
  const { ydoc: reloaded } = await createWsClient({ waitForSync: true })
  t.compare(reloaded.get().toDelta(), delta.create(delta.$deltaAny).insert('hi world'))
}

/**
 * Pruning with no filter is rejected.
 *
 * @param {t.TestCase} tc
 */
export const testPruneHistoryRequiresFilter = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = createWsClient()
  ydoc.get().applyDelta(delta.create().insert('content').done())
  await promise.wait(100)
  const emptyPrune = await postYhubRequest(`/api/prune/v1/${org}/${ydoc.guid}`, {})
  t.assert(emptyPrune.code === 'missing-filter', 'prune without filters should return an error')
}

/**
 *
 * This example shows how to retrieve all attributes for all insertions using the changeset api.
 * Note, that you must retrieve the most up-to-date changeset whenever you want to render a ydoc,
 * otherwise, some attributions might be missing.
 *
 * @param {t.TestCase} tc
 */
export const testAttributeInsertedContent = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = createWsClient()
  console.log('creating documents')
  const ytype = ydoc.get()
  ytype.applyDelta(delta.create().insert('hello world').setAttr('a', 42).setAttr('b', '42').done())
  ytype.applyDelta(delta.create().delete(6).deleteAttr('b').done())
  await promise.wait(500)
  // @todo this is not ideal. this requests *all attributions ever created*!
  /**
   * @type {{ attributions: Uint8Array }}
   */
  const response = await fetchYhubResponse(`/api/changeset/v1/${org}/${ydoc.guid}?attributions=true`)
  const attributions = Y.decodeContentMap(response.attributions)
  // render all inserts (extracting deletions from the equation so they stay properly deleted)
  console.log({ attributions })
  const deltaWithAttributedInserts = ytype.toDelta({ renderer: new Y.AttributionsRenderer({ inserts: Y.diffIdMap(attributions.inserts, attributions.deletes), deletes: Y.createIdMap() }) })

  console.log({
    attrResult: JSON.stringify(deltaWithAttributedInserts.toJSON())
    // => {"type":"delta","attrs":{"a":{"type":"insert","value":42,"attribution":{"insert":["user1"],"insertAt":1776717007942}}},"children":[{"type":"insert","insert":"world","attribution":{"insert":["user1"],"insertAt":1776717007942}}]}
  })
  // ensure that we actually have the attribution property
  t.assert((delta.$textOp.cast(deltaWithAttributedInserts.children.start).attribution?.insert?.length || 0) > 0)
  t.assert((delta.$setAttrOp.cast(deltaWithAttributedInserts.attrs.a).attribution?.insert?.length || 0) > 0)
  t.assert(deltaWithAttributedInserts.childCnt === 5)
}

/**
 * @param {t.TestCase} tc
 */
export const testUpdateApiMessages = async tc => {
  const { createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = await createWsClient({ waitForSync: true })
  ydoc.get().setAttr('key1', 'val1')
  ydoc.get().setAttr('key2', 'val2')
  const { ydoc: loadedDoc } = await createWsClient({ waitForSync: true })
  t.compare(loadedDoc.get().getAttr('key1'), 'val1')
  t.compare(loadedDoc.get().getAttr('key2'), 'val2')
}

/**
 * @param {t.TestCase} tc
 */
export const testWorker = async tc => {
  const { yhub, createWsClient, org } = await utils.createTestCase(tc)
  const { ydoc, provider } = await createWsClient({ waitForSync: true, syncAwareness: false })
  ydoc.get().setAttr('key1', 'val1')
  ydoc.get().setAttr('key2', 'val2')
  await promise.wait(1000)
  t.info('created doc')
  provider.destroy()
  ydoc.destroy()
  const streamName = utils.streamKey({ org, docid: ydoc.guid, branch: 'main' })
  console.info('waiting for stream to be deleted', { streamName })
  await promise.untilAsync(async () => ((await yhub.stream.redis.exists(streamName)) === 1), yhub.conf.redis.minMessageLifetime * 9)
  t.info('stream deleted')
  const { ydoc: loadedDoc } = await createWsClient({ waitForSync: true, syncAwareness: false })
  t.assert(loadedDoc.get().getAttr('key1') === 'val1')
  t.assert(loadedDoc.get().getAttr('key2') === 'val2')
  let workertasksEmpty = false
  t.info('waiting for tasks to be empty')
  while (!workertasksEmpty) {
    workertasksEmpty = (await utils.taskEntries()).length === 0
  }
}

/**
 * @param {t.TestCase} tc
 */
export const testYdocRestApi = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  // Create initial document via websocket
  const { ydoc: initialDoc, provider } = await createWsClient({ waitForSync: true })
  initialDoc.get().applyDelta(delta.create().insert('initial content').done())
  await promise.wait(100)
  provider.destroy()

  // Retrieve the document via GET
  const getResponse = await fetchYhubResponse(`/api/ydoc/v1/${org}/${initialDoc.guid}`)
  t.assert(getResponse.doc instanceof Uint8Array, 'GET response should contain doc as Uint8Array')

  // Apply remote state to a local document and make changes
  const localDoc = new Y.Doc()
  Y.applyUpdate(localDoc, getResponse.doc)
  t.compare(localDoc.get().toDelta(), delta.create().insert('initial content').done(), 'Local doc should have initial content')

  // Make local changes
  localDoc.get().applyDelta(delta.create().retain(8).insert('new ').done())
  const update = Y.encodeStateAsUpdate(localDoc)

  // Send update via PATCH
  const patchResponse = await patchYhubRequest(`/api/ydoc/v1/${org}/${initialDoc.guid}`, { update })
  t.assert(patchResponse.success === true, 'PATCH should return success')

  // Wait for changes to propagate and verify via websocket
  await promise.wait(500)
  const { ydoc: verifyDoc } = await createWsClient({ docid: initialDoc.guid.split('-').pop(), waitForSync: true })
  t.compare(verifyDoc.get().toDelta(), delta.create(delta.$deltaAny).insert('initial new content'), 'Document should have updated content')
}

/**
 * @param {t.TestCase} tc
 */
export const testCustomAttributionsRollback = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  // Create initial document via websocket
  const { ydoc: initialDoc, provider } = await createWsClient({ waitForSync: true })
  initialDoc.get().applyDelta(delta.create().insert('hello world').done())
  await promise.wait(100)
  provider.destroy()

  // Fetch doc state, apply change 1 with custom attribution source=import
  const get1 = await fetchYhubResponse(`/api/ydoc/v1/${org}/${initialDoc.guid}`)
  const doc1 = new Y.Doc()
  Y.applyUpdate(doc1, get1.doc)
  doc1.get().applyDelta(delta.create().retain(5).insert(' beautiful').done())
  const patchRes1 = await patchYhubRequest(`/api/ydoc/v1/${org}/${initialDoc.guid}`, {
    update: Y.encodeStateAsUpdate(doc1),
    customAttributions: [{ k: 'source', v: 'userA' }]
  })
  t.assert(patchRes1.success === true)
  await promise.wait(500)

  // Fetch doc state, apply change 2 with custom attribution source=manual
  const get2 = await fetchYhubResponse(`/api/ydoc/v1/${org}/${initialDoc.guid}`)
  const doc2 = new Y.Doc()
  Y.applyUpdate(doc2, get2.doc)
  // doc should now be "hello beautiful world"
  console.log('should be "hello beautiful world"', doc2.get().toDelta().toJSON())
  t.compare(doc2.get().toDelta(), delta.create(delta.$deltaAny).insert('hello beautiful world'))
  doc2.get().applyDelta(delta.create().insert('hey ').done())
  const patchRes2 = await patchYhubRequest(`/api/ydoc/v1/${org}/${initialDoc.guid}`, {
    update: Y.encodeStateAsUpdate(doc2),
    customAttributions: [{ k: 'source', v: 'userB' }]
  })
  t.assert(patchRes2.success === true)
  await promise.wait(500)

  // Verify current state: "hey hello beautiful world"
  const { ydoc: beforeRollback } = await createWsClient({ waitForSync: true })
  t.compare(beforeRollback.get().toDelta(), delta.create(delta.$deltaAny).insert('hey hello beautiful world'))

  // Rollback without any filter should return an error
  const emptyRollback = await postYhubRequest(`/api/rollback/v1/${org}/${initialDoc.guid}`, {})
  t.assert(emptyRollback.code === 'missing-filter', 'Rollback without filters should return an error')

  // Rollback only changes with source=userA
  const rollbackResult = await postYhubRequest(`/api/rollback/v1/${org}/${initialDoc.guid}`, {
    withCustomAttributions: [{ k: 'source', v: 'userA' }]
  })
  t.assert(rollbackResult.success === true)
  await promise.wait(3000)

  // Verify: " beautiful" should be undone, "hey " should remain
  const { ydoc: afterRollback } = await createWsClient({ waitForSync: true })
  console.log('after rollback json', afterRollback.get().toDelta().toJSON())
  t.compare(afterRollback.get().toDelta(), delta.create(delta.$deltaAny).insert('hey hello world'))

  // Verify activity API filtering by custom attributions
  /**
   * @type {Array<any>}
   */
  const activityUserA = (await fetchYhubResponse(`/api/activity/v1/${org}/${initialDoc.guid}?group=false&withCustomAttributions=source:userA&delta=true&customAttributions=true&delta=true`)).activity
  console.log('activity', JSON.stringify(activityUserA))
  t.assert(activityUserA.length === 1)
  activityUserA.forEach(act => {
    t.compare(act.customAttributions, [{ k: 'source', v: 'userA' }])
  })
  t.compare(activityUserA[0].delta.children[1].insert, ' beautiful')
}

const logMemoryUsed = (prefix = '') => {
  const heapUsed = process.memoryUsage().heapUsed
  console.log(`${prefix.length === 0 ? '' : `[${prefix}] `}Heap used: ${(heapUsed / 1024 / 1024).toFixed(2)} MB`)
  return heapUsed
}

const ydocBinLarge = (() => {
  const ydoc = new Y.Doc()
  for (let i = 0; i < 10_000; i++) {
    ydoc.get('attrs').setAttr('' + i, i)
  }
  return Y.encodeStateAsUpdate(ydoc)
})()

console.log('size of large doc', ydocBinLarge.byteLength)

/**
 * @param {t.TestCase} tc
 */
export const testManyDistinctConnectionsMemoryDebug = async tc => {
  const Iterations = 5
  const NDocs = 100
  const gc = global.gc
  t.skip(gc == null)
  t.assert(gc)
  const { createWsClient, yhub } = await utils.createTestCase(tc)
  const beforeTaskConcurrency = yhub.conf.worker.taskConcurrency
  yhub.conf.worker.taskConcurrency = 500
  gc()
  let maxMemory = 0
  const beforeMemory = logMemoryUsed('before memory')
  try {
    for (let currIteration = 0; currIteration < Iterations; currIteration++) {
      t.info('starting iteration #' + currIteration)
      await t.measureTimeAsync(`time to sync ${NDocs} docs`, async () => {
        await promise.all(array.unfold(NDocs, async (i) => {
          const r = await createWsClient({ waitForSync: true, syncAwareness: false, docid: 'doc-' + i })
          Y.applyUpdate(r.ydoc, ydocBinLarge)
          r.ydoc.get().insert(0, [prng.utf16String(tc.prng)])
          return r
        }))
        await t.measureTimeAsync('time to pull last doc', async () => {
          const docBase = createWsClient({ syncAwareness: false, docid: 'doc-' + (NDocs - 1) })
          await promise.untilAsync(async () => {
            // console.log('inserted elems', docBase.ydoc.get().length, docBase.ydoc.get().toJSON())
            return docBase.ydoc.get().length === currIteration + 1
          })
        })
      })
      const afterMemory = logMemoryUsed('after updates memory')
      maxMemory = math.max(maxMemory, afterMemory)
      utils.cleanPreviousClients()
      await promise.wait(100)
      gc()
      logMemoryUsed('cleaning up memory - iteration #' + currIteration)
    }
    await promise.wait(yhub.conf.redis.minMessageLifetime)
    await t.measureTimeAsync('time to process all tasks', async () => {
      await utils.waitTasksProcessed(yhub)
    })
    gc()
    const cleanedUpMemory = logMemoryUsed('cleaned up memory')
    console.log({ maxMemory: maxMemory / 1000 / 1000, beforeMemory: beforeMemory / 1000 / 1000, cleanedUpMemory: cleanedUpMemory / 1000 / 1000, diff: (cleanedUpMemory - beforeMemory) / 1000 / 1000 })
    const heapSizeIncrease = cleanedUpMemory - beforeMemory
    t.assert(heapSizeIncrease < (maxMemory - beforeMemory) * 0.2) // memory increased by max 20%
  } finally {
    yhub.conf.worker.taskConcurrency = beforeTaskConcurrency
  }
}

/**
 * @param {t.TestCase} tc
 */
export const testLargeDoc = async tc => {
  const { createWsClient, yhub, org } = await utils.createTestCase(tc)
  const prevMinMessageLifletime = yhub.conf.redis.minMessageLifetime
  yhub.conf.redis.minMessageLifetime = 1000_000
  const docid = 'large-doc'
  let docidFull = docid
  try {
    {
      const c1 = await createWsClient({ waitForSync: true, syncAwareness: true, docid })
      docidFull = c1.ydoc.guid
      const largeDocPath = new URL('../large.test.ydoc', import.meta.url)
      let largeDocBin
      if (fs.existsSync(largeDocPath)) {
        largeDocBin = new Uint8Array(fs.readFileSync(largeDocPath))
      } else {
        const tmpDoc = new Y.Doc()
        for (let i = 0; i < 1000_000; i++) {
          tmpDoc.get().insert(0, [{ i, somestring: prng.word(tc.prng, 30) }])
        }
        largeDocBin = Y.encodeStateAsUpdate(tmpDoc)
        tmpDoc.destroy()
      }
      console.log(`binary encoded ydoc size: ${largeDocBin.byteLength}`)
      t.measureTime('loading large doc to memory', () => {
        const beforeMemory = logMemoryUsed('before loading large ydoc')
        Y.applyUpdate(c1.ydoc, largeDocBin)
        const afterMem = logMemoryUsed('after loading large ydoc')
        console.info('memory used for large doc: ', (afterMem - beforeMemory) / 1000 / 1000, 'mb')
      })
      await t.measureTimeAsync('sync e2e with remote client', async () => {
        const c2 = await createWsClient({ waitForSync: true, syncAwareness: true, docid })
        t.info('waiting for sync with other client')
        await promise.until(360_000, () => c2.ydoc.store.clients.size > 0)
        c2.ydoc.store.clients.forEach((c, clientid) => {
          console.log('c2 client len', { len: c.length, clientid })
        })
        console.log('c2 url', c2.provider.url)
        t.assert(c2.ydoc.store.clients.size > 0)
      })
      logMemoryUsed('synced e2e two large ydocs')
    }
    utils.cleanPreviousClients()
    await promise.wait(1000)
    await t.measureTimeAsync('fetching /activity from test api', async () => {
      const activity = (await fetchYhubResponse(`/api/activity/v1/${org}/${docidFull}?group=true`)).activity
      logMemoryUsed('fetched activity')
      console.log({ activity })
      t.assert(activity.length > 0)
    })
  } finally {
    yhub.conf.redis.minMessageLifetime = prevMinMessageLifletime
  }
}

/**
 * Test that the activity API `contentIds` parameter correctly filters to a specific YType attribute.
 *
 * We make two separate attribute changes on the same YType ('someattr' and 'otherattr'), then
 * verify that passing the ContentIds of the 'someattr' update returns only the activity entry
 * for that attribute.
 *
 * ContentIds for a specific attribute are built by traversing the linked list stored in
 * `ytype._map.get(attrName)` — each item's `.left` pointer points to its previous version.
 * Here we capture the update at write time and derive the ContentIds from it.
 *
 * @param {t.TestCase} tc
 */
export const testActivityContentIdsFilter = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  // synced before the first write: on an unsynced provider both writes below are flushed
  // together once the connection is up, land ~1ms apart on the stream, and the assertion on
  // `allActivity[0]` being the `someattr` change becomes a coin flip
  const { ydoc } = await createWsClient({ waitForSync: true })
  const ytype = ydoc.get('map')
  // change an attribute
  ytype.setAttr('someattr', 'hello')
  await promise.wait(100)
  // Write a second, independent attribute – this change must NOT appear in the filtered result
  ytype.setAttr('otherattr', 'world')
  await promise.wait(300)
  // Reconnect and inspect the 'someattr' linked list on the synced doc.
  // _map.get(key) returns the current Item; item.left traverses to previous versions.
  const { ydoc: syncedDoc } = await createWsClient({ waitForSync: true })
  const syncedYtype = syncedDoc.get('map')
  /**
   * @param {Y.Node} ytype
   * @param {string} key
   */
  const getAttributeHistory = async (ytype, key) => {
    const idset = Y.createIdSet()
    let item = ytype._map.get(key) ?? null
    while (item !== null) {
      idset.add(item.id.client, item.id.clock, item.length)
      item = item.left
    }
    const contentIdsParam = encodeURIComponent(buffer.toBase64(Y.encodeContentIds(Y.createContentIds(idset, idset))))
    return (await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false&contentIds=${contentIdsParam}&delta=true`)).activity
  }
  // Without filter: both attribute changes should appear
  const allActivity = (await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false`)).activity
  t.assert(allActivity.length === 2, 'expected 2 activity entries without contentIds filter')
  console.log({ allActivity })
  // Encode ContentIds derived from the captured 'someattr' update
  const filteredActivity = await getAttributeHistory(syncedYtype, 'someattr')
  console.log({ filteredActivity: JSON.stringify(filteredActivity) })
  t.assert(filteredActivity.length === 1, 'expected 1 activity entry when filtering by someattr contentIds')
  t.assert(filteredActivity[0].from === allActivity[0].from, 'filtered entry should match the someattr change timestamp')
}

/**
 * Quarantine moves the live stream into a qid-suffixed key and leaves a NOP entry in the
 * live stream so a subsequent write doesn't enqueue a second compact task. Unquarantine
 * re-injects the messages back into the live stream and deletes the quarantine.
 *
 * @param {t.TestCase} tc
 */
export const testQuarantineRoundtrip = async tc => {
  const { yhub, defaultDocRef } = await utils.createTestCase(tc)
  const s = yhub.stream
  const liveKey = utils.streamKey(defaultDocRef)
  const taskCount = async () => (await utils.taskEntries()).length

  // seed the live stream directly (bypass the server) - with updates, an unquarantine drops auth checks
  await s.addMessage(defaultDocRef, utils.createUpdateMessage('a'))
  await s.addMessage(defaultDocRef, utils.createUpdateMessage('b'))
  t.assert(await s.redis.exists(liveKey) === 1, 'live stream exists after seeding')
  t.assert(await s.redis.xLen(liveKey) === 2, 'live stream has 2 messages')
  const workerTasksBefore = await taskCount()
  t.assert(workerTasksBefore >= 1, 'seed produced at least one pending compact task')

  // quarantine: live moves to a quarantine key, NOP keeps live non-empty
  const qid = await s.quarantine(defaultDocRef)
  t.assert(qid != null, 'quarantine returns a qid')
  const qKey = utils.quarantineKey(defaultDocRef, /** @type {string} */ (qid))
  t.assert(await s.redis.exists(liveKey) === 1, 'live key still present after quarantine (NOP)')
  t.assert(await s.redis.xLen(liveKey) === 1, 'live stream holds a single NOP entry')
  t.assert(await s.redis.exists(qKey) === 1, 'quarantine key created')
  t.assert(await s.redis.xLen(qKey) === 2, 'quarantined stream has the 2 messages')

  // quarantine of a truly absent live stream is a no-op
  const emptyDocRef = { org: defaultDocRef.org, docid: defaultDocRef.docid + '-empty', branch: 'main' }
  t.assert(await s.quarantine(emptyDocRef) === null, 'quarantine no-op when live stream absent')
  t.assert(await s.redis.exists(utils.streamKey(emptyDocRef)) === 0, 'empty document did not get an orphan NOP')

  // listing quarantines
  t.compare(await s.getQuarantineStreams(defaultDocRef), [qid], 'getQuarantineStreams returns only this qid')

  // a fresh write after quarantine must NOT enqueue a second compact task, because the NOP
  // keeps the live key non-empty (addMessage's EXISTS check returns 1)
  await s.addMessage(defaultDocRef, utils.nopMessage)
  t.assert(await s.redis.xLen(liveKey) === 2, 'live stream now holds NOP + fresh message')
  t.assert(await taskCount() === workerTasksBefore, 'no additional compact task enqueued after quarantine + write')

  // unquarantine: messages move back to live, quarantine key deleted
  const moved = await s.unquarantine(defaultDocRef, /** @type {string} */ (qid))
  t.assert(moved === 2, 'unquarantine re-injected 2 messages')
  t.assert(await s.redis.exists(qKey) === 0, 'quarantine key gone')
  t.assert(await s.redis.xLen(liveKey) === 4, 'live stream holds NOP + fresh + 2 re-injected')
  t.assert(await taskCount() === workerTasksBefore, 'unquarantine did not enqueue an extra compact task')
  t.compare(await s.getQuarantineStreams(defaultDocRef), [], 'no quarantines remain')

  // unquarantine of an unknown qid is a no-op
  t.assert(await s.unquarantine(defaultDocRef, 'does-not-exist') === 0, 'unquarantine no-op on unknown qid')

  // let the worker drain the live stream
  await utils.waitTasksProcessed(yhub)
}

/**
 * With sentinels the redis client sends a transaction again when its connection drops before the
 * answer. A quarantine that runs twice keeps the quarantined stream.
 *
 * @param {t.TestCase} tc
 */
export const testQuarantineSentTwice = async tc => {
  const { yhub, defaultDocRef } = await utils.createTestCase(tc)
  const s = yhub.stream
  await s.addMessage(defaultDocRef, utils.createUpdateMessage('a'))
  await s.addMessage(defaultDocRef, utils.createUpdateMessage('b'))
  const redis = /** @type {any} */ (s.redis)
  // every transaction of the client is sent twice
  redis.multi = () => {
    const tx = Object.getPrototypeOf(redis).multi.call(redis)
    const exec = tx.exec
    tx.exec = async () => {
      await exec.call(tx)
      return exec.call(tx)
    }
    return tx
  }
  const qid = await s.quarantine(defaultDocRef).finally(() => { delete redis.multi })
  t.assert(await s.redis.xLen(utils.quarantineKey(defaultDocRef, /** @type {string} */ (qid))) === 2, 'the quarantined stream holds its 2 messages')
  t.assert(await s.redis.xLen(utils.streamKey(defaultDocRef)) === 2, 'the second run only added a second NOP')
  t.assert(await s.deleteQuarantineStreams(defaultDocRef) === 1)
  await utils.waitTasksProcessed(yhub)
}

/**
 * Disabling compaction removes the document's compact task from the worker queue and parks the
 * docRef in the disabled set; while disabled, writes don't enqueue new compact tasks. Enabling moves the
 * task back into the queue.
 *
 * @param {t.TestCase} tc
 */
export const testDisableCompactionRoundtrip = async tc => {
  const { yhub, defaultDocRef } = await utils.createTestCase(tc)
  const s = yhub.stream
  const liveKey = utils.streamKey(defaultDocRef)
  const taskCount = async () => (await utils.taskEntries()).length

  // seed the live stream directly (bypass the server)
  await s.addMessage(defaultDocRef, utils.nopMessage)
  const workerTasksBefore = await taskCount()
  t.assert(workerTasksBefore >= 1, 'seed produced at least one pending compact task')

  // disable: task removed from worker queue, docRef listed as disabled
  await s.disableCompaction(defaultDocRef)
  t.assert(await taskCount() === workerTasksBefore - 1, 'compact task removed from worker queue')
  t.compare(await s.getDisabledCompactionDocRefs(), [defaultDocRef], 'docRef listed as disabled')

  // writes while disabled don't enqueue a compact task
  await s.addMessage(defaultDocRef, utils.nopMessage)
  t.assert(await taskCount() === workerTasksBefore - 1, 'no compact task enqueued while disabled')

  // the addMessage guard also holds when the disabled document's stream doesn't exist yet
  const freshDocRef = { org: defaultDocRef.org, docid: defaultDocRef.docid + '-fresh', branch: 'main' }
  await s.disableCompaction(freshDocRef)
  await s.addMessage(freshDocRef, utils.nopMessage)
  t.assert(await s.redis.exists(utils.streamKey(freshDocRef)) === 1, 'fresh stream created')
  t.assert(await taskCount() === workerTasksBefore - 1, 'no compact task enqueued for fresh disabled document')

  // enable: tasks re-enqueued, disabled set empty
  await s.enableCompaction(defaultDocRef)
  await s.enableCompaction(freshDocRef)
  t.assert(await taskCount() === workerTasksBefore + 1, 'compact tasks re-enqueued for both documents')
  t.compare(await s.getDisabledCompactionDocRefs(), [], 'no docRefs remain disabled')

  // enable on a never-disabled docRef is a no-op
  await s.enableCompaction(defaultDocRef)
  t.assert(await taskCount() === workerTasksBefore + 1, 'enable on enabled docRef did not enqueue an extra task')
  t.assert(await s.redis.exists(liveKey) === 1, 'live stream still present')

  // let the worker drain both streams
  await utils.waitTasksProcessed(yhub)
}

/**
 * A worker whose task was reclaimed (it ran longer than taskDebounce) completes late: its
 * trimMessages call must be a no-op. If it trimmed/deleted the stream, the key could vanish while
 * the successor task is still pending, and the next write would enqueue a second compact task —
 * spawning a concurrent task chain for the same document.
 *
 * @param {t.TestCase} tc
 */
export const testTrimMessagesLateWorker = async tc => {
  const { yhub, defaultDocRef } = await utils.createTestCase(tc)
  const s = yhub.stream
  const liveKey = utils.streamKey(defaultDocRef)

  // seed the live stream directly (bypass the server)
  await s.addMessage(defaultDocRef, utils.nopMessage)
  const taskid = /** @type {string} */ (await utils.findTask(defaultDocRef))
  t.assert(taskid != null, 'seed produced a pending compact task')
  const lastClock = array.last(await utils.streamEntries(defaultDocRef)).id

  // first completion (the worker that reclaimed the task): acks + re-enqueues a successor task
  await s.trimMessages(defaultDocRef, lastClock, 100000, taskid)
  t.assert(await s.redis.xLen(liveKey) === 1, 'young message survived the trim')
  const successorTasks = await utils.taskEntries()
  t.assert(successorTasks.length === 1 && successorTasks[0].id !== taskid, 'task acked and successor enqueued')

  // late completion (the original long-running worker, same taskid): must not touch the stream
  await s.trimMessages(defaultDocRef, lastClock, 0, taskid)
  t.assert(await s.redis.exists(liveKey) === 1, 'late trim did not delete the stream key')
  t.assert(await s.redis.xLen(liveKey) === 1, 'late trim did not trim the stream')
  t.assert((await utils.taskEntries()).length === 1, 'late trim did not enqueue another task')

  // a write must not spawn a second task chain
  await s.addMessage(defaultDocRef, utils.nopMessage)
  t.assert((await utils.taskEntries()).length === 1, 'no duplicate compact task after write')

  // let the worker drain the live stream
  await utils.waitTasksProcessed(yhub)
}

/**
 * @param {t.TestCase} tc
 */
export const testWorkerTasksCleanup = async tc => {
  const { yhub, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = await createWsClient({ waitForSync: true, syncAwareness: false })
  ydoc.get().setAttr('key1', 'val1')
  await promise.wait(100)
  const pendingTasks = (await utils.taskEntries()).length
  t.assert(pendingTasks > 0, 'expected pending tasks after writing to doc')
  await utils.waitTasksProcessed(yhub)
  const remainingTasks = (await utils.taskEntries()).length
  t.assert(remainingTasks === 0, 'expected all tasks to be processed')
}

/**
 * Build a raw awareness wire update for a single entry. Mirrors the encoding
 * `encodeAwarenessUpdate` produces for one client, so we can drive the PATCH
 * endpoint without spinning up an Awareness instance.
 *
 * @param {number} clientid
 * @param {number} clock
 * @param {any} state
 */
const encodeOneEntry = (clientid, clock, state) => encoding.encode(encoder => {
  encoding.writeVarUint(encoder, 1)
  encoding.writeVarUint(encoder, clientid)
  encoding.writeVarUint(encoder, clock)
  encoding.writeVarString(encoder, JSON.stringify(state))
})

/**
 * PATCH with only an `awareness` field (no `update`) distributes the awareness
 * state to connected WS clients. A follow-up PATCH carrying a state=null entry
 * removes the client from `states` while preserving the bumped clock in `meta`.
 *
 * @param {t.TestCase} tc
 */
export const testPatchAwarenessOnly = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc, provider } = await createWsClient({ waitForSync: true })
  const fakeClientid = 0xfeed

  const presentRes = await patchYhubRequest(`/api/ydoc/v1/${org}/${ydoc.guid}`, {
    awareness: encodeOneEntry(fakeClientid, 1, { user: 'alice' })
  })
  t.assert(presentRes.success === true, 'awareness-only PATCH succeeded')
  await promise.wait(200)
  t.compare(provider.awareness.states.get(fakeClientid), { user: 'alice', userid: 'user1' }, 'stamped with the userid of the request')

  const disconnectRes = await patchYhubRequest(`/api/ydoc/v1/${org}/${ydoc.guid}`, {
    awareness: encodeOneEntry(fakeClientid, 2, null)
  })
  t.assert(disconnectRes.success === true, 'awareness disconnect PATCH succeeded')
  await promise.wait(200)
  t.assert(!provider.awareness.states.has(fakeClientid), 'disconnected client absent from states')
  t.assert(provider.awareness.meta.get(fakeClientid)?.clock === 2, 'disconnect clock recorded in meta')
}

/**
 * A single PATCH carrying both `update` and `awareness` delivers both to
 * connected WS clients.
 *
 * @param {t.TestCase} tc
 */
export const testPatchUpdateAndAwarenessTogether = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc, provider } = await createWsClient({ waitForSync: true })

  const local = new Y.Doc({ guid: ydoc.guid })
  local.get().applyDelta(delta.create().insert('hi').done())
  const update = Y.encodeStateAsUpdate(local)
  const fakeClientid = 0xbeef

  const res = await patchYhubRequest(`/api/ydoc/v1/${org}/${ydoc.guid}`, {
    update,
    awareness: encodeOneEntry(fakeClientid, 1, { user: 'bob' })
  })
  t.assert(res.success === true, 'combined PATCH succeeded')
  await promise.wait(500)

  t.compare(ydoc.get().toDelta(), delta.create(delta.$deltaAny).insert('hi'))
  t.compare(provider.awareness.states.get(fakeClientid), { user: 'bob', userid: 'user1' })
}

/**
 * PATCH with neither `update` nor `awareness` is rejected.
 *
 * @param {t.TestCase} tc
 */
export const testPatchEmptyBodyIs400 = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = await createWsClient({ waitForSync: true, syncAwareness: false })
  const res = await patchYhubRequest(`/api/ydoc/v1/${org}/${ydoc.guid}`, {})
  t.assert(res.error === 'Invalid request body' && res.code === 'invalid-body', `expected 400 error body, got ${JSON.stringify(res)}`)
}

/**
 * GET /ydoc with `?awareness=true` returns the document's merged awareness state as
 * bare bytes that are directly consumable by `applyAwarenessUpdate` (and round-
 * trippable through PATCH).
 *
 * @param {t.TestCase} tc
 */
export const testGetYdocWithAwareness = async tc => {
  const { org, defaultDocRef } = await utils.createTestCase(tc)
  const fakeClientid = 0xabba
  // Seed awareness via the already-validated PATCH path.
  await patchYhubRequest(`/api/ydoc/v1/${org}/${defaultDocRef.docid}`, {
    awareness: encodeOneEntry(fakeClientid, 1, { user: 'alice' })
  })
  const res = await fetchYhubResponse(`/api/ydoc/v1/${org}/${defaultDocRef.docid}?awareness=true`)
  t.assert(res.doc instanceof Uint8Array, 'doc returned as Uint8Array')
  t.assert(res.awareness instanceof Uint8Array, 'awareness returned as Uint8Array')
  // Confirm the bytes are bare-format by feeding them directly to applyAwarenessUpdate.
  const testAw = new awarenessProtocol.Awareness(new Y.Doc())
  awarenessProtocol.applyAwarenessUpdate(testAw, res.awareness, null)
  t.compare(testAw.states.get(fakeClientid), { user: 'alice', userid: 'user1' })
}

/**
 * Default GET (no `awareness` flag) returns only `doc`, even when the document has
 * awareness state — preserves the legacy response shape.
 *
 * @param {t.TestCase} tc
 */
export const testGetYdocWithoutAwarenessFlagOmitsField = async tc => {
  const { org, defaultDocRef } = await utils.createTestCase(tc)
  await patchYhubRequest(`/api/ydoc/v1/${org}/${defaultDocRef.docid}`, {
    awareness: encodeOneEntry(0xface, 1, { user: 'someone' })
  })
  const res = await fetchYhubResponse(`/api/ydoc/v1/${org}/${defaultDocRef.docid}`)
  t.assert(res.doc instanceof Uint8Array, 'doc returned as Uint8Array')
  t.assert(!('awareness' in res), 'awareness field omitted without ?awareness=true')
}

/**
 * `?awareness=true` on a document with no awareness state omits the field rather
 * than returning the empty-marker bytes.
 *
 * @param {t.TestCase} tc
 */
export const testGetYdocEmptyAwarenessOmitsField = async tc => {
  const { org, defaultDocRef } = await utils.createTestCase(tc)
  const res = await fetchYhubResponse(`/api/ydoc/v1/${org}/${defaultDocRef.docid}?awareness=true`)
  t.assert(res.doc instanceof Uint8Array, 'doc returned as Uint8Array')
  t.assert(!('awareness' in res), 'awareness field omitted when document has no awareness state')
}

/**
 * All built-ins are served as x-lib0any - the pre-encoded changeset/activity responses are marked
 * via `encodedAny` and no longer read as opaque octet-stream.
 *
 * @param {t.TestCase} tc
 */
export const testBuiltinContentTypes = async tc => {
  const { org, defaultDocRef } = await utils.createTestCase(tc)
  const ydocRes = await fetch(`http://${utils.yhubHost}/api/ydoc/v1/${org}/${defaultDocRef.docid}`)
  t.assert(ydocRes.headers.get('content-type') === 'application/x-lib0any')
  t.assert(buffer.decodeAny(new Uint8Array(await ydocRes.arrayBuffer())).doc instanceof Uint8Array)
  const activityRes = await fetch(`http://${utils.yhubHost}/api/activity/v1/${org}/${defaultDocRef.docid}?group=false`)
  t.assert(activityRes.headers.get('content-type') === 'application/x-lib0any')
}

/**
 * The built-ins speak json on request: responses via `Accept: application/json` (binary fields as
 * base64), the ydoc PATCH body via `Content-Type: application/json`.
 *
 * @param {t.TestCase} tc
 */
export const testBuiltinJson = async tc => {
  const { org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc } = await createWsClient({ waitForSync: true, syncAwareness: false })
  const base = `http://${utils.yhubHost}/api`
  const local = new Y.Doc({ guid: ydoc.guid })
  local.get().applyDelta(delta.create().insert('hello json').done())
  const patchRes = await fetch(`${base}/ydoc/v1/${org}/${ydoc.guid}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ update: buffer.toBase64(Y.encodeStateAsUpdate(local)) })
  })
  t.assert(patchRes.status === 200)
  t.assert(patchRes.headers.get('content-type') === 'application/json')
  t.assert((await patchRes.json()).success === true)
  await promise.wait(500)
  const ydocRes = await fetch(`${base}/ydoc/v1/${org}/${ydoc.guid}`, { headers: { Accept: 'application/json' } })
  t.assert(ydocRes.headers.get('content-type') === 'application/json')
  const ydocBody = await ydocRes.json()
  t.assert(typeof ydocBody.doc === 'string')
  const remote = new Y.Doc()
  Y.applyUpdate(remote, buffer.fromBase64(ydocBody.doc))
  t.assert(JSON.stringify(remote.get().toDelta().toJSON()).includes('hello json'))
  // the pre-encoded activity/changeset responses transcode their nested binary fields to base64
  const activityRes = await fetch(`${base}/activity/v1/${org}/${ydoc.guid}?group=false&ydoc=true&attributions=true`, { headers: { Accept: 'application/json' } })
  t.assert(activityRes.headers.get('content-type') === 'application/json')
  const activityBody = await activityRes.json()
  t.assert(activityBody.activity.length >= 1)
  const entry = activityBody.activity[0]
  t.assert(entry.by === 'user1' && typeof entry.from === 'number' && typeof entry.to === 'number')
  t.assert(typeof entry.attributions === 'string' && buffer.fromBase64(entry.attributions).byteLength > 0)
  t.assert(typeof entry.renderedContent === 'string')
  const activityDoc = new Y.Doc({ gc: false })
  Y.applyUpdate(activityDoc, buffer.fromBase64(activityBody.ydoc))
  t.assert(JSON.stringify(activityDoc.get().toDelta().toJSON()).includes('hello json'))
  const changesetRes = await fetch(`${base}/changeset/v1/${org}/${ydoc.guid}?ydoc=true&delta=true`, { headers: { Accept: 'application/json' } })
  t.assert(changesetRes.headers.get('content-type') === 'application/json')
  const changesetBody = await changesetRes.json()
  t.assert(changesetBody.delta != null)
  const changesetDoc = new Y.Doc({ gc: false })
  Y.applyUpdate(changesetDoc, buffer.fromBase64(changesetBody.ydoc))
  t.assert(JSON.stringify(changesetDoc.get().toDelta().toJSON()).includes('hello json'))
}

/**
 * The pre-0.4 top-level routes are gone - uws answers unmatched routes with its default 404.
 *
 * @param {t.TestCase} tc
 */
export const testOldRoutesRemoved = async tc => {
  const { org, defaultDocRef } = await utils.createTestCase(tc)
  for (const path of [`/ydoc/${org}/${defaultDocRef.docid}`, `/changeset/${org}/${defaultDocRef.docid}`, `/activity/${org}/${defaultDocRef.docid}`]) {
    t.assert((await fetch(`http://${utils.yhubHost}${path}`)).status === 404, `${path} must 404`)
  }
  for (const path of [`/rollback/${org}/${defaultDocRef.docid}`, `/prune/${org}/${defaultDocRef.docid}`]) {
    const res = await fetch(`http://${utils.yhubHost}${path}`, { method: 'POST', body: /** @type {Uint8Array<ArrayBuffer>} */ (buffer.encodeAny({ from: 1 })) })
    t.assert(res.status === 404, `${path} must 404`)
  }
  // the old ws path hits no route - uws answers 404 and the upgrade fails
  const rejected = await new Promise(resolve => {
    const sock = new WebSocket(`ws://${utils.yhubHost}/ws/${org}/${defaultDocRef.docid}`)
    sock.on('error', () => resolve(true))
    sock.on('open', () => { sock.close(); resolve(false) })
  })
  t.assert(rejected, 'old ws route must reject the upgrade')
}

// /**
//  * Regression test: uploading a specific problematic ydoc+contentmap combination and calling the
//  * activity API with delta=true and group=false previously caused errors.
//  *
//  * @param {t.TestCase} tc
//  */
// export const testTmpDocActivityWithDeltaNoGrouping = async tc => {
//   const { yhub, defaultDocRef } = await utils.createTestCase(tc)
//
//   // Load the known-problematic binary files from the tmp folder (lib0/any-encoded)
//   const nongcDoc = buffer.decodeAny(fs.readFileSync(new URL('../tmp/ydoc_non_gc.bin', import.meta.url)))
//   const changeset = buffer.decodeAny(fs.readFileSync(new URL('../tmp/changeset.bin', import.meta.url)))
//
//   // Upload the document via the addMessage API
//   await yhub.stream.addMessage(defaultDocRef, {
//     type: 'ydoc:update:v1',
//     update: nongcDoc.doc,
//     contentmap: changeset.attributions
//   })
//
//   // Call activity API with delta=true and group=false - this combination previously caused errors
//   const activity = await fetchYhubResponse(`/api/activity/v1/${defaultDocRef.org}/${defaultDocRef.docid}?delta=true&group=false`)
//   console.log('activity result', JSON.stringify(activity))
//   t.assert(Array.isArray(activity))
// }

/**
 * Redis key components are percent-encoded so that no org/docid/branch can widen a glob built
 * from them - `encodeURIComponent` alone leaves `*` intact.
 *
 * @param {t.TestCase} tc
 */
export const testRoomNameEncoding = async tc => {
  const { yhub, org } = await utils.createTestCase(tc)
  const s = yhub.stream
  const hostile = { org, docid: tc.testName + '-*', branch: 'main' }
  const sibling = { org, docid: tc.testName + '-x', branch: 'main' }
  t.assert(!keys.encodeDocKey(hostile, s.prefix).includes('*'), 'no glob metacharacter survives encoding')
  for (const str of ['a*b', "!'()*", 'a:b/c%d', 'é ü', '']) {
    t.compare(keys.uriDecode(keys.uriEncode(str)), str, 'uriEncode/uriDecode roundtrip')
  }
  t.compare(keys.decodeDocKey(keys.encodeDocKey(hostile, s.prefix), s.prefix), hostile, 'document key roundtrip')
  // the payoff: a "*" docid must not reach its sibling's quarantine
  await s.addMessage(sibling, utils.nopMessage)
  const qid = await s.quarantine(sibling)
  t.assert(qid != null)
  t.compare(await s.getQuarantineStreams(hostile), [], 'the hostile docid matches nothing')
  t.compare(await s.getQuarantineStreams(sibling), [(qid)], 'its owner still finds it')
  await s.deleteQuarantineStreams(sibling)
  await s.redis.del(utils.streamKey(sibling))
}

/**
 * A present-but-empty `?branch=` must be refused. It parses as `''`, which would address a branch
 * that is not `main` and silently split the document away from it. An absent `?branch` still
 * means `main`. See yjs/yhub#68.
 *
 * @param {t.TestCase} tc
 */
export const testEmptyBranchIsRejected = async tc => {
  const { org, defaultDocRef } = await utils.createTestCase(tc)
  const base = `http://${utils.yhubHost}/api/ydoc/v1/${org}/${defaultDocRef.docid}`
  // `accept: application/json` so the error body can be read back as json
  const json = { accept: 'application/json' }
  const bad = await fetch(`${base}?branch=`, { headers: json })
  t.assert(bad.status === 400 && (await bad.json()).code === 'invalid-branch', 'GET ?branch= must be a 400 invalid-branch')
  // the check runs before the body is read, so it applies to write endpoints too
  const badPatch = await fetch(`${base}?branch=`, { method: 'PATCH', headers: json, body: /** @type {Uint8Array<ArrayBuffer>} */ (buffer.encodeAny({})) })
  t.assert(badPatch.status === 400 && (await badPatch.json()).code === 'invalid-branch', 'PATCH ?branch= must be a 400 invalid-branch')

  t.info('an absent ?branch addresses the same document as ?branch=main')
  const localDoc = new Y.Doc()
  localDoc.get().setAttr('a', 1)
  const patched = await patchYhubRequest(`/api/ydoc/v1/${org}/${defaultDocRef.docid}?branch=main`, { update: Y.encodeStateAsUpdate(localDoc) })
  t.assert(patched.success === true, 'PATCH ?branch=main should succeed')
  const got = await fetchYhubResponse(`/api/ydoc/v1/${org}/${defaultDocRef.docid}`)
  const readBack = new Y.Doc()
  Y.applyUpdate(readBack, got.doc)
  t.assert(readBack.get().getAttr('a') === 1, 'the branchless GET must see what ?branch=main wrote')
}

/**
 * A whole-document PATCH body (GET -> edit -> PATCH) is appended as-is, so its own contentmap
 * covers every id of the body. Attributions are assigned once: getDoc drops the ids it already
 * attributed, so the pre-existing content keeps its author and time and only the new content
 * carries the PATCH's attribution - while the body is on the stream and after compaction.
 *
 * @param {t.TestCase} tc
 */
export const testPatchWholeDocAttributesOnlyNewContent = async tc => {
  const { yhub, org, createWsClient, defaultDocRef } = await utils.createTestCase(tc)
  const { ydoc, provider } = await createWsClient({ waitForSync: true, wsParams: { customAttributions: 'source:ws' } })
  ydoc.get().applyDelta(delta.create().insert('old').done())
  await promise.wait(200)
  provider.destroy()
  const patchTs = Date.now()
  const { doc } = await fetchYhubResponse(`/api/ydoc/v1/${org}/${ydoc.guid}`)
  const local = new Y.Doc()
  Y.applyUpdate(local, doc)
  local.get().applyDelta(delta.create().insert('new ').done())
  const res = await patchYhubRequest(`/api/ydoc/v1/${org}/${ydoc.guid}`, { update: Y.encodeStateAsUpdate(local), customAttributions: [{ k: 'source', v: 'patch' }] })
  t.assert(res.success === true)
  const check = async () => {
    const { nongcDoc, contentmap } = await yhub.getDoc(defaultDocRef, { nongc: true, contentmap: true })
    const rendered = new Y.Doc({ gc: false })
    Y.applyUpdate(rendered, nongcDoc)
    const [newOp, oldOp] = /** @type {Array<any>} */ (rendered.get().toDelta({ renderer: Y.createAttributionsRenderer(Y.decodeContentMap(contentmap)) }).toJSON().children)
    t.assert(newOp.insert === 'new ' && newOp.attribution['insert:source'] === 'patch' && newOp.attribution.insertAt >= patchTs)
    t.assert(oldOp.insert === 'old' && oldOp.attribution['insert:source'] === 'ws' && oldOp.attribution.insertAt < patchTs, 'pre-existing content keeps its attribution')
    t.compare(oldOp.attribution.insert, ['user1'])
    rendered.destroy()
  }
  await check() // the body is still on the stream
  await utils.waitTasksProcessed(yhub) // compaction persists the merged contentmap
  await check()
  local.destroy()
}

/**
 * Writers send who, the stream says when: an update message carries no `insertAt`/`deleteAt`, and
 * `getDoc` attributes every id to the time of the stream id of the message that brought it - while
 * the message is on the stream and after compaction. A time that an older release's writer still
 * sends is replaced, and content without any attribution (an agent without `author`) is stamped too.
 *
 * @param {t.TestCase} tc
 */
export const testAttributionsUseStreamTime = async tc => {
  const { yhub, createWsClient, defaultDocRef } = await utils.createTestCase(tc)
  // the messages stay on the stream until the first check is done
  await yhub.stream.disableCompaction(defaultDocRef)
  const { ydoc, provider } = await createWsClient({ waitForSync: true, wsParams: { customAttributions: 'source:ws' } })
  ydoc.get().applyDelta(delta.create().insert('hello').done())
  await promise.wait(200)
  ydoc.get().applyDelta(delta.create().retain(1).delete(2).done())
  await promise.wait(200)
  provider.destroy()
  const legacyDoc = new Y.Doc()
  legacyDoc.get('legacy').insert(0, 'old')
  legacyDoc.get('legacy').delete(0, 1)
  const legacyUpdate = Y.encodeStateAsUpdate(legacyDoc)
  const legacyClock = await yhub.stream.addMessage(defaultDocRef, {
    type: 'ydoc:update:v1',
    update: legacyUpdate,
    contentmap: Y.encodeContentMap(Y.createContentMapFromContentIds(Y.createContentIdsFromUpdate(legacyUpdate), [Y.createContentAttribute('insert', 'old'), Y.createContentAttribute('insertAt', 1)], [Y.createContentAttribute('delete', 'old'), Y.createContentAttribute('deleteAt', 1)]))
  })
  await yhub.agentTask(defaultDocRef, {}, agentDoc => { agentDoc.get('agent').insert(0, 'bot') })
  const updates = (await yhub.stream.getMessages([{ docRef: defaultDocRef, clock: '0' }]))[0].messages.flatMap(m => m.type === 'ydoc:update:v1' ? [m] : [])
  t.assert(updates.length >= 4, 'the ws insert, the ws delete, the legacy message and the agent update are on the stream')
  updates.forEach(m => {
    if (m.redisClock === legacyClock) return
    const sent = Y.decodeContentMap(m.contentmap)
    sent.inserts.forEach(r => t.assert(r.attrs.every(a => a.name !== 'insertAt'), 'a writer sends no insert time'))
    sent.deletes.forEach(r => t.assert(r.attrs.every(a => a.name !== 'deleteAt'), 'a writer sends no delete time'))
  })
  const check = async () => {
    const contentmap = Y.decodeContentMap(/** @type {Uint8Array<ArrayBuffer>} */ ((await yhub.getDoc(defaultDocRef, { contentmap: true })).contentmap))
    updates.forEach(m => {
      const ms = redisClockToMs(m.redisClock)
      const attributed = Y.intersectContentMap(contentmap, Y.createContentIdsFromContentMap(Y.decodeContentMap(m.contentmap)))
      t.assert(!attributed.inserts.isEmpty() || !attributed.deletes.isEmpty(), 'every update message is attributed')
      attributed.inserts.forEach(r => t.compare(r.attrs.filter(a => a.name === 'insertAt').map(a => a.val), [ms], 'inserted at the time of the stream id'))
      attributed.deletes.forEach(r => t.compare(r.attrs.filter(a => a.name === 'deleteAt').map(a => a.val), [ms], 'deleted at the time of the stream id'))
    })
    // who is kept
    const ws = Y.intersectContentMap(contentmap, Y.createContentIdsFromContentMap(Y.decodeContentMap(updates[0].contentmap)))
    ws.inserts.forEach(r => t.assert(r.attrs.some(a => a.name === 'insert' && a.val === 'user1') && r.attrs.some(a => a.name === 'insert:source' && a.val === 'ws')))
  }
  await check() // the messages are still on the stream
  await yhub.stream.enableCompaction(defaultDocRef)
  await utils.waitTasksProcessed(yhub) // compaction persists the stamped contentmap
  await check()
  legacyDoc.destroy()
}

/**
 * GET the (gc'd) document, edit, PATCH the whole state: the body carries a stub for every deleted
 * id. A rollback of a deletion made before the PATCH must still restore the text after the body
 * was compacted into the persisted nongc doc.
 *
 * @param {t.TestCase} tc
 */
export const testPatchWholeDocThenRollback = async tc => {
  const { yhub, org, createWsClient } = await utils.createTestCase(tc)
  const { ydoc, provider } = await createWsClient({ waitForSync: true })
  ydoc.get().applyDelta(delta.create().insert('abc').done())
  await promise.wait(100)
  ydoc.get().applyDelta(delta.create().retain(1).delete(1).done()) // 'b' deleted
  await promise.wait(100)
  provider.destroy()
  const activity = (await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false`)).activity
  t.assert(activity.length === 2)
  const { doc } = await fetchYhubResponse(`/api/ydoc/v1/${org}/${ydoc.guid}`)
  const local = new Y.Doc() // gc: 'b' is a ContentDeleted stub in here
  Y.applyUpdate(local, doc)
  local.get().applyDelta(delta.create().insert('d').done())
  t.assert((await patchYhubRequest(`/api/ydoc/v1/${org}/${ydoc.guid}`, { update: Y.encodeStateAsUpdate(local) })).success === true)
  local.destroy()
  await utils.waitTasksProcessed(yhub) // a lossy merge would now be persisted for good
  const rollback = await postYhubRequest(`/api/rollback/v1/${org}/${ydoc.guid}`, { from: activity[1].from, to: activity[1].to })
  t.assert(rollback.success === true)
  const { ydoc: after } = await createWsClient({ waitForSync: true })
  t.compare(after.get().toDelta(), delta.create(delta.$deltaAny).insert('dabc'), 'rollback restores text deleted before the whole-document PATCH')
}

/**
 * A prune stays pruned: a client that fetched the full history before the prune and later PATCHes
 * its whole state carries the pruned content and its ids. getDoc accepts each id once - the ids
 * stay in the contentids after a prune - so the body neither re-attributes the pruned churn to
 * the patcher nor brings its content back, before and after compaction.
 *
 * @param {t.TestCase} tc
 */
export const testPatchAfterPruneKeepsPrune = async tc => {
  const { yhub, org, createWsClient, defaultDocRef } = await utils.createTestCase(tc)
  const { ydoc, provider } = await createWsClient({ waitForSync: true })
  ydoc.get().applyDelta(delta.create().insert('abc').done())
  await promise.wait(100)
  ydoc.get().applyDelta(delta.create().retain(1).delete(1).done()) // 'b' is churn
  await promise.wait(100)
  provider.destroy()
  // the full history, fetched before the prune - 'b' still carries its content here
  const stale = new Y.Doc({ gc: false })
  Y.applyUpdate(stale, (await fetchYhubResponse(`/api/ydoc/v1/${org}/${ydoc.guid}?gc=false`)).doc)
  const activity = (await fetchYhubResponse(`/api/activity/v1/${org}/${ydoc.guid}?group=false`)).activity
  t.assert(activity.length === 2)
  t.assert((await postYhubRequest(`/api/prune/v1/${org}/${ydoc.guid}`, { from: activity[0].from, to: activity[1].to })).success === true)
  await utils.waitTasksProcessed(yhub)
  stale.get().applyDelta(delta.create().insert('d').done())
  t.assert((await patchYhubRequest(`/api/ydoc/v1/${org}/${ydoc.guid}`, { update: Y.encodeStateAsUpdate(stale) })).success === true)
  stale.destroy()
  const check = async () => {
    const { nongcDoc, contentmap } = await yhub.getDoc(defaultDocRef, { nongc: true, contentmap: true })
    // the only deletion ever made was pruned - nothing may attribute it again
    t.assert(Y.createContentIdsFromContentMap(Y.decodeContentMap(contentmap)).deletes.isEmpty(), 'the pruned churn is not re-attributed')
    const doc = new Y.Doc({ gc: false })
    Y.applyUpdate(doc, nongcDoc)
    Y.undoContentIds(doc, Y.createContentIds(Y.createIdSet(), Y.createContentIdsFromUpdate(nongcDoc).deletes), { ignoreRemoteAttributeChanges: true })
    t.compare(doc.get().toDelta(), delta.create(delta.$deltaAny).insert('dac'), 'the pruned content is not brought back')
    doc.destroy()
  }
  await check() // the body is still on the stream
  await utils.waitTasksProcessed(yhub)
  await check()
}
