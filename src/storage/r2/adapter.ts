import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import {
  assertNamespace,
  assertSafeKey,
  type BackupStorageAdapter,
  BackupStorageError,
  type BackupStorageErrorCode,
  type StoredObjectInfo,
} from "../../core/storage.js";

const MIB = 1024 * 1024;
/** Single PutObject accepts up to 5 GiB less 5 MiB. Larger objects use multipart upload. */
const SINGLE_PUT_LIMIT = 4 * 1024 * MIB;
const PART_SIZE = 128 * MIB;
/** Multipart uploads allow at most 10,000 parts. */
const MAX_PARTS = 10_000;
const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 200;
/** Listing and aborting rounds for `abortUploads`. A round aborts what the listing showed. */
const ABORT_ROUNDS = 3;
const WRITE_ID = "write-id";

/** The only SDK surface the adapter uses. */
type R2SendClient = {
  send(command: object, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
};

export type CloudflareR2Options = {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  namespace: string;
};

type R2AdapterOptions = CloudflareR2Options & {
  client?: R2SendClient;
  limits?: { singlePutBytes?: number; partBytes?: number };
};

type SdkError = { name?: string; $metadata?: { httpStatusCode?: number } };

const statusOf = (error: unknown): number | undefined =>
  (error as SdkError | undefined)?.$metadata?.httpStatusCode;

const isMissing = (error: unknown) =>
  statusOf(error) === 404 || (error as SdkError | undefined)?.name === "NotFound";

/** Transient: network failure (no HTTP status), 429, or 5xx. Aborts are never transient. */
const isTransient = (error: unknown) => {
  if ((error as SdkError | undefined)?.name === "AbortError") {
    return false;
  }
  const status = statusOf(error);
  return status === undefined || status === 429 || status >= 500;
};

const r2Error = (code: BackupStorageErrorCode, message: string) =>
  new BackupStorageError(code, message);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Cloudflare R2 over the S3 API. Writes use `If-None-Match: *` so the object is created only if
 * the key is absent. An ambiguous write is reconciled by HEAD and the `write-id` metadata.
 */
export const createR2BackupStorageForTesting = (
  options: R2AdapterOptions,
): BackupStorageAdapter => {
  assertNamespace(options.namespace);
  const sdk: R2SendClient =
    options.client ??
    new S3Client({
      region: "auto",
      endpoint: `https://${options.accountId}.r2.cloudflarestorage.com`,
      forcePathStyle: true,
      // The adapter retries transient failures itself and records them as ambiguous. SDK retries would
      // hide a committed write behind a later 412, so they are off.
      maxAttempts: 1,
      credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
      // R2 rejects some default SDK checksum headers; send checksums only when required.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  const Bucket = options.bucket;
  const singlePutLimit = options.limits?.singlePutBytes ?? SINGLE_PUT_LIMIT;
  const partBytes = options.limits?.partBytes ?? PART_SIZE;

  const call = <T>(command: object, signal?: AbortSignal) =>
    sdk.send(command, { abortSignal: signal }) as Promise<T>;

  const withRetry = async <T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (attempt >= MAX_ATTEMPTS || signal?.aborted || !isTransient(error)) {
          throw error;
        }
        await sleep(Math.random() * BASE_BACKOFF_MS * 2 ** attempt);
      }
    }
  };

  const abortUpload = (Key: string, UploadId: string) =>
    call(new AbortMultipartUploadCommand({ Bucket, Key, UploadId })).catch(() => undefined);

  /** Every in-progress upload whose key starts with `prefix`, across all listing pages. */
  const uploadsUnder = async (prefix: string): Promise<{ Key: string; UploadId: string }[]> => {
    const found: { Key: string; UploadId: string }[] = [];
    let KeyMarker: string | undefined;
    let UploadIdMarker: string | undefined;
    let truncated = true;
    while (truncated) {
      const page = await withRetry(() =>
        call<{
          Uploads?: { Key?: string; UploadId?: string }[];
          IsTruncated?: boolean;
          NextKeyMarker?: string;
          NextUploadIdMarker?: string;
        }>(new ListMultipartUploadsCommand({ Bucket, Prefix: prefix, KeyMarker, UploadIdMarker })),
      );
      for (const upload of page.Uploads ?? []) {
        if (upload.Key !== undefined && upload.UploadId !== undefined) {
          found.push({ Key: upload.Key, UploadId: upload.UploadId });
        }
      }
      truncated = page.IsTruncated === true;
      KeyMarker = page.NextKeyMarker;
      UploadIdMarker = page.NextUploadIdMarker;
    }
    return found;
  };

  /**
   * Decides the outcome of a conditional write whose response was lost or failed. Only a HEAD
   * showing this write's `write-id` proves success. A different `write-id` means another writer.
   */
  const reconcile = async (Key: string, writeId: string, size: number): Promise<void> => {
    const head = await call<{ ContentLength?: number; Metadata?: Record<string, string> }>(
      new HeadObjectCommand({ Bucket, Key }),
    ).catch((error: unknown) => {
      throw r2Error(
        "ambiguous",
        `Write to "${Key}" is ambiguous and HEAD failed: ${String(error)}`,
      );
    });
    if (head.Metadata?.[WRITE_ID] === writeId && head.ContentLength === size) {
      return;
    }
    if (head.Metadata?.[WRITE_ID] !== undefined && head.Metadata[WRITE_ID] !== writeId) {
      throw new BackupStorageError("exists", `Storage key "${Key}" already exists.`);
    }
    throw r2Error(
      "ambiguous",
      `Write to "${Key}" is ambiguous: no object with this write id was found.`,
    );
  };

  /** Maps a failed conditional write to its error, reconciling when the outcome is unknown. */
  const settleConditional = async (
    error: unknown,
    state: { ambiguous: boolean },
    Key: string,
    writeId: string,
    size: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (signal?.aborted) {
      throw signal.reason;
    }
    // A 404 on completion means the upload is gone: it completed, or it was aborted. Only the object decides.
    if (state.ambiguous || statusOf(error) === 404) {
      return reconcile(Key, writeId, size);
    }
    if (statusOf(error) === 412) {
      throw new BackupStorageError("exists", `Storage key "${Key}" already exists.`);
    }
    if (statusOf(error) === 409 || (error as SdkError).name === "ObjectLockedByBucketPolicy") {
      throw r2Error("locked", `Storage key "${Key}" is protected by a bucket lock.`);
    }
    throw error;
  };

  const putSingle = async (
    Key: string,
    sourceFile: string,
    size: number,
    writeId: string,
    signal?: AbortSignal,
  ) => {
    const state = { ambiguous: false };
    try {
      await withRetry(() => {
        const Body = createReadStream(sourceFile);
        return call(
          new PutObjectCommand({
            Bucket,
            Key,
            Body,
            ContentLength: size,
            Metadata: { [WRITE_ID]: writeId },
            IfNoneMatch: "*",
          }),
          signal,
        )
          .catch((error: unknown) => {
            if (isTransient(error)) {
              state.ambiguous = true;
            }
            throw error;
          })
          .finally(() => Body.destroy());
      }, signal);
    } catch (error) {
      await settleConditional(error, state, Key, writeId, size, signal);
    }
  };

  /**
   * Uploads in parts. The upload is created before any part and is known to the key only: a lost create
   * response leaves an upload that only `abortUploads` can find. Completion is conditional, so a fenced key
   * (see internal/engineering/coordination.md) refuses it. A definitive failure aborts the upload. An ambiguous completion is
   * never aborted here: it is decided by reading the object back.
   */
  const putMultipart = async (
    Key: string,
    sourceFile: string,
    size: number,
    writeId: string,
    signal?: AbortSignal,
  ) => {
    const created = await withRetry(
      () =>
        call<{ UploadId?: string }>(
          new CreateMultipartUploadCommand({ Bucket, Key, Metadata: { [WRITE_ID]: writeId } }),
          signal,
        ),
      signal,
    );
    const UploadId = created.UploadId;
    if (UploadId === undefined) {
      throw new Error(`R2 returned no upload id for "${Key}".`);
    }
    const partSize = Math.max(partBytes, Math.ceil(size / MAX_PARTS));
    const parts: { ETag?: string; PartNumber: number }[] = [];
    try {
      for (let start = 0, PartNumber = 1; start < size; start += partSize, PartNumber++) {
        const end = Math.min(start + partSize, size) - 1;
        const response = await withRetry(() => {
          const Body = createReadStream(sourceFile, { start, end });
          return call<{ ETag?: string }>(
            new UploadPartCommand({
              Bucket,
              Key,
              UploadId,
              PartNumber,
              Body,
              ContentLength: end - start + 1,
            }),
            signal,
          ).finally(() => Body.destroy());
        }, signal);
        parts.push({ ETag: response.ETag, PartNumber });
      }
      signal?.throwIfAborted();
    } catch (error) {
      // No completion was sent, so nothing can publish this upload.
      await abortUpload(Key, UploadId);
      throw signal?.aborted ? signal.reason : error;
    }
    const state = { ambiguous: false };
    try {
      await withRetry(
        () =>
          call(
            new CompleteMultipartUploadCommand({
              Bucket,
              Key,
              UploadId,
              MultipartUpload: { Parts: parts },
              IfNoneMatch: "*",
            }),
            signal,
          ).catch((error: unknown) => {
            // A cancelled completion may still commit, so it is ambiguous like a lost response.
            if (isTransient(error) || signal?.aborted === true) {
              state.ambiguous = true;
            }
            throw error;
          }),
        signal,
      );
    } catch (error) {
      if (!state.ambiguous) {
        await abortUpload(Key, UploadId);
      }
      await settleConditional(error, state, Key, writeId, size, signal);
    }
  };

  /**
   * Aborts every in-progress upload for `key`. Returns true only when a listing made after the aborts shows none.
   * Callers fence the key first, so a completion that is still in flight cannot publish.
   */
  const abortUploadsOf = async (Key: string): Promise<boolean> => {
    for (let round = 0; round < ABORT_ROUNDS; round++) {
      const open = (await uploadsUnder(Key)).filter((upload) => upload.Key === Key);
      if (open.length === 0) {
        return true;
      }
      await Promise.all(open.map((upload) => abortUpload(Key, upload.UploadId)));
    }
    return (await uploadsUnder(Key)).every((upload) => upload.Key !== Key);
  };

  /**
   * Replaces the object only while its ETag is `ifMatch`. One request, no adapter retry: a 412 is a
   * definitive refusal, and any other failure is an outcome the caller must resolve from the object.
   */
  const putConditional = async (
    Key: string,
    sourceFile: string,
    size: number,
    ifMatch: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (size > SINGLE_PUT_LIMIT) {
      throw r2Error(
        "invalid-key",
        `Conditional replacement of "${Key}" exceeds a single PutObject.`,
      );
    }
    const Body = createReadStream(sourceFile);
    try {
      await call(
        new PutObjectCommand({ Bucket, Key, Body, ContentLength: size, IfMatch: ifMatch }),
        signal,
      );
    } catch (error) {
      if (statusOf(error) === 412) {
        throw r2Error("changed", `Storage key "${Key}" changed since it was read.`);
      }
      if (statusOf(error) === 409 || (error as SdkError).name === "ObjectLockedByBucketPolicy") {
        throw r2Error("locked", `Storage key "${Key}" is protected by a bucket lock.`);
      }
      throw error;
    } finally {
      Body.destroy();
    }
  };

  return {
    name: "cloudflare-r2",
    namespace: options.namespace,
    // Historical disposable-bucket evidence is recorded in internal/engineering/r2.md.
    coordinationSafe: true,

    async put(key, sourceFile, putOptions) {
      assertSafeKey(key);
      const signal = putOptions.signal;
      signal?.throwIfAborted();
      const { size } = await stat(sourceFile);
      if ("ifMatch" in putOptions) {
        await putConditional(key, sourceFile, size, putOptions.ifMatch, signal);
        return { key, size };
      }
      const writeId = randomUUID();
      if (size > singlePutLimit) {
        await putMultipart(key, sourceFile, size, writeId, signal);
      } else {
        await putSingle(key, sourceFile, size, writeId, signal);
      }
      return { key, size };
    },

    async get(key, destinationFile, getOptions) {
      assertSafeKey(key);
      const signal = getOptions?.signal;
      const response = await withRetry(
        () =>
          call<{
            Body?: { transformToWebStream(): WebReadableStream };
            ContentLength?: number;
            ETag?: string;
          }>(new GetObjectCommand({ Bucket, Key: key }), signal),
        signal,
      ).catch((error: unknown) => {
        if (isMissing(error)) {
          throw new BackupStorageError("not-found", `Storage key "${key}" does not exist.`);
        }
        throw error;
      });
      if (response.Body === undefined || response.ContentLength === undefined) {
        throw new Error(`R2 returned no body for "${key}".`);
      }
      await mkdir(dirname(destinationFile), { recursive: true });
      const temp = join(dirname(destinationFile), `.tmp-${randomUUID()}`);
      try {
        await pipeline(
          Readable.fromWeb(response.Body.transformToWebStream()),
          createWriteStream(temp),
        );
        const written = (await stat(temp)).size;
        if (written !== response.ContentLength) {
          throw new Error(
            `Downloaded ${written} bytes for "${key}", expected ${response.ContentLength}.`,
          );
        }
        signal?.throwIfAborted();
        await rename(temp, destinationFile);
        return { key, size: written, etag: response.ETag };
      } finally {
        await unlink(temp).catch(() => undefined);
      }
    },

    async stat(key) {
      assertSafeKey(key);
      try {
        const head = await withRetry(() =>
          call<{ ContentLength?: number }>(new HeadObjectCommand({ Bucket, Key: key })),
        );
        if (head.ContentLength === undefined) {
          throw new Error(`R2 returned no size for "${key}".`);
        }
        return { key, size: head.ContentLength };
      } catch (error) {
        if (isMissing(error)) {
          return null;
        }
        throw error;
      }
    },

    async *list(prefix) {
      const base = prefix.replace(/\/+$/, "");
      const Prefix = base === "" ? undefined : `${base}/`;
      let ContinuationToken: string | undefined;
      do {
        const page = await withRetry(() =>
          call<{
            Contents?: { Key?: string; Size?: number }[];
            NextContinuationToken?: string;
          }>(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken })),
        );
        for (const item of page.Contents ?? []) {
          if (item.Key !== undefined) {
            yield { key: item.Key, size: item.Size ?? 0 } satisfies StoredObjectInfo;
          }
        }
        ContinuationToken = page.NextContinuationToken;
      } while (ContinuationToken !== undefined);
    },

    async delete(key) {
      assertSafeKey(key);
      await withRetry(() => call(new DeleteObjectCommand({ Bucket, Key: key })));
    },

    async *listUploads(prefix) {
      for (const upload of await uploadsUnder(prefix)) {
        yield upload.Key;
      }
    },

    abortUploads(key) {
      assertSafeKey(key);
      return abortUploadsOf(key);
    },
  };
};

export const cloudflareR2BackupStorage = (options: CloudflareR2Options): BackupStorageAdapter =>
  createR2BackupStorageForTesting(options);
