/**
 * Support for tests/r2-*.test.ts: a file-backed model of the documented R2 semantics that several processes
 * share, and a child entry point. A child runs one holder step and then sends itself SIGKILL, so the parent
 * test recovers from a real process death.
 *
 * Run as a child: `bun tests/r2-support.ts <root> <dir> <scenario> <snapshotId>`.
 *
 * The model applies every conditional write under a directory lock, so a condition is evaluated against the
 * committed object. It does not model late commits of abandoned requests: the in-process model
 * (tests/r2-protocol.test.ts) covers those.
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

export const NS = "r2/prod";
/** Child holders take a short lease; the parent recovers with a clock past its expiry and the skew margin. */
export const CHILD_TTL_MS = 1_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const etagOf = (body: Buffer) => `"${createHash("sha256").update(body).digest("hex")}"`;
const notFound = (ENOENT: unknown) => (ENOENT as NodeJS.ErrnoException).code === "ENOENT";

export class FileR2Model {
  constructor(readonly root: string) {}

  private objectPath(key: string): string {
    return join(this.root, "objects", encodeURIComponent(key));
  }

  /** Serializes conditional writes. A holder is never killed inside this section. */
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

  private async read(key: string): Promise<Buffer | undefined> {
    try {
      return await readFile(this.objectPath(key));
    } catch (error) {
      if (notFound(error)) return undefined;
      throw error;
    }
  }

  /** The adapter surface the protocol uses: ETag on get, If-Match and If-None-Match on put, prefix list. */
  adapter(hooks: { afterDelete?: (key: string) => Promise<unknown> } = {}): BackupStorageAdapter {
    const model = this;
    return {
      name: "cloudflare-r2",
      coordinationSafe: true,
      async put(key, sourceFile, options) {
        const body = await readFile(sourceFile);
        await model.locked(async () => {
          const current = await model.read(key);
          if ("ifMatch" in options) {
            if (current === undefined || etagOf(current) !== options.ifMatch) {
              throw new BackupStorageError(
                "changed",
                `Storage key "${key}" changed since it was read.`,
              );
            }
          } else if (current !== undefined) {
            throw new BackupStorageError("exists", `Storage key "${key}" already exists.`);
          }
          const temp = join(model.root, "tmp", randomUUID());
          await writeFile(temp, body);
          await rename(temp, model.objectPath(key));
        });
        return { key, size: body.length, etag: etagOf(body) };
      },
      async get(key, destinationFile) {
        const body = await model.read(key);
        if (body === undefined) {
          throw new BackupStorageError("not-found", `Storage key "${key}" does not exist.`);
        }
        await writeFile(destinationFile, body);
        return { key, size: body.length, etag: etagOf(body) };
      },
      async stat(key) {
        const body = await model.read(key);
        return body === undefined ? null : { key, size: body.length };
      },
      async *list(prefix) {
        const names = await readdir(join(model.root, "objects"));
        for (const name of names) {
          const key = decodeURIComponent(name);
          if (!key.startsWith(prefix)) continue;
          const info: StoredObjectInfo = {
            key,
            size: (await stat(join(model.root, "objects", name))).size,
          };
          yield info;
        }
      },
      async delete(key) {
        await unlink(model.objectPath(key)).catch((error: unknown) => {
          if (!notFound(error)) throw error;
        });
        await hooks.afterDelete?.(key);
      },
    };
  }
}

export const createModelRoot = async (root: string): Promise<void> => {
  await mkdir(join(root, "objects"), { recursive: true });
  await mkdir(join(root, "tmp"), { recursive: true });
};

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
  storage,
  namespace: NS,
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
const sigkillSelf = async (): Promise<never> => {
  process.kill(process.pid, "SIGKILL");
  await new Promise(() => undefined);
  throw new Error("unreachable: SIGKILL was not delivered");
};

export const CHILD_BODY = "x".repeat(2_000);

/**
 * Child scenarios. Each acquires the lease, runs holder steps through the protocol functions, and then dies
 * with SIGKILL at a named recovery point.
 * - reserved: reservation recorded, no artifact.           (recovery point a)
 * - artifact: artifact landed, no manifest, no commit.     (recovery point b)
 * - committed: commit recorded, the holder never returns.  (recovery point c)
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
  const storage = model.adapter(
    scenario === "delete-killed"
      ? {
          afterDelete: async (key) => {
            if (key.endsWith("/database.dump")) await sigkillSelf();
          },
        }
      : scenario === "delete"
        ? { afterDelete: () => sleep(150) }
        : {},
  );
  const ctx = { ...ctxOf(storage), leaseTtlMs: scenario === "delete" ? 60_000 : CHILD_TTL_MS };
  if (scenario === "delete" || scenario === "delete-killed") {
    await deleteSnapshot(ctx, id);
    return;
  }
  const lease = await acquireLease({ storage, namespace: NS }, `child-${scenario}`, CHILD_TTL_MS);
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
