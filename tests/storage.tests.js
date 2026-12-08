import * as Y from '@y/y'
import * as t from 'lib0/testing'
import * as types from '../src/types.js'
import * as env from 'lib0/environment'
import * as promise from 'lib0/promise'
import * as time from 'lib0/time'
import * as prng from 'lib0/prng'
import * as buffer from 'lib0/buffer'
import net from 'node:net'
import http from 'node:http'
import { ListObjectVersionsCommand, ListMultipartUploadsCommand, PutBucketVersioningCommand } from '@aws-sdk/client-s3'
import { S3PersistenceV1 } from '@y/hub/plugins/s3'
import { s3ClientConfFromEnv } from '../bin/env-conf.js'
import { createPersistence } from '../src/persistence.js'
import { yhub, postgresUrl, postgresOptions } from './utils.js'

let currClock = 0

/**
 * @param {string} org
 * @param {string} docid
 * @param {Y.Doc} ydoc
 */
const storeDoc = (org, docid, ydoc) => {
  const encDoc = Y.encodeStateAsUpdate(ydoc)
  const contentids = Y.createContentIdsFromDoc(ydoc, true)
  return yhub.persistence.store({ org, docid, branch: 'main' }, { lastClock: (++currClock) + '', gcDoc: encDoc, nongcDoc: encDoc, contentids: Y.encodeContentIds(contentids), contentmap: Y.encodeContentMap(Y.createContentMapFromContentIds(contentids, [], [])) })
}

/**
 * @param {string} org
 * @param {string} docid
 */
const retrieveDoc = async (org, docid) => {
  const { gcDoc: ydocBin, references } = await yhub.getDoc({ org, docid, branch: 'main' }, { gc: true, references: true }, { gcOnMerge: false })
  return { ydoc: Y.createDocFromUpdate(ydocBin), references }
}

/**
 * @param {t.TestCase} tc
 */
export const testUnsafePersistDoc = async tc => {
  const org = tc.testName
  const docRef = { org, docid: 'index', branch: 'main' }

  t.info('persisting two docs via unsafePersistDoc')
  const ydoc1 = new Y.Doc()
  ydoc1.get().setAttr('a', 1)
  await yhub.unsafePersistDoc(docRef, Y.encodeStateAsUpdate(ydoc1), { by: 'alice' })

  const ydoc2 = new Y.Doc()
  ydoc2.get().setAttr('b', 2)
  await yhub.unsafePersistDoc(docRef, Y.encodeStateAsUpdate(ydoc2), { by: 'bob' })

  t.info('retrieving and asserting merged content')
  const { gcDoc: ydocBin } = await yhub.getDoc(docRef, { gc: true }, { gcOnMerge: false })
  const merged = Y.createDocFromUpdate(ydocBin)
  t.assert(merged.get().getAttr('a') === 1)
  t.assert(merged.get().getAttr('b') === 2)
}

/**
 * @param {t.TestCase} tc
 */
export const testStorage = async tc => {
  const org = tc.testName
  {
    t.info('persisting docs')
    // index doc for baseline
    const ydoc1 = new Y.Doc()
    ydoc1.get().setAttr('a', 1)
    await storeDoc(org, 'index', ydoc1)
    // second doc with different changes under the same index key
    const ydoc2 = new Y.Doc()
    ydoc2.get().setAttr('b', 1)
    await storeDoc(org, 'index', ydoc2)
    // third doc that will be stored under a different key
    const ydoc3 = new Y.Doc()
    ydoc3.get().setAttr('a', 2)
    await storeDoc(org, 'doc3', ydoc3)
  }
  {
    t.info('retrieving docs')
    const r1 = await retrieveDoc(org, 'index')
    t.assert(r1.references.length === 2 * 2) // we stored two different versions that should be merged now - once contentids, once content
    const doc1 = r1.ydoc
    // should have merged both changes..
    t.assert(doc1.get().getAttr('a') === 1 && doc1.get().getAttr('b') === 1)
    // retrieve other doc..
    const r3 = await retrieveDoc(org, 'doc3')
    t.assert(r3)
    t.assert(r3.references.length === 1 * 2)
    const doc3 = r3.ydoc
    t.assert(doc3.get().getAttr('a') === 2)
    t.info('delete references')
  }
}

