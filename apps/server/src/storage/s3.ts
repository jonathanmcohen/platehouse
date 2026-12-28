// The S3 blob store. An outage leaves it as StoreUnavailable and is never taken for a missing file. Every byte Platehouse
// keeps lives in the bucket under the key layout in keys.ts, and reaches a
// browser or a slicer only through the app: there are no presigned URLs here
// or anywhere, so no bucket credential or signed query reaches a browser or a slicer.
//
// Failures leave this module as StoreUnavailable (the store cannot be reached
// or timed out), BlobNotFound (only a 404 NoSuchKey on a read; any other 404,
// such as NoSuchBucket, is a StoreError) or StoreError (the store refused, or
// a stored object failed its size check); see errors.ts. None carries a
// secret.
import { createHash } from "node:crypto";
import { PassThrough, pipeline, Readable, Transform } from "node:stream";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { Config } from "../config.js";
import { BlobNotFound, StoreError, StoreUnavailable, s3Code, toStoreError } from "./errors.js";
import { isBlobKey } from "./keys.js";
import { readVersioning, type VersioningState } from "./versioning.js";

export type { VersioningState };
export { BlobNotFound, StoreError, StoreUnavailable };

export interface BlobStoreOptions {
  /** Attempts per S3 call, the first included; the SDK backs off between. Default 3. */
  maxAttempts?: number;
  /** Time allowed to open a connection to the store. Default 5000 ms. */
  connectionTimeoutMs?: number;
  /**
   * Time a request may go without any data moving on its socket. Default
   * 60000 ms. There is no limit on a whole request: a large part on a slow
   * link may take long while it keeps moving.
   */
  socketTimeoutMs?: number;
}

export interface BlobStore {
  /**
   * Uploads a stream to key, hashing it as it goes (lib-storage, multipart for
   * large bodies). Then HEADs the object: when its size or the bytes read
   * differ from size, the object is deleted and a StoreError with code
   * SizeMismatch is thrown; when the HEAD itself fails, the object is deleted
   * too. A failure of the source stream itself is rethrown as it is; a store
   * failure partway through a multipart upload is StoreUnavailable or
   * StoreError, never the stream teardown that follows it.
   */
  putBlob(
    stream: Readable,
    opts: { key: string; size: number; contentType: string },
  ): Promise<{ sha256: Buffer; size: number }>;
  /**
   * The object's bytes. BlobNotFound when the key does not exist (S3 404
   * NoSuchKey); any other 404, a missing bucket for one, is a StoreError.
   * A failure while the bytes are read (the connection dropped, or no data
   * moved for socketTimeoutMs) is the stream's error, mapped the same way:
   * StoreUnavailable for an outage, never the SDK's own error. The object's
   * size, as the store's Content-Length gave it, is objectSize(stream), so
   * a reader can refuse an object that is not the size it recorded before
   * it sends anything.
   */
  getBlobStream(key: string): Promise<Readable>;
  /**
   * The object's bytes from start up to, not including, end (an HTTP Range
   * request), for a reader that needs only part of a large object: the
   * description re-conversion reads a .3mf's MakerWorld text this way
   * (#357). Errors as getBlobStream's, so a missing key is BlobNotFound and
   * an outage StoreUnavailable, while the bytes are read too; a range the
   * store refuses is a StoreError. The object's total size, from the store's
   * Content-Range, is objectSize(stream), as for getBlobStream. An answer
   * whose Content-Range is missing or malformed, starts anywhere but start,
   * or runs past end - 1 is refused with StoreError(GetObject, RangeIgnored):
   * the store did not honour the range. So is one that stops short of end - 1
   * although the object goes on. Only a well-formed answer from start that
   * stops at the object's last byte, short of end - 1 (the object really ends
   * inside the range), is refused with StoreError(GetObject, SizeMismatch),
   * which is about the one object. Either way the body is destroyed, and only
   * an answer for exactly the range asked for is returned. The bytes are
   * counted as they are read: a body longer than its Content-Range is the
   * stream's error, StoreError(GetObject, RangeIgnored), before any byte past
   * the range is passed on, and a body that ends short of it is the same
   * error. A start or end that is not a whole number, or a range that is
   * empty or runs backwards, is a RangeError, thrown before anything is sent.
   * With a signal, an abort ends the request, and the bytes while they are
   * read, with an AbortError (never a store error, so a stopped read never
   * reads as an outage); a signal already aborted sends nothing (#381).
   */
  getBlobRange(
    key: string,
    start: number,
    end: number,
    opts?: { signal?: AbortSignal },
  ): Promise<Readable>;
  /**
   * Resolves when the object is in the bucket, asking with a HeadObject, which
   * sends no body, to the object's size as the store's Content-Length gave it
   * (undefined when it gave none), so a reader can refuse an object that is
   * not the size it recorded, as it does for getBlobStream with objectSize
   * (issue #164). A HEAD reply carries no error code, so S3 answers a missing
   * key and a missing bucket with the same bare 404: that is a StoreError
   * (HeadObject, NotFound, 404), never BlobNotFound, so a broken storage setup
   * is never reported as a missing file. An outage is StoreUnavailable.
   */
  headBlob(key: string): Promise<number | undefined>;
  /** Deletes the keys; a key already gone is not an error, so a purge can be retried. */
  deleteBlobs(keys: readonly string[]): Promise<void>;
  /** Every object under prefix, following continuation tokens to the end. */
  listPrefix(prefix: string): Promise<Array<{ key: string; size: number }>>;
  /**
   * One page of the objects under prefix, at most maxKeys of them (the
   * store's own limit, 1000 on S3, when left out), each with the time it was
   * last written, and the token for the next page, or undefined on the last.
   */
  listPage(
    prefix: string,
    opts?: { token?: string | undefined; maxKeys?: number },
  ): Promise<{ objects: ListedObject[]; next: string | undefined }>;
  /** The bucket's versioning state, which the settings page warns about when off. */
  readVersioning(): Promise<VersioningState>;
  /**
   * Checks that the store takes a write: puts a few bytes at WRITE_CHECK_KEY,
   * then deletes them, by the version written when the store returns one
   * (see WRITE_CHECK_KEY). The key is fixed and outside models/, so neither the
   * reconciliation count nor the orphan sweep (both look only under models/)
   * ever sees it, and no caller can name a key outside the blob layout. A
   * failure is StoreUnavailable or StoreError, as for putBlob.
   */
  checkWrite(): Promise<void>;
  /** Closes the client's sockets. */
  destroy(): void;
}

