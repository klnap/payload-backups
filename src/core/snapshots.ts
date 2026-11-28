import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  dumpPostgres,
  listPostgresArchive,
  type PostgresSource,
  postgresServerVersion,
  postgresToolVersion,
  restorePostgres,
} from "../adapters/database/postgres.js";
import {
  type BackupManifest,
  parseCommit,
  parseManifest,
  sha256File,
  sha256Text,
} from "./manifest.js";
import { assertNamespace, type BackupStorageAdapter, BackupStorageError } from "./storage.js";
import { DEFAULT_RETENTION_POLICY, type RetentionPolicy, selectRetention } from "./retention.js";

const SNAPSHOT_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z_[a-f0-9]{8}$/;
const INCOMPLETE_GRACE_MS = 24 * 60 * 60 * 1000;

export class SnapshotError extends Error {
  readonly code:
    | "invalid-snapshot-id"
    | "not-found"
    | "manifest-mismatch"
    | "artifact-mismatch"
    | "capacity-exceeded"
    | "pinned";

  constructor(code: SnapshotError["code"], message: string) {
    super(message);
    this.name = "SnapshotError";
    this.code = code;
  }
}

export type SnapshotContext = {
  storage: BackupStorageAdapter;
  namespace: string;
  /** Explicit storage budget in decimal bytes. Omitted means no budget. */
  maxBytes?: number;
  retention?: RetentionPolicy;
  now?: () => Date;
};

export type SnapshotRecord = {
  manifest: BackupManifest;
  /** Total bytes of every object under the snapshot, including manifest and commit. */
  storedBytes: number;
  pinned: boolean;
};

const keyPrefix = (ctx: SnapshotContext) => `${ctx.namespace}/snapshots`;
const artifactKey = (ctx: SnapshotContext, id: string) => `${keyPrefix(ctx)}/${id}/database.dump`;
const pinKey = (ctx: SnapshotContext, id: string) => `${ctx.namespace}/pins/${id}`;

const assertSnapshotId = (id: string) => {
  if (!SNAPSHOT_ID.test(id)) {
    throw new SnapshotError("invalid-snapshot-id", `Invalid snapshot ID "${id}".`);
  }
};

const newSnapshotId = (now: Date): string => {
  const stamp = now
    .toISOString()
    .replace(/:/g, "-")
    .replace(/\.\d{3}Z$/, "Z");
  return `${stamp}_${randomBytes(4).toString("hex")}`;
};

/** Creation instant encoded in a snapshot ID, e.g. 2026-11-28T02-00-00Z_1a2b3c4d. */
const idCreatedAt = (id: string): number => {
  const [date, time] = id.slice(0, 20).split("T") as [string, string];
  return Date.parse(`${date}T${time.slice(0, 2)}:${time.slice(3, 5)}:${time.slice(6, 8)}Z`);
};