/**
 * `branches` gates which branches `store` offloads. `retrieve` and `delete` are keyed on the
 * asset's `plugin` marker instead, so objects offloaded under an earlier configuration stay
 * readable and deletable after the allowlist changes.
 *
 * @param {t.TestCase} tc
 */
export const testS3BranchesOption = async tc => {
  const s3conf = s3TestConf()
  /** @type {import('../src/types.js').AssetId} */
  const assetId = { type: 'id:ydoc:v1', org: tc.testName, docid: 'index', branch: 'feature', t: '1-0', gc: true }
  /** @type {import('../src/types.js').Asset} */
  const asset = { type: 'asset:ydoc:v1', update: new Uint8Array([1, 2, 3]) }
  const all = new S3PersistenceV1(s3conf)
  const stored = /** @type {import('@y/hub/plugins/s3').RetrievableS3Asset} */ (await all.store(assetId, asset))
  t.assert(stored != null && stored.plugin === all.pluginid, 'the default offloads every branch')
  t.assert(stored.versionId === undefined, 'no version is recorded on an unversioned bucket')
  t.assert(await new S3PersistenceV1({ ...s3conf, branches: ['feature'] }).store(assetId, asset) != null, 'a listed branch is offloaded')
  const excluding = new S3PersistenceV1({ ...s3conf, branches: ['main'] })
  t.assert(await excluding.store(assetId, asset) === null, 'an unlisted branch stays inline')
  t.compare(await excluding.retrieve(assetId, stored), asset, 'retrieval ignores the allowlist')
  t.assert(await excluding.delete(assetId, stored), 'deletion ignores the allowlist')
}

const s3TestConf = () => ({
  bucket: env.ensureConf('test-s3-bucket'),
  client: s3ClientConfFromEnv()
})

/**
 * @param {S3PersistenceV1} plugin
 * @param {string} path
 */
const listVersions = async (plugin, path) => {
  const res = await plugin.s3client.send(new ListObjectVersionsCommand({ Bucket: plugin.bucket, Prefix: path }))
  return [
    ...(res.Versions ?? []).map(v => ({ key: v.Key, versionId: v.VersionId, isDeleteMarker: false })),
    ...(res.DeleteMarkers ?? []).map(v => ({ key: v.Key, versionId: v.VersionId, isDeleteMarker: true }))
  ].filter(v => v.key === path)
}

/**
 * A plugin on the versioned test bucket.
 *
 * @param {Partial<import('@y/hub/plugins/s3').S3Conf>} [conf]
 */
const createVersionedPlugin = async conf => {
  const bucket = env.ensureConf('test-s3-bucket') + '-versioned'
  const plugin = new S3PersistenceV1({ ...s3TestConf(), ...conf, bucket })
  await plugin.init()
  await plugin.s3client.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: 'Enabled' } }))
  return plugin
}

/**
 * With `deleteVersions` (the default) `_erase` deletes exactly the version recorded on the
 * reference. Unrecorded versions - duplicates left by a crashed or concurrent compaction, objects
 * stored before the version was recorded - are deliberately left to operator cleanup, e.g. via
 * bucket lifecycle rules.
 *
 * @param {t.TestCase} tc
 */
