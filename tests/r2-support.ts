/**
 * Support for tests/r2-*.test.ts: a file-backed model of the documented R2 semantics that several processes
 * share, an SDK-shaped client over that model (so the real R2 adapter runs against it), and a child entry point.
 * A child runs holder steps and then sends itself SIGKILL at a named point, so the parent test recovers from a
 * real process death.
 *
 * Run as a child: `bun tests/r2-support.ts <root> <dir> <scenario> <snapshotId>`.
 *
 * The model applies every operation under a directory lock, so a condition is evaluated against the committed
 * object. Operations are applied in the model whether or not the client still waits for the response: hooks run
 * after an operation was applied, which models a lost response. Late commits of abandoned requests that the
 * client never awaits are modelled by holding an operation before it is applied (see `beforeApply`).
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireLease, releaseLease } from "../src/core/coordination.js";
import type { BackupManifest } from "../src/core/manifest.js";
import { sha256Text } from "../src/core/manifest.js";
import {
  commitSnapshot,
  deleteSnapshot,
  reserveSnapshot,
  type SnapshotContext,
  type SnapshotDraft,
  uploadArtifact,
  uploadManifest,
} from "../src/core/snapshots.js";
import {
  type BackupStorageAdapter,
  BackupStorageError,
  type StoredObjectInfo,
} from "../src/core/storage.js";
import { createR2BackupStorageForTesting } from "../src/storage/r2/adapter.js";

export const NS = "r2/prod";
/** Child holders take a short lease; the parent recovers with a clock past its expiry and the skew margin. */
export const CHILD_TTL_MS = 1_000;
/** Test-only sizes: bodies above 1000 bytes use multipart, with 512-byte parts. The model does not enforce R2 minimums. */
export const TEST_LIMITS = { singlePutBytes: 1_000, partBytes: 512 };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const etagOf = (body: Buffer) => `"${createHash("sha256").update(body).digest("hex")}"`;
const isNotFound = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** A refusal or failure the model reports with an HTTP status, as the service does. */
export class ModelFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
  }
}

type Cond = { ifNoneMatch?: boolean; ifMatch?: string; writeId?: string };
type UploadMeta = { key: string; writeId?: string };

export class FileR2Model {
  /**
   * `staleListings`: after an upload is aborted, ListMultipartUploads keeps showing it for this many listings,
   * as a delayed listing would. Its later requests then return NoSuchUpload.
   */
  constructor(
    readonly root: string,
    readonly options: { staleListings?: number } = {},
  ) {}

  private objectPath(key: string): string {
    return join(this.root, "objects", encodeURIComponent(key));
  }

  private metaPath(key: string): string {
    return join(this.root, "meta", encodeURIComponent(key));
  }