/** An object as a listing returns it. */
export interface ListedObject {
  key: string;
  size: number;
  /** When the object was last written; undefined if the store did not say. */
  lastModified: Date | undefined;
}

/**
 * The one key outside the blob layout the store writes: checkWrite's, put
 * and deleted again at once. On a bucket with versioning on the
 * check deletes the exact version it wrote (the VersionId PutObject returns),
 * which removes it for good and leaves no delete marker, so the checks do not
 * pile up old versions for the retention period. On an unversioned bucket it
 * deletes by key, and a copy left by a delete that failed is overwritten by
 * the next check, so there is never more than one. A key that may not delete
 * a version (s3:DeleteObjectVersion), or a provider that refuses a delete by
 * version, gets a plain delete instead, which on a versioned bucket leaves
 * the check's version and a delete marker until the retention period ends;
 * the same goes for a delete that fails, whose version stays as a noncurrent
 * one once the next check writes over it.
 */
export const WRITE_CHECK_KEY = "checks/write-check";

const objectSizes = new WeakMap<Readable, number>();

/**
 * Records the object size the store reported for a stream it opened, and
 * returns the stream. getBlobStream calls it; a test's stand-in store may
 * too, to hand out a stream the way the real one does.
 */
export function reportObjectSize(stream: Readable, size: number | undefined): Readable {
  if (size !== undefined) objectSizes.set(stream, size);
  return stream;
}

/**
 * The size of the object a getBlobStream stream reads, as the store's
 * GetObject answer gave it (its Content-Length); undefined for a stream the
 * store did not open, or when the store sent no length. A restored older
 * version of an object, or a write to the bucket behind the app's back,
 * makes this differ from the size the database recorded (PR #156 security
 * review).
 */
export function objectSize(stream: Readable): number | undefined {
  return objectSizes.get(stream);
}

// DeleteObjects takes at most 1000 keys per request.
const DELETE_BATCH = 1000;

/**
 * The body of a GetObject, with a failure partway through it (a socket reset
 * or the idle timeout while a bucket restarts) mapped by toStoreError, as a
 * failure of the call itself is. Without this the SDK's raw stream error
 * reaches the reader, which cannot tell a store outage from anything else.
 * A body that closes before its end with no error is an outage too.
 * Destroying the returned stream destroys the body, closing its socket.
 */
function withStoreErrors(body: Readable, operation: string): Readable {
  const out = new PassThrough();
  body.on("error", (err) => out.destroy(toStoreError(err, operation)));
  body.on("close", () => {
    if (!body.readableEnded) out.destroy(new StoreUnavailable(operation, "PrematureClose"));
  });
  out.on("close", () => body.destroy());
  body.pipe(out);
  return out;
}

/**
 * A range's body, passed through only while it holds exactly length bytes. A
 * chunk that would take it past length is refused before any of it is passed
 * on, and a clean end short of length is refused too, both as RangeIgnored:
 * the store did not send the range its Content-Range named. A failure of the
 * source reaches the reader as it is, and the count is not checked then.
 * Destroying the result destroys the source.
 */