export const testS3VersionedDelete = async tc => {
  const plugin = await createVersionedPlugin()
  const clock = `${Date.now()}-0` // fresh keys per run - the versioned bucket accumulates
  /** @param {string} docid */
  const mkAssetId = docid => /** @type {types.AssetId} */ ({ type: 'id:ydoc:v1', org: tc.testName, docid, branch: 'main', t: clock, gc: true })
  /** @type {types.Asset} */
  const asset = { type: 'asset:ydoc:v1', update: new Uint8Array([1, 2, 3]) }

  const targeted = mkAssetId('targeted')
  const ref = /** @type {import('@y/hub/plugins/s3').RetrievableS3Asset} */ (await plugin.store(targeted, asset))
  t.assert(typeof ref.versionId === 'string', 'the reference records the object version')
  await plugin._erase(types.assetIdToString(targeted), ref.versionId)
  t.assert((await listVersions(plugin, types.assetIdToString(targeted))).length === 0, 'the recorded version is gone, no marker was placed')

  // a re-run compaction PUT the same key twice - only the recorded version is deleted
  const sibling = mkAssetId('sibling')
  await plugin.store(sibling, asset)
  const ref2 = /** @type {import('@y/hub/plugins/s3').RetrievableS3Asset} */ (await plugin.store(sibling, asset))
  await plugin._erase(types.assetIdToString(sibling), ref2.versionId)
  const rest = await listVersions(plugin, types.assetIdToString(sibling))
  t.assert(rest.length === 1 && rest[0].versionId !== ref2.versionId, 'the unrecorded sibling version is left to operator cleanup')

  // a reference without a recorded version gets a plain delete - a marker on a versioned bucket
  const legacy = mkAssetId('legacy')
  await plugin.store(legacy, asset)
  await plugin._erase(types.assetIdToString(legacy), undefined)
  const versions = await listVersions(plugin, types.assetIdToString(legacy))
  t.assert(versions.some(v => v.isDeleteMarker) && versions.some(v => !v.isDeleteMarker), 'a delete marker hides the retained version')
}

/**
 * `deleteVersions: false` leaves the standard delete marker so operators can restore the bytes or
 * clean up via lifecycle rules themselves.
 *
 * @param {t.TestCase} tc
 */
export const testS3MarkOnlyDelete = async tc => {
  const plugin = await createVersionedPlugin({ deleteVersions: false })
  /** @type {types.AssetId} */
  const assetId = { type: 'id:ydoc:v1', org: tc.testName, docid: 'index', branch: 'main', t: `${Date.now()}-0`, gc: true }
  const ref = /** @type {import('@y/hub/plugins/s3').RetrievableS3Asset} */ (await plugin.store(assetId, { type: 'asset:ydoc:v1', update: new Uint8Array([1]) }))
  const path = types.assetIdToString(assetId)
  await plugin._erase(path, ref.versionId)
  const versions = await listVersions(plugin, path)
  t.assert(versions.some(v => v.isDeleteMarker), 'a delete marker was placed')
  t.assert(versions.some(v => !v.isDeleteMarker), 'the stored version is retained')
}

/**
 * `enable: false` loads the plugin without persisting: `store` declines everything (assets stay
 * inline in postgres) while existing references keep resolving and being cleaned up.
 *
 * @param {t.TestCase} tc
 */
export const testS3EnableOption = async tc => {
  const s3conf = s3TestConf()
  /** @type {types.AssetId} */
  const assetId = { type: 'id:ydoc:v1', org: tc.testName, docid: 'index', branch: 'main', t: '1-0', gc: true }
  /** @type {types.Asset} */
  const asset = { type: 'asset:ydoc:v1', update: new Uint8Array([1, 2, 3]) }
  const stored = /** @type {import('@y/hub/plugins/s3').RetrievableS3Asset} */ (await new S3PersistenceV1(s3conf).store(assetId, asset))
  const disabled = new S3PersistenceV1({ ...s3conf, enable: false })
  t.assert(await disabled.store(assetId, asset) === null, 'a disabled plugin never stores')
  t.compare(await disabled.retrieve(assetId, stored), asset, 'but it still resolves existing references')
  t.assert(await disabled.delete(assetId, stored), 'and still cleans them up')
}

/**
 * The erase is deferred and nothing observes its result, so a dropped keepalive connection would
 * orphan the object. The SDK retries a transient failure.
 *
 * @param {t.TestCase} tc
 */
export const testS3DeleteRetriesTransient = async tc => {
  const plugin = new S3PersistenceV1(s3TestConf())
  /** @type {types.AssetId} */
  const assetId = { type: 'id:ydoc:v1', org: tc.testName, docid: 'index', branch: 'main', t: '1-0', gc: true }
  /** @type {types.Asset} */
  const asset = { type: 'asset:ydoc:v1', update: new Uint8Array([1, 2, 3]) }
  const ref = /** @type {import('@y/hub/plugins/s3').RetrievableS3Asset} */ (await plugin.store(assetId, asset))
  let calls = 0
  // the deserialize step runs inside the SDK's retry loop, once per attempt
  plugin.s3client.middlewareStack.add(next => async args => {
    if (++calls === 1) {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    }
    return next(args)
  }, { step: 'deserialize' })
  await plugin._erase(types.assetIdToString(assetId), ref.versionId)
  t.assert(calls === 2, 'the transient failure was retried')
  t.assert(await plugin.retrieve(assetId, ref) === null, 'the object is gone')
}