  /** Serializes operations. A holder is never killed inside this section. */
  private async locked<T>(fn: () => Promise<T>): Promise<T> {
    const lock = join(this.root, "lock");
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await sleep(1);
      }
    }
    try {
      return await fn();
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }

  private async readFileOrUndefined(path: string): Promise<Buffer | undefined> {
    try {
      return await readFile(path);
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  private async read(key: string): Promise<Buffer | undefined> {
    return this.readFileOrUndefined(this.objectPath(key));
  }

  private async writeTemp(body: Buffer | string): Promise<string> {
    const temp = join(this.root, "tmp", randomUUID());
    await writeFile(temp, body);
    return temp;
  }

  private async commit(key: string, body: Buffer, writeId?: string): Promise<void> {
    await rename(await this.writeTemp(body), this.objectPath(key));
    await writeFile(this.metaPath(key), JSON.stringify({ writeId: writeId ?? null }));
  }

  /** Conditional or unconditional create/replace of one object, evaluated at commit. */
  async putObject(key: string, body: Buffer, cond: Cond = {}): Promise<void> {
    await this.locked(async () => {
      const current = await this.read(key);
      if (
        cond.ifMatch !== undefined &&
        (current === undefined || etagOf(current) !== cond.ifMatch)
      ) {
        throw new ModelFailure(412, "PreconditionFailed");
      }
      if (cond.ifNoneMatch && current !== undefined) {
        throw new ModelFailure(412, "PreconditionFailed");
      }
      await this.commit(key, body, cond.writeId);
    });
  }

  async headObject(key: string): Promise<{ size: number; writeId?: string } | undefined> {
    return this.locked(async () => {
      const body = await this.read(key);
      if (body === undefined) return undefined;
      const meta = await this.readFileOrUndefined(this.metaPath(key));
      const writeId = meta
        ? (JSON.parse(meta.toString()) as { writeId: string | null }).writeId
        : null;
      return { size: body.length, writeId: writeId ?? undefined };
    });
  }

  async getObject(key: string): Promise<Buffer | undefined> {
    return this.locked(() => this.read(key));
  }

  async deleteObject(key: string): Promise<void> {
    await this.locked(async () => {
      await unlink(this.objectPath(key)).catch((error: unknown) => {
        if (!isNotFound(error)) throw error;
      });
      await rm(this.metaPath(key), { force: true });
    });
  }

  async listObjects(prefix: string): Promise<StoredObjectInfo[]> {
    return this.locked(async () => {
      const found: StoredObjectInfo[] = [];
      for (const name of await readdir(join(this.root, "objects"))) {
        const key = decodeURIComponent(name);
        if (!key.startsWith(prefix)) continue;
        found.push({ key, size: (await stat(join(this.root, "objects", name))).size });
      }
      return found;
    });
  }

  private uploadPath(id: string, suffix = ".json"): string {
    return join(this.root, "uploads", `${id}${suffix}`);
  }

  private async requireUpload(id: string): Promise<UploadMeta> {
    const meta = await this.readFileOrUndefined(this.uploadPath(id));
    if (meta === undefined) throw new ModelFailure(404, "NoSuchUpload");
    return JSON.parse(meta.toString()) as UploadMeta;
  }

  async createUpload(key: string, writeId?: string): Promise<string> {
    return this.locked(async () => {
      const id = randomUUID();
      await rename(await this.writeTemp(JSON.stringify({ key, writeId })), this.uploadPath(id));
      return id;
    });
  }

  async uploadPart(id: string, partNumber: number, body: Buffer): Promise<void> {
    await this.locked(async () => {
      await this.requireUpload(id);
      await rename(await this.writeTemp(body), this.uploadPath(id, `.part.${partNumber}`));
    });
  }

  /**
   * Completes an upload. A condition failure, like a completed or aborted upload, removes the upload. Only a
   * completion that is evaluated while the upload exists can commit.
   */
  async completeUpload(id: string, partNumbers: number[], ifNoneMatch: boolean): Promise<void> {
    await this.locked(async () => {
      const meta = await this.requireUpload(id);
      if (ifNoneMatch && (await this.read(meta.key)) !== undefined) {
        await this.removeUpload(id);
        throw new ModelFailure(412, "PreconditionFailed");
      }
      const chunks: Buffer[] = [];
      for (const part of partNumbers) {
        const body = await this.readFileOrUndefined(this.uploadPath(id, `.part.${part}`));
        if (body === undefined) throw new ModelFailure(400, "InvalidPart");
        chunks.push(body);
      }
      await this.commit(meta.key, Buffer.concat(chunks), meta.writeId);
      await this.removeUpload(id);
    });
  }

  private async removeUpload(id: string): Promise<void> {
    for (const name of await readdir(join(this.root, "uploads"))) {
      if (name === `${id}.json` || name.startsWith(`${id}.part.`)) {
        await unlink(join(this.root, "uploads", name));
      }
    }
  }

  async abortUpload(id: string): Promise<void> {
    await this.locked(async () => {
      const meta = await this.requireUpload(id);
      await this.removeUpload(id);
      if ((this.options.staleListings ?? 0) > 0) {
        await writeFile(
          join(this.root, "ghosts", `${id}.json`),
          JSON.stringify({ key: meta.key, lists: this.options.staleListings }),
        );
      }
    });
  }

  /** In-progress uploads under `prefix`, plus aborted uploads still shown by a delayed listing. */
  async listUploads(prefix: string): Promise<{ key: string; uploadId: string }[]> {
    return this.locked(async () => {
      const found: { key: string; uploadId: string }[] = [];
      for (const name of await readdir(join(this.root, "uploads"))) {
        if (!name.endsWith(".json")) continue;
        const meta = JSON.parse(
          (await readFile(join(this.root, "uploads", name))).toString(),
        ) as UploadMeta;
        if (meta.key.startsWith(prefix)) found.push({ key: meta.key, uploadId: name.slice(0, -5) });
      }
      for (const name of await readdir(join(this.root, "ghosts"))) {
        const path = join(this.root, "ghosts", name);
        const ghost = JSON.parse((await readFile(path)).toString()) as {
          key: string;
          lists: number;
        };
        if (!ghost.key.startsWith(prefix)) continue;
        found.push({ key: ghost.key, uploadId: name.slice(0, -5) });
        if (ghost.lists <= 1) await unlink(path);
        else await writeFile(path, JSON.stringify({ ...ghost, lists: ghost.lists - 1 }));
      }
      return found;
    });
  }

  async openUploads(prefix = ""): Promise<number> {
    return (await this.listUploads(prefix)).length;
  }

  /** Adapter surface without multipart (the in-memory protocol tests use it). Used by the core-level tests. */
  adapter(hooks: { afterDelete?: (key: string) => Promise<unknown> } = {}): BackupStorageAdapter {
    const model = this;
    return {
      name: "cloudflare-r2",
      namespace: NS,
      coordinationSafe: true,
      async put(key, sourceFile, options) {
        const body = await readFile(sourceFile);
        try {
          await model.putObject(
            key,
            body,
            "ifMatch" in options ? { ifMatch: options.ifMatch } : { ifNoneMatch: true },
          );
        } catch (error) {
          if (error instanceof ModelFailure && "ifMatch" in options) {
            throw new BackupStorageError(
              "changed",
              `Storage key "${key}" changed since it was read.`,
            );
          }
          if (error instanceof ModelFailure) {
            throw new BackupStorageError("exists", `Storage key "${key}" already exists.`);
          }
          throw error;
        }
        return { key, size: body.length, etag: etagOf(body) };
      },
      async get(key, destinationFile) {
        const body = await model.getObject(key);
        if (body === undefined) {
          throw new BackupStorageError("not-found", `Storage key "${key}" does not exist.`);
        }
        await writeFile(destinationFile, body);
        return { key, size: body.length, etag: etagOf(body) };
      },
      async stat(key) {
        const body = await model.getObject(key);
        return body === undefined ? null : { key, size: body.length };
      },
      async *list(prefix) {
        yield* await model.listObjects(prefix);
      },
      async delete(key) {
        await model.deleteObject(key);
        await hooks.afterDelete?.(key);
      },
    };
  }
}

export const createModelRoot = async (root: string): Promise<void> => {
  for (const dir of ["objects", "meta", "tmp", "uploads", "ghosts"]) {
    await mkdir(join(root, dir), { recursive: true });
  }
};

/** Operation hooks for the SDK-shaped client. `n` counts this operation name from 1. */
export type SdkHooks = {
  /** Runs before the operation is applied. Holding here models a request that has not reached the service yet. */
  beforeApply?: (op: string, n: number) => Promise<unknown> | unknown;
  /** Runs after the operation was applied and before the response returns: a lost response when it kills. */
  afterApply?: (op: string, n: number) => Promise<unknown> | unknown;
};

const bodyOf = async (body: unknown): Promise<Buffer> => {
  if (Buffer.isBuffer(body)) return body;
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

const sdkError = (failure: ModelFailure) =>
  Object.assign(new Error(failure.code), {
    name: failure.code,
    $metadata: { httpStatusCode: failure.status },
  });

/**
 * An SDK-shaped client (`send`) over the model, for `cloudflareR2BackupStorage({ client })`. A request whose
 * abort signal fires is rejected at once, but its operation is still applied later, as R2 does.
 */
export const sdkClient = (model: FileR2Model, hooks: SdkHooks = {}) => {
  const counts = new Map<string, number>();
  const dispatch = async (op: string, input: Record<string, unknown>): Promise<unknown> => {
    switch (op) {
      case "PutObjectCommand":
        await model.putObject(String(input.Key), await bodyOf(input.Body), {
          ifNoneMatch: input.IfNoneMatch === "*",
          ifMatch: input.IfMatch as string | undefined,
          writeId: (input.Metadata as Record<string, string> | undefined)?.["write-id"],
        });
        return {};
      case "HeadObjectCommand": {
        const head = await model.headObject(String(input.Key));
        if (head === undefined) throw new ModelFailure(404, "NotFound");
        return {
          ContentLength: head.size,
          Metadata: head.writeId === undefined ? {} : { "write-id": head.writeId },
        };
      }
      case "GetObjectCommand": {
        const body = await model.getObject(String(input.Key));
        if (body === undefined) throw new ModelFailure(404, "NoSuchKey");
        return {
          Body: { transformToWebStream: () => new Response(new Uint8Array(body)).body },
          ContentLength: body.length,
          ETag: etagOf(body),
        };
      }
      case "DeleteObjectCommand":
        await model.deleteObject(String(input.Key));
        return {};
      case "ListObjectsV2Command":
        return {
          Contents: (await model.listObjects(String(input.Prefix ?? ""))).map((o) => ({
            Key: o.key,
            Size: o.size,
          })),
        };
      case "CreateMultipartUploadCommand": {
        const writeId = (input.Metadata as Record<string, string> | undefined)?.["write-id"];
        return { UploadId: await model.createUpload(String(input.Key), writeId) };
      }
      case "UploadPartCommand":
        await model.uploadPart(
          String(input.UploadId),
          Number(input.PartNumber),
          await bodyOf(input.Body),
        );
        return { ETag: `"part-${String(input.PartNumber)}"` };
      case "CompleteMultipartUploadCommand": {
        const parts = (input.MultipartUpload as { Parts: { PartNumber: number }[] }).Parts;
        await model.completeUpload(
          String(input.UploadId),
          parts.map((p) => p.PartNumber),
          input.IfNoneMatch === "*",
        );
        return {};
      }
      case "AbortMultipartUploadCommand":
        await model.abortUpload(String(input.UploadId));
        return {};
      case "ListMultipartUploadsCommand": {
        const uploads = await model.listUploads(String(input.Prefix ?? ""));
        return {
          Uploads: uploads.map((u) => ({ Key: u.key, UploadId: u.uploadId })),
          IsTruncated: false,
        };
      }
      default:
        throw new Error(`Unmodelled operation ${op}.`);
    }
  };
  return {
    send: async (command: object, options?: { abortSignal?: AbortSignal }): Promise<unknown> => {
      const op = (command as { constructor: { name: string } }).constructor.name;
      const input = (command as { input: Record<string, unknown> }).input;
      const n = (counts.get(op) ?? 0) + 1;
      counts.set(op, n);
      const run = (async () => {
        await hooks.beforeApply?.(op, n);
        try {
          const result = await dispatch(op, input);
          await hooks.afterApply?.(op, n);
          return result;
        } catch (error) {
          if (error instanceof ModelFailure) throw sdkError(error);
          throw error;
        }
      })();
      const signal = options?.abortSignal;
      if (signal === undefined) return run;
      return new Promise((resolve, reject) => {
        run.then(resolve, reject);
        signal.addEventListener("abort", () => {
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    },
    /** Operation counts by name, for cost assertions. */
    counts,
  };
};

/**
 * The real R2 adapter over the model, with test-only upload limits. Protocol tests exercise coordination through
 * `protocolStorage`, which marks this in-memory model safe for the isolated namespace.
 */
export const r2Adapter = (model: FileR2Model, hooks: SdkHooks = {}) => {
  const client = sdkClient(model, hooks);
  return {
    client,
    storage: createR2BackupStorageForTesting({
      accountId: "test-account",
      bucket: "test-bucket",
      accessKeyId: "test-key",
      secretAccessKey: "test-secret",
      client,
      limits: TEST_LIMITS,
      namespace: NS,
    }),
  };
};

/** Declares coordination safety for the protocol under test. Never used for production storage. */
export const protocolStorage = (storage: BackupStorageAdapter): BackupStorageAdapter => ({
  ...storage,
  coordinationSafe: true,
});

/** A snapshot draft with a real manifest for `body`. The dump file is written under `dir`. */
export const draftOf = async (
  dir: string,
  id: string,
  body: string,
  reservedUntil: number,
): Promise<SnapshotDraft> => {
  const dumpFile = join(dir, `${id}.dump`);
  await writeFile(dumpFile, body);
  const manifest: BackupManifest = {
    formatVersion: 1,
    snapshotId: id,
    namespace: NS,
    createdAt: `${id.slice(0, 10)}T${id.slice(11, 13)}:${id.slice(14, 16)}:${id.slice(17, 19)}.000Z`,
    engine: "postgres",
    serverVersion: "18.6",
    toolVersion: "pg_dump 18.6",
    format: "pg-custom",
    consistency: "transaction-snapshot",
    artifact: {
      key: `${NS}/snapshots/${id}/database.dump`,
      size: Buffer.byteLength(body),
      sha256: sha256Text(body),
    },
  };
  return {
    id,
    artifactFile: dumpFile,
    manifestText: `${JSON.stringify(manifest, null, 2)}\n`,
    reservedUntil,
  };
};

export const ctxOf = (storage: BackupStorageAdapter, now?: () => Date): SnapshotContext => ({
  storage: { ...storage, namespace: NS },
  now,
});

/** Reserves, uploads and commits one snapshot in this process. Used to set up committed history. */
export const publish = async (
  storage: BackupStorageAdapter,
  dir: string,
  id: string,
  body: string,
): Promise<void> => {
  const ctx = ctxOf(storage);
  const lease = await acquireLease({ storage, namespace: NS }, `setup-${id}`, CHILD_TTL_MS * 60);
  const draft = await draftOf(dir, id, body, Date.now() + 60_000);
  await reserveSnapshot(ctx, lease, draft);
  await uploadArtifact(ctx, lease, draft);
  await uploadManifest(ctx, lease, draft);
  await commitSnapshot(lease, draft);
  await releaseLease({ storage, namespace: NS }, lease);
};

/** Stands in for a process that dies. Nothing after this point runs in the process. */
export const sigkillSelf = async (): Promise<never> => {
  process.kill(process.pid, "SIGKILL");
  await new Promise(() => undefined);
  throw new Error("unreachable: SIGKILL was not delivered");
};

export const CHILD_BODY = "x".repeat(2_000);

/** Child kill points. Each names the persisted boundary the child dies at. */
const KILL_AT: Record<string, SdkHooks["afterApply"]> = {
  /** The create was applied; its UploadId never reaches the holder. */
  "create-lost": (op) => (op === "CreateMultipartUploadCommand" ? sigkillSelf() : undefined),
  /** Part 2 was applied; part 3 was never sent. */
  "part-interrupted": (op, n) =>
    op === "UploadPartCommand" && n === 2 ? sigkillSelf() : undefined,
  /** The completion was applied, and its response was lost. */
  "complete-lost": (op) => (op === "CompleteMultipartUploadCommand" ? sigkillSelf() : undefined),
};

/** Kills before the operation is applied. Nothing was sent, so nothing can be applied later. */
const KILL_BEFORE: Record<string, SdkHooks["beforeApply"]> = {
  "before-complete": (op) => (op === "CompleteMultipartUploadCommand" ? sigkillSelf() : undefined),
};

/**
 * Child scenarios. Each acquires the lease, runs holder steps through the protocol functions, and then dies
 * with SIGKILL at a named recovery point. The storage is the real adapter over the model.
 * - reserved: reservation recorded, no upload.              (recovery point a)
 * - artifact: artifact landed, no manifest, no commit.     (recovery point b)
 * - committed: commit recorded, the holder never returns.  (recovery point c)
 * - create-lost, part-interrupted, before-complete, complete-lost: multipart boundaries (see the tables above).
 * - delete-killed: a delete is killed after its artifact is removed, before the manifest and purge.
 * - delete: a committed snapshot is deleted normally, slowly, so a parent cleanup overlaps it.
 */
export const runChild = async (
  root: string,
  dir: string,
  scenario: string,
  id: string,
): Promise<void> => {
  const model = new FileR2Model(root);
  const hooks: SdkHooks =
    scenario === "delete-killed"
      ? // The first delete removes the artifact; the process dies before the manifest and the purge.
        {
          afterApply: (op, n) =>
            op === "DeleteObjectCommand" && n === 1 ? sigkillSelf() : undefined,
        }
      : scenario === "delete"
        ? { afterApply: (op) => (op === "DeleteObjectCommand" ? sleep(150) : undefined) }
        : KILL_AT[scenario]
          ? { afterApply: KILL_AT[scenario] }
          : KILL_BEFORE[scenario]
            ? { beforeApply: KILL_BEFORE[scenario] }
            : {};
  const { storage } = r2Adapter(model, hooks);
  const ctx = {
    ...ctxOf(protocolStorage(storage)),
    leaseTtlMs: scenario === "delete" ? 60_000 : CHILD_TTL_MS,
  };
  if (scenario === "delete" || scenario === "delete-killed") {
    await deleteSnapshot(ctx, id);
    return;
  }
  const lease = await acquireLease(
    { storage: ctx.storage, namespace: NS },
    `child-${scenario}`,
    CHILD_TTL_MS,
  );
  const draft = await draftOf(dir, id, CHILD_BODY, Date.now() + 60_000);
  await reserveSnapshot(ctx, lease, draft);
  if (scenario === "reserved") await sigkillSelf();
  await uploadArtifact(ctx, lease, draft);
  if (scenario === "artifact") await sigkillSelf();
  await uploadManifest(ctx, lease, draft);
  await commitSnapshot(lease, draft);
  if (scenario === "committed") await sigkillSelf();
};

if (import.meta.main) {
  const [root, dir, scenario, id] = process.argv.slice(2) as [string, string, string, string];
  await runChild(root, dir, scenario, id);
}