function exactRange(source: Readable, length: number): Readable {
  let seen = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      if (seen > length) done(new StoreError("GetObject", "RangeIgnored"));
      else done(null, chunk);
    },
    flush(done) {
      done(seen < length ? new StoreError("GetObject", "RangeIgnored") : null);
    },
  });
  pipeline(source, counted, () => {
    // An error reaches the reader through counted, which pipeline destroys
    // with it; this callback only keeps pipeline from throwing.
  });
  return counted;
}

function assertBlobKey(key: string, fn: string): void {
  if (!isBlobKey(key)) {
    throw new TypeError(`${fn}: key is not in the models/<modelId>/<blobId> layout`);
  }
}

/** What a read stopped by its caller's signal fails with. */
function abortError(): Error {
  const err = new Error("The read was stopped");
  err.name = "AbortError";
  return err;
}

export function createBlobStore(s3: Config["s3"], options: BlobStoreOptions = {}): BlobStore {
  const bucket = s3.bucket;
  const client = new S3Client({
    endpoint: s3.endpoint,
    region: s3.region,
    forcePathStyle: s3.forcePathStyle,
    credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey },
    maxAttempts: options.maxAttempts ?? 3,
    // socketTimeout is the idle timeout. requestTimeout in this SDK is a timer
    // on the whole request that only logs a warning unless asked to throw, so
    // it is left unset (read in @smithy/node-http-handler 4.14.2).
    requestHandler: {
      connectionTimeout: options.connectionTimeoutMs ?? 5_000,
      socketTimeout: options.socketTimeoutMs ?? 60_000,
    },
    // Checksums only where the S3 API requires one. The SDK's default adds
    // CRC checksums to every upload, which not every S3-compatible store
    // accepts; the sha256 Platehouse records is computed here instead.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });

  async function deleteQuietly(key: string): Promise<void> {
    try {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    } catch {
      // The caller is already failing with the reason that matters; a key
      // left behind here is found by reconciling the bucket against the file rows.
    }
  }

  return {
    async putBlob(stream, { key, size, contentType }) {
      assertBlobKey(key, "putBlob");
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new TypeError("putBlob: size must be a whole number of bytes, 0 or more");
      }
      if (contentType === "") throw new TypeError("putBlob: contentType must not be empty");

      const hash = createHash("sha256");
      let read = 0;
      let sourceError: unknown;
      const hasher = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          hash.update(chunk);
          read += chunk.length;
          done(null, chunk);
        },
      });
      // Only a failure the source raised itself counts. When the upload stops
      // reading partway (a part refused, an outage), lib-storage closes its
      // iterator over the hasher, which destroys the hasher, and pipeline()
      // then destroys the source with an error of its own (an AbortError or
      // ERR_STREAM_PREMATURE_CLOSE, by Node version). That error arrives after
      // the hasher is already destroyed; the upload's error is the real one.
      stream.once("error", (err) => {
        if (!hasher.destroyed) sourceError ??= err;
      });
      pipeline(stream, hasher, () => {
        // Errors are taken from the source's own listener above and from the
        // upload; this callback only keeps pipeline from throwing.
      });

      const upload = new Upload({
        client,
        params: { Bucket: bucket, Key: key, Body: hasher, ContentType: contentType },
        leavePartsOnError: false,
      });
      try {
        await upload.done();
      } catch (err) {
        hasher.destroy();
        if (sourceError !== undefined) throw sourceError;
        throw toStoreError(err, "PutObject");
      }
      if (sourceError !== undefined) {
        await deleteQuietly(key);
        throw sourceError;
      }

      let stored: number | undefined;
      try {
        const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        stored = head.ContentLength;
      } catch (err) {
        // The upload went through, so an object may be in the bucket that no
        // caller will record; remove it as the size-mismatch path does.
        await deleteQuietly(key);
        throw toStoreError(err, "HeadObject");
      }
      if (stored !== size || read !== size) {
        await deleteQuietly(key);
        throw new StoreError("PutObject", "SizeMismatch");
      }
      return { sha256: hash.digest(), size: read };
    },

    async getBlobStream(key) {
      let body: unknown;
      let length: number | undefined;
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        body = out.Body;
        length = out.ContentLength;
      } catch (err) {
        throw toStoreError(err, "GetObject", { notFound: true });
      }
      if (!(body instanceof Readable)) throw new StoreError("GetObject", "NoBody");
      return reportObjectSize(withStoreErrors(body, "GetObject"), length);
    },

    async getBlobRange(key, start, end, opts = {}) {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
        throw new RangeError("getBlobRange: the range must be whole byte offsets with start < end");
      }
      const { signal } = opts;
      if (signal?.aborted) throw abortError();
      let body: unknown;
      let contentRange: string | undefined;
      try {
        const out = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=${start}-${end - 1}` }),
          signal ? { abortSignal: signal } : {},
        );
        body = out.Body;
        contentRange = out.ContentRange;
      } catch (err) {
        if (signal?.aborted) throw abortError();
        throw toStoreError(err, "GetObject", { notFound: true });
      }
      if (!(body instanceof Readable)) throw new StoreError("GetObject", "NoBody");
      // A store that ignored the Range sends the whole object with no
      // Content-Range (or another one): refuse it, so a caller never takes
      // bytes from the wrong place as the range it asked for. A well-formed
      // answer from the right start that stops short at the object's last
      // byte is S3 cutting the range there: the object is shorter than asked,
      // which is about the one object, not the store. One that stops short
      // anywhere else is the store not honouring the range.
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange ?? "");
      const first = match ? Number(match[1]) : Number.NaN;
      const last = match ? Number(match[2]) : Number.NaN;
      const total = match ? Number(match[3]) : Number.NaN;
      const wellFormed =
        first === start && Number.isSafeInteger(total) && last >= first && last < total;
      if (!wellFormed || last > end - 1) {
        body.destroy();
        throw new StoreError("GetObject", "RangeIgnored");
      }
      if (last < end - 1) {
        body.destroy();
        const objectEnds = last === total - 1 && total < end;
        throw new StoreError("GetObject", objectEnds ? "SizeMismatch" : "RangeIgnored");
      }
      const out = reportObjectSize(
        exactRange(withStoreErrors(body, "GetObject"), last - first + 1),
        total,
      );
      if (signal) {
        const onAbort = () => out.destroy(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
        out.once("close", () => signal.removeEventListener("abort", onAbort));
      }
      return out;
    },

    async headBlob(key) {
      try {
        const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return head.ContentLength;
      } catch (err) {
        throw toStoreError(err, "HeadObject");
      }
    },

    async deleteBlobs(keys) {
      for (const key of keys) assertBlobKey(key, "deleteBlobs");
      for (let i = 0; i < keys.length; i += DELETE_BATCH) {
        const batch = keys.slice(i, i + DELETE_BATCH);
        let errors: Array<{ Code?: string | undefined }> | undefined;
        try {
          const out = await client.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
            }),
          );
          errors = out.Errors;
        } catch (err) {
          throw toStoreError(err, "DeleteObjects");
        }
        const first = errors?.[0];
        if (first) throw new StoreError("DeleteObjects", s3Code({ Code: first.Code }));
      }
    },

    async listPrefix(prefix) {
      const objects: Array<{ key: string; size: number }> = [];
      let token: string | undefined;
      do {
        try {
          const out = await client.send(
            new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
          );
          for (const o of out.Contents ?? []) {
            if (o.Key !== undefined) objects.push({ key: o.Key, size: o.Size ?? 0 });
          }
          token = out.IsTruncated ? out.NextContinuationToken : undefined;
        } catch (err) {
          throw toStoreError(err, "ListObjectsV2");
        }
      } while (token !== undefined);
      return objects;
    },

    async listPage(prefix, opts = {}) {
      try {
        const out = await client.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            ContinuationToken: opts.token,
            MaxKeys: opts.maxKeys,
          }),
        );
        const objects: ListedObject[] = [];
        for (const o of out.Contents ?? []) {
          if (o.Key === undefined) continue;
          objects.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified });
        }
        return { objects, next: out.IsTruncated ? out.NextContinuationToken : undefined };
      } catch (err) {
        throw toStoreError(err, "ListObjectsV2");
      }
    },

    readVersioning() {
      return readVersioning(client, bucket);
    },

    async checkWrite() {
      let versionId: string | undefined;
      try {
        const out = await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: WRITE_CHECK_KEY,
            Body: "platehouse write check\n",
            ContentType: "text/plain; charset=utf-8",
          }),
        );
        versionId = out.VersionId;
      } catch (err) {
        throw toStoreError(err, "PutObject");
      }
      if (versionId !== undefined && versionId !== "") {
        try {
          await client.send(
            new DeleteObjectCommand({ Bucket: bucket, Key: WRITE_CHECK_KEY, VersionId: versionId }),
          );
          return;
        } catch (err) {
          const mapped = toStoreError(err, "DeleteObject");
          // An outage fails the check. A refusal (a key without permission
          // to delete a version, a provider that does not implement it) falls
          // through to the plain delete below.
          if (mapped instanceof StoreUnavailable) throw mapped;
        }
      }
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: WRITE_CHECK_KEY }));
      } catch (err) {
        throw toStoreError(err, "DeleteObject");
      }
    },

    destroy() {
      client.destroy();
    },
  };
}