/**
 * An object larger than a part is stored as a multipart upload of 5 MiB parts. A part that fails
 * aborts the upload, so its parts are not left behind in the bucket.
 *
 * @param {t.TestCase} tc
 */
export const testS3Multipart = async tc => {
  const plugin = await createVersionedPlugin()
  /** @param {string} docid */
  const mkAssetId = docid => /** @type {types.AssetId} */ ({ type: 'id:ydoc:v1', org: tc.testName, docid, branch: 'main', t: `${Date.now()}-0`, gc: true })
  /** @type {types.Asset} */
  const asset = { type: 'asset:ydoc:v1', update: prng.uint8Array(tc.prng, 12 * 1024 * 1024) }
  const assetId = mkAssetId('large')
  const ref = /** @type {import('@y/hub/plugins/s3').RetrievableS3Asset} */ (await plugin.store(assetId, asset))
  t.assert(typeof ref.versionId === 'string', 'the completed upload records its version')
  t.compare(await plugin.retrieve(assetId, ref), asset, 'the parts are joined in order')

  const failing = mkAssetId('failing')
  plugin.s3client.middlewareStack.add(next => async args => {
    if (/** @type {any} */ (args.input).PartNumber === 2) {
      throw Object.assign(new Error('refused'), { name: 'AccessDenied' })
    }
    return next(args)
  }, { step: 'initialize' })
  await t.failsAsync(() => plugin.store(failing, asset))
  const { Uploads } = await plugin.s3client.send(new ListMultipartUploadsCommand({ Bucket: plugin.bucket, Prefix: types.assetIdToString(failing) }))
  t.assert((Uploads ?? []).length === 0, 'the failed upload was aborted')
  t.assert((await listVersions(plugin, types.assetIdToString(failing))).length === 0, 'and stored nothing')
}

/**
 * Like minio, the plugin addresses a bucket by path on every endpoint but AWS S3, which addresses
 * it by host name, and signs for `us-east-1` there unless a region is configured. For AWS S3 the
 * region is the SDK's to find. A configured value wins.
 *
 * @param {t.TestCase} _tc
 */
export const testS3OtherStoreDefaults = async _tc => {
  /** @param {import('@aws-sdk/client-s3').S3ClientConfig} client */
  const config = client => new S3PersistenceV1({ bucket: 'b', client }).s3client.config
  t.assert(config({ endpoint: 'http://localhost:9000' }).forcePathStyle === true, 'another store')
  t.assert(config({ endpoint: 'https://acc.r2.cloudflarestorage.com' }).forcePathStyle === true, 'a hosted store')
  t.assert(config({}).forcePathStyle === false, 'AWS S3')
  t.assert(config({ endpoint: 'https://s3.eu-central-1.amazonaws.com' }).forcePathStyle === false, 'an AWS endpoint')
  t.assert(config({ endpoint: 'http://localhost:9000', forcePathStyle: false }).forcePathStyle === false, 'configured')
  t.assert(config({ forcePathStyle: true }).forcePathStyle === true, 'configured on AWS')
  t.assert(await config({ endpoint: 'http://localhost:9000' }).region() === 'us-east-1', 'the region of another store')
  t.assert(await config({ endpoint: 'http://localhost:9000', region: 'garage' }).region() === 'garage', 'a configured region')
}

/**
 * The SDK retries a request that fails, not a download that breaks off after the response began:
 * `retrieve` fetches such an object once more.
 *
 * @param {t.TestCase} tc
 */
