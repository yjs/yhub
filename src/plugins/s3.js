import * as t from '../types.js'
import * as s from 'lib0/schema'
import * as buffer from 'lib0/buffer'
import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand
} from '@aws-sdk/client-s3'
import { logger } from '../logger.js'

const log = logger.child({ module: 's3' })

/**
 * @typedef {object} S3Conf
 * @property {string} bucket
 * @property {import('@aws-sdk/client-s3').S3ClientConfig} [client] The configuration of the
 * `S3Client` (`region`, `endpoint`, `credentials`, `forcePathStyle`, `maxAttempts`, ...), as
 * `@aws-sdk/client-s3` documents it. yhub adds defaults of its own: for an `endpoint` other than
 * AWS S3, `region` is `us-east-1` and `forcePathStyle` is true; unless `requestHandler` is a
 * handler instance, its `socketTimeout` is 60000.
 * @property {boolean} [enable]
 * @property {true | Array<string>} [branches]
 * @property {boolean} [deleteVersions]
 * @property {number} [deleteDelay]
 */

export const $retrievableS3Asset = s.$object({
  type: s.$literal('asset:retrievable:v1'),
  plugin: s.$literal('S3Persistence:v1'),
  // object-store version id of the offloaded object, recorded so a versioned delete can target it
  versionId: s.$string.optional
})

/**
 * @typedef {s.Unwrap<typeof $retrievableS3Asset>} RetrievableS3Asset
 */

/**
 * Objects up to this size are stored with one request, larger ones in parts of this size - a proxy
 * in front of the store may refuse a large request body.
 */
const PART_SIZE = 5 * 1024 * 1024

/**
 * Whether `endpoint` is the url of a store other than AWS S3. An endpoint given in another form
 * (an object, a provider) is left to the SDK's default.
 *
 * @param {import('@aws-sdk/client-s3').S3ClientConfig['endpoint']} endpoint
 */
const isOtherStore = endpoint =>
  typeof endpoint === 'string' && !/(^|\.)amazonaws\.com(\.cn)?$/.test(URL.parse(endpoint)?.hostname ?? '')

/**
 * @implements {t.PersistencePlugin}
 */
export class S3PersistenceV1 {
  /**
   * @param {S3Conf} s3conf
   */
  constructor (s3conf) {
    this.bucket = s3conf.bucket
    this.enable = s3conf.enable ?? true
    this.branches = s3conf.branches ?? true
    this.deleteVersions = s3conf.deleteVersions ?? true
    this.deleteDelay = s3conf.deleteDelay ?? 10_000
    const client = s3conf.client ?? {}
    const otherStore = isOtherStore(client.endpoint)
    const handler = /** @type {any} */ (client.requestHandler)
    this.s3client = new S3Client({
      ...client,
      // for AWS S3 the region picks the endpoint, so the SDK looks it up (AWS_REGION, profiles).
      // Another store only finds it in the request signature, and nearly all of them take the one
      // minio and most tools sign with when none is configured. AWS_REGION is about AWS, not them.
      region: client.region ?? (otherStore ? 'us-east-1' : undefined),
      // as minio does: AWS S3 serves a bucket by host name (bucket.s3.amazonaws.com), most other
      // stores only by path (store.example.com/bucket) - they would need a dns entry per bucket
      forcePathStyle: client.forcePathStyle ?? otherStore,
      // the SDK waits forever on a socket that went silent - and with it the compaction or the
      // initial sync that needs the request
      requestHandler: typeof handler?.handle === 'function' ? handler : { socketTimeout: 60_000, ...handler }
    })
  }

  /**
   * @return {'S3Persistence:v1'}
   */
  get pluginid () {
    return 'S3Persistence:v1'
  }

  async init () {
    log.info({ bucket: this.bucket }, 'checking if S3 bucket exists')
    try {
      await this.s3client.send(new HeadBucketCommand({ Bucket: this.bucket }))
      log.info({ bucket: this.bucket }, 'S3 bucket already exists')
    } catch (e) {
      if (/** @type {any} */ (e)?.$metadata?.httpStatusCode !== 404) throw e
      log.info({ bucket: this.bucket }, 'creating S3 bucket')
      // outside us-east-1, AWS refuses a bucket without a location on a regional endpoint
      const region = await this.s3client.config.region()
      await this.s3client.send(new CreateBucketCommand({
        Bucket: this.bucket,
        CreateBucketConfiguration: region === 'us-east-1' ? undefined : { LocationConstraint: /** @type {any} */ (region) }
      }))
      log.info({ bucket: this.bucket }, 'S3 bucket created')
    }
  }