const readText = async (ctx: SnapshotContext, key: string, dir: string): Promise<string> => {
  const file = join(dir, key.replace(/\//g, "__"));
  await ctx.storage.get(key, file);
  return readFile(file, "utf8");
};

const withWorkDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Lists every snapshot under the namespace. Only commit-marked snapshots are returned as completed. */
export const listSnapshots = async (
  ctx: SnapshotContext,
): Promise<{ completed: SnapshotRecord[]; incomplete: { id: string; storedBytes: number }[] }> => {
  assertNamespace(ctx.namespace);
  const sizes = new Map<string, number>();
  const committed = new Set<string>();
  const prefix = `${keyPrefix(ctx)}/`;
  for await (const object of ctx.storage.list(prefix)) {
    const [id, file] = object.key.slice(prefix.length).split("/");
    if (!id || !file || !SNAPSHOT_ID.test(id)) {
      continue;
    }
    sizes.set(id, (sizes.get(id) ?? 0) + object.size);
    if (file === "commit.json") {
      committed.add(id);
    }
  }
  const pinned = new Set<string>();
  for await (const object of ctx.storage.list(`${ctx.namespace}/pins/`)) {
    pinned.add(object.key.split("/").at(-1) ?? "");
  }

  const completed: SnapshotRecord[] = [];
  const incomplete: { id: string; storedBytes: number }[] = [];
  for (const [id, storedBytes] of sizes) {
    if (!committed.has(id)) {
      incomplete.push({ id, storedBytes });
      continue;
    }
    const manifest = await loadVerifiedManifest(ctx, id);
    completed.push({ manifest, storedBytes, pinned: pinned.has(id) });
  }
  completed.sort((a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt));
  return { completed, incomplete };
};

/** Reads the commit and manifest, and confirms the manifest hash the commit recorded. */
const loadVerifiedManifest = async (ctx: SnapshotContext, id: string): Promise<BackupManifest> =>
  withWorkDir(async (dir) => {
    const commitText = await readText(ctx, `${keyPrefix(ctx)}/${id}/commit.json`, dir);
    const manifestKey = `${keyPrefix(ctx)}/${id}/manifest.json`;
    const manifestText = await readText(ctx, manifestKey, dir);
    const commit = parseCommit(commitText);
    if (commit.snapshotId !== id || commit.manifestSha256 !== sha256Text(manifestText)) {
      throw new SnapshotError(
        "manifest-mismatch",
        `Snapshot ${id} manifest does not match its commit marker.`,
      );
    }
    const manifest = parseManifest(manifestText);
    if (
      manifest.snapshotId !== id ||
      manifest.namespace !== ctx.namespace ||
      manifest.artifact.key !== artifactKey(ctx, id)
    ) {
      throw new SnapshotError(
        "manifest-mismatch",
        `Snapshot ${id} manifest identity or artifact key is invalid.`,
      );
    }
    return manifest;
  });

const retentionCandidates = (records: SnapshotRecord[]) =>
  records.map((record) => ({
    id: record.manifest.snapshotId,
    createdAt: new Date(record.manifest.createdAt),
    status: "completed",
    pinned: record.pinned,
  }));

/** Deletes a snapshot. The commit marker goes first, so a partial delete is never advertised as complete. */
export const deleteSnapshot = async (ctx: SnapshotContext, id: string): Promise<void> => {
  assertSnapshotId(id);
  const base = `${keyPrefix(ctx)}/${id}`;
  await ctx.storage.delete(`${base}/commit.json`);
  await ctx.storage.delete(`${base}/manifest.json`);
  await ctx.storage.delete(`${base}/database.dump`);
  await ctx.storage.delete(pinKey(ctx, id));
};

/** Applies the retention policy. Pinned and protected snapshots are never returned for deletion. */
export const planPrune = async (
  ctx: SnapshotContext,
): Promise<{ delete: SnapshotRecord[]; keep: string[] }> => {
  const { completed } = await listSnapshots(ctx);
  const decision = selectRetention(
    retentionCandidates(completed),
    ctx.retention ?? DEFAULT_RETENTION_POLICY,
  );
  const byId = new Map(completed.map((record) => [record.manifest.snapshotId, record]));
  return {
    delete: decision.prune
      .map((id) => byId.get(id))
      .filter((r): r is SnapshotRecord => r !== undefined),
    keep: decision.keep.map((k) => k.id),
  };
};

export const pruneSnapshots = async (ctx: SnapshotContext): Promise<string[]> => {
  const plan = await planPrune(ctx);
  for (const record of plan.delete) {
    await deleteSnapshot(ctx, record.manifest.snapshotId);
  }
  return plan.delete.map((record) => record.manifest.snapshotId);
};

/** Deletes incomplete objects older than the grace period. Newer ones may still be uploading. */
export const cleanupIncomplete = async (ctx: SnapshotContext): Promise<string[]> => {
  const { incomplete } = await listSnapshots(ctx);
  const now = (ctx.now ?? (() => new Date()))().getTime();
  const removed: string[] = [];
  for (const { id } of incomplete) {
    if (now - idCreatedAt(id) < INCOMPLETE_GRACE_MS) {
      continue;
    }
    await deleteSnapshot(ctx, id);
    removed.push(id);
  }
  return removed;
};

/**
 * Creates one snapshot: dump, capacity check, immutable upload, manifest, commit, then retention.
 * A failure before the commit marker leaves only incomplete objects, which are never advertised.
 */
export const createSnapshot = async (
  ctx: SnapshotContext,
  source: PostgresSource,
): Promise<BackupManifest> => {
  assertNamespace(ctx.namespace);
  const now = (ctx.now ?? (() => new Date()))();
  const id = newSnapshotId(now);

  return withWorkDir(async (dir) => {
    const dumpFile = join(dir, "database.dump");
    await dumpPostgres(source, dumpFile);
    const { size } = await stat(dumpFile);
    const sha256 = await sha256File(dumpFile);

    if (ctx.maxBytes !== undefined) {
      await ensureCapacity(ctx, size);
    }

    const manifest: BackupManifest = {
      formatVersion: 1,
      snapshotId: id,
      namespace: ctx.namespace,
      createdAt: now.toISOString(),
      engine: "postgres",
      serverVersion: await postgresServerVersion(source),
      toolVersion: await postgresToolVersion(),
      format: "pg-custom",
      consistency: "transaction-snapshot",
      artifact: { key: artifactKey(ctx, id), size, sha256 },
    };
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestFile = join(dir, "manifest.json");
    await writeFile(manifestFile, manifestText);

    await ctx.storage.put(artifactKey(ctx, id), dumpFile, { overwrite: false });
    await ctx.storage.put(`${keyPrefix(ctx)}/${id}/manifest.json`, manifestFile, {
      overwrite: false,
    });

    const commitFile = join(dir, "commit.json");
    await writeFile(
      commitFile,
      `${JSON.stringify({ formatVersion: 1, snapshotId: id, manifestSha256: sha256Text(manifestText), committedAt: new Date().toISOString() }, null, 2)}\n`,
    );
    await ctx.storage.put(`${keyPrefix(ctx)}/${id}/commit.json`, commitFile, { overwrite: false });

    await pruneSnapshots(ctx);
    return manifest;
  });
};

/**
 * Fails closed when the new artifact plus existing stored bytes exceed the budget. Only
 * retention-expired snapshots are removed to make room. Protected and pinned history is never touched.
 */
const ensureCapacity = async (ctx: SnapshotContext, newBytes: number): Promise<void> => {
  const budget = ctx.maxBytes;
  if (budget === undefined) {
    return;
  }
  const measure = async () => {
    let total = 0;
    for await (const object of ctx.storage.list(`${keyPrefix(ctx)}/`)) {
      total += object.size;
    }
    return total;
  };
  if ((await measure()) + newBytes <= budget) {
    return;
  }
  await pruneSnapshots(ctx);
  const used = await measure();
  if (used + newBytes > budget) {
    throw new SnapshotError(
      "capacity-exceeded",
      `Backup needs ${newBytes} bytes; ${used} of ${budget} bytes are used and no more snapshots are eligible for removal.`,
    );
  }
};

/** Verifies a committed snapshot: commit hash, manifest hash, artifact size and SHA-256, and archive readability. */
export const verifySnapshot = async (ctx: SnapshotContext, id: string): Promise<BackupManifest> => {
  assertSnapshotId(id);
  return withWorkDir(async (dir) => {
    const manifest = await loadVerifiedManifest(ctx, id);
    const file = join(dir, "database.dump");
    await ctx.storage.get(manifest.artifact.key, file);
    const { size } = await stat(file);
    if (size !== manifest.artifact.size || (await sha256File(file)) !== manifest.artifact.sha256) {
      throw new SnapshotError(
        "artifact-mismatch",
        `Snapshot ${id} artifact does not match its manifest.`,
      );
    }
    await listPostgresArchive(file);
    return manifest;
  });
};

/** Restores a verified snapshot into an explicitly selected, empty database. */
export const restoreSnapshot = async (
  ctx: SnapshotContext,
  id: string,
  target: PostgresSource,
): Promise<BackupManifest> => {
  assertSnapshotId(id);
  return withWorkDir(async (dir) => {
    const manifest = await loadVerifiedManifest(ctx, id);
    const file = join(dir, "database.dump");
    await ctx.storage.get(manifest.artifact.key, file);
    const { size } = await stat(file);
    if (size !== manifest.artifact.size || (await sha256File(file)) !== manifest.artifact.sha256) {
      throw new SnapshotError(
        "artifact-mismatch",
        `Snapshot ${id} artifact does not match its manifest.`,
      );
    }
    await listPostgresArchive(file);
    await restorePostgres(target, file);
    return manifest;
  });
};

export const pinSnapshot = async (ctx: SnapshotContext, id: string): Promise<void> => {
  assertSnapshotId(id);
  await withWorkDir(async (dir) => {
    const file = join(dir, "pin");
    await writeFile(file, "");
    await ctx.storage.put(pinKey(ctx, id), file, { overwrite: false }).catch((error: unknown) => {
      if (!(error instanceof BackupStorageError && error.code === "exists")) throw error;
    });
  });
};

export const unpinSnapshot = async (ctx: SnapshotContext, id: string): Promise<void> => {
  assertSnapshotId(id);
  await ctx.storage.delete(pinKey(ctx, id));
};