export const testS3RetrieveBrokenDownload = async tc => {
  /** @type {types.Asset} */
  const asset = { type: 'asset:ydoc:v1', update: prng.uint8Array(tc.prng, 100_000) }
  const file = buffer.encodeAny(asset)
  let requests = 0
  let breaks = 1
  // a store that sends the first kilobyte of the object, then drops the connection
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': file.length })
    if (++requests > breaks) {
      res.end(file)
    } else {
      res.write(file.subarray(0, 1000), () => req.socket.destroy())
    }
  })
  await promise.create(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  try {
    const port = /** @type {net.AddressInfo} */ (server.address()).port
    const plugin = new S3PersistenceV1({ bucket: 'b', client: { endpoint: `http://127.0.0.1:${port}`, credentials: { accessKeyId: 'a', secretAccessKey: 'b' } } })
    /** @type {types.AssetId} */
    const assetId = { type: 'id:ydoc:v1', org: tc.testName, docid: 'index', branch: 'main', t: '1-0', gc: true }
    /** @type {import('@y/hub/plugins/s3').RetrievableS3Asset} */
    const ref = { type: 'asset:retrievable:v1', plugin: 'S3Persistence:v1' }
    t.compare(await plugin.retrieve(assetId, ref), asset, 'the object was fetched once more')
    t.assert(requests === 2)
    requests = 0
    breaks = 2
    await t.failsAsync(() => plugin.retrieve(assetId, ref))
    t.assert(requests === 2, 'but only once')
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

/**
 * `delete` defers the erase by `deleteDelay` so in-flight readers can still fetch the object -
 * production keeps the 10s default, tests set 0 to run the deferred path immediately.
 *
 * @param {t.TestCase} tc
 */
export const testS3DeleteDelay = async tc => {
  const plugin = new S3PersistenceV1({ ...s3TestConf(), deleteDelay: 0 })
  /** @type {types.AssetId} */
  const assetId = { type: 'id:ydoc:v1', org: tc.testName, docid: 'index', branch: 'main', t: '1-0', gc: true }
  /** @type {types.Asset} */
  const asset = { type: 'asset:ydoc:v1', update: new Uint8Array([1, 2, 3]) }
  const ref = /** @type {import('@y/hub/plugins/s3').RetrievableS3Asset} */ (await plugin.store(assetId, asset))
  t.compare(await plugin.retrieve(assetId, ref), asset, 'the object is there before the delete')
  t.assert(await plugin.delete(assetId, ref), 'the erase was scheduled')
  await promise.untilAsync(async () => await plugin.retrieve(assetId, ref) === null, 5000)
}

/**
 * `postgresOptions` reach the postgres client: a `statement_timeout` set via `connection` cancels
 * a statement that runs longer.
 *
 * @param {t.TestCase} _tc
 */
export const testPostgresOptions = async _tc => {
  const pers = await createPersistence(postgresUrl, [], { ...postgresOptions, max: 1, connection: { statement_timeout: 100 } })
  try {
    const err = await pers.sql`SELECT pg_sleep(1)`.then(() => null, err => err)
    t.assert(err?.code === '57014', 'the statement was canceled by statement_timeout')
  } finally {
    await pers.destroy()
  }
}

/**
 * The SDK's `requestHandler.socketTimeout` (yhub's default: 60s) aborts a request whose socket
 * goes quiet. Without it, a store that accepts but never answers would hang the request forever.
 *
 * @param {t.TestCase} _tc
 */
export const testS3RequestTimeout = async _tc => {
  /** @type {Array<net.Socket>} */
  const sockets = []
  const server = net.createServer(socket => { sockets.push(socket) })
  await promise.create(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  try {
    const port = /** @type {net.AddressInfo} */ (server.address()).port
    const defaults = new S3PersistenceV1(s3TestConf())
    await defaults.init()
    t.assert(/** @type {any} */ (defaults.s3client.config.requestHandler).httpHandlerConfigs().socketTimeout === 60_000, 'the default')
    const plugin = new S3PersistenceV1({
      ...s3TestConf(),
      client: { ...s3ClientConfFromEnv(), endpoint: `http://127.0.0.1:${port}`, maxAttempts: 1, requestHandler: { socketTimeout: 200 } }
    })
    const start = time.getUnixTime()
    await t.failsAsync(() => plugin.init())
    t.assert(time.getUnixTime() - start < 2000, 'the hung request was aborted')
  } finally {
    sockets.forEach(socket => socket.destroy())
    server.close()
  }
}