  /**
   * @param {t.AssetId} assetId
   * @param {t.Asset} asset
   * @return {Promise<RetrievableS3Asset?>}
   */
  async store (assetId, asset) {
    if (this.enable && (this.branches === true || this.branches.includes(assetId.branch))) {
      const path = t.assetIdToString(assetId)
      const res = await this._put(path, buffer.encodeAny(asset)).catch(err => {
        log.error({ err, path }, 'error storing object')
        throw err
      })
      /** @type {RetrievableS3Asset} */
      const reference = {
        type: 'asset:retrievable:v1',
        plugin: this.pluginid
      }
      if (typeof res.VersionId === 'string') {
        reference.versionId = res.VersionId
      }
      return reference
    }
    return null
  }

  /**
   * Store `file` at `path`: with one request up to `PART_SIZE`, as a multipart upload beyond - the
   * way `@aws-sdk/lib-storage` does it, one part after the other.
   *
   * @param {string} path
   * @param {Uint8Array} file
   * @return {Promise<{ VersionId?: string }>}
   */
  async _put (path, file) {
    const Bucket = this.bucket
    const Key = path
    if (file.length <= PART_SIZE) {
      return this.s3client.send(new PutObjectCommand({ Bucket, Key, Body: file }))
    }
    // the parts carry the checksum the SDK computes by default, so the upload must announce it
    const checksum = await this.s3client.config.requestChecksumCalculation() === 'WHEN_SUPPORTED'
    const { UploadId } = await this.s3client.send(new CreateMultipartUploadCommand({ Bucket, Key, ChecksumAlgorithm: checksum ? 'CRC32' : undefined }))
    try {
      const Parts = []
      for (let PartNumber = 1; (PartNumber - 1) * PART_SIZE < file.length; PartNumber++) {
        const Body = file.subarray((PartNumber - 1) * PART_SIZE, PartNumber * PART_SIZE)
        const { ETag, ChecksumCRC32 } = await this.s3client.send(new UploadPartCommand({ Bucket, Key, UploadId, PartNumber, Body }))
        Parts.push({ ETag, PartNumber, ChecksumCRC32 })
      }
      return await this.s3client.send(new CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts } }))
    } catch (e) {
      // the uploaded parts are billed until the upload is aborted
      await this.s3client.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }))
        .catch(err => log.error({ err, path }, 'error aborting multipart upload'))
      throw e
    }
  }

  /**
   * @param {t.AssetId} assetId
   * @param {t.Asset} assetInfo
   * @return {Promise<t.Asset?>}
   */
  async retrieve (assetId, assetInfo) {
    if ($retrievableS3Asset.check(assetInfo)) {
      const path = t.assetIdToString(assetId)
      const data = await this._get(path).catch(err => {
        log.error({ err, path }, 'error retrieving object')
        throw err
      })
      return data && t.$asset.expect(buffer.decodeAny(data))
    }
    return null
  }

  /**
   * Download the object at `path`, null if there is none. The SDK retries a request that fails,
   * but not a download that breaks off after the response began - that one is fetched once more.
   *
   * @param {string} path
   * @param {boolean} [retry]
   * @return {Promise<Uint8Array?>}
   */
  async _get (path, retry = true) {
    let body
    try {
      body = (await this.s3client.send(new GetObjectCommand({ Bucket: this.bucket, Key: path }))).Body
    } catch (err) {
      if (/** @type {any} */ (err)?.name === 'NoSuchKey') return null
      throw err
    }
    try {
      return await /** @type {NonNullable<typeof body>} */ (body).transformToByteArray()
    } catch (err) {
      if (!retry) throw err
      log.warn({ err, path }, 'download of object broke off, fetching it once more')
      return this._get(path, false)
    }
  }

  /**
   * The erase is deferred by `deleteDelay` so that a reader that already resolved the reference
   * can still fetch the object. Keep it at 10 seconds or more - a shorter window races those
   * in-flight reads, which then fail to retrieve a document they were legitimately handed.
   *
   * @param {t.AssetId} assetId
   * @param {t.Asset} assetInfo
   * @return {Promise<boolean>}
   */
  async delete (assetId, assetInfo) {
    if (!$retrievableS3Asset.check(assetInfo)) {
      return false
    }
    const path = t.assetIdToString(assetId)
    const versionId = assetInfo.versionId
    setTimeout(() => {
      // delete at some point later, avoiding issues of clients pulling from stale data
      // @todo it would be nice to implement a worker that finds unused s3 docs and deletes them
      this._erase(path, versionId).catch(err => log.error({ err, path }, 'error deleting object'))
    }, this.deleteDelay)
    return true
  }

  /**
   * Remove the object at `path`. The SDK retries a transient failure - the erase is deferred and
   * unobserved, so a dropped connection would otherwise orphan the object. With `deleteVersions`
   * (the default) the version recorded on the reference is deleted directly; unrecorded versions
   * and the delete markers plain deletes leave on a versioned bucket are the operator's cleanup,
   * e.g. via bucket lifecycle rules.
   *
   * @param {string} path
   * @param {string} [versionId]
   */
  _erase (path, versionId) {
    return this.s3client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: path, VersionId: this.deleteVersions ? versionId : undefined }))
  }
}
