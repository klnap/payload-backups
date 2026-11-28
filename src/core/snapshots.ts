import { randomUUID } from "node:crypto";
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
  planAdaptiveReduction,
  type ReductionCandidate,
  reductionRankOf,
  reserveBytesFor,
} from "./capacity.js";
import { type Lease, withLease } from "./coordination.js";
import {
  type BackupManifest,
  parseCommit,
  parseManifest,
  sha256File,
  sha256Text,
} from "./manifest.js";
import { DEFAULT_RETENTION_POLICY, type RetentionPolicy, selectRetention } from "./retention.js";
import { assertNamespace, type BackupStorageAdapter } from "./storage.js";

const SNAPSHOT_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z_[a-f0-9]{8}$/;
const INCOMPLETE_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LEASE_TTL_MS = 6 * 60 * 60 * 1000;

export class SnapshotError extends Error {
  readonly code:
    | "invalid-snapshot-id"
    | "manifest-mismatch"
    | "artifact-mismatch"
    | "capacity-exceeded";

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
  leaseTtlMs?: number;
  now?: () => Date;
};

export type SnapshotRecord = {
  manifest: BackupManifest;
  /** Total bytes of every object under the snapshot, including manifest and commit. */
  storedBytes: number;
  pinned: boolean;
};

export type CapacityReport = {
  budgetBytes: number;
  usedBytes: number;
  reserveBytes: number;
  /** False when the reserve could not be reached without removing protected history. */
  reserveSatisfied: boolean;
  reducedSnapshots: string[];
};

const keyPrefix = (ctx: SnapshotContext) => `${ctx.namespace}/snapshots`;
const artifactKey = (ctx: SnapshotContext, id: string) => `${keyPrefix(ctx)}/${id}/database.dump`;
const pinKey = (ctx: SnapshotContext, id: string) => `${ctx.namespace}/pins/${id}`;
const leaseCtx = (ctx: SnapshotContext) => ({
  storage: ctx.storage,
  namespace: ctx.namespace,
  now: ctx.now,
});
const clock = (ctx: SnapshotContext) => (ctx.now ?? (() => new Date()))();
const ownerId = () => `payload-backups:${process.pid}:${randomUUID()}`;
const leaseTtl = (ctx: SnapshotContext) => ctx.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;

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
  return `${stamp}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
};

/** Creation instant encoded in a snapshot ID, e.g. 2026-11-28T02-00-00Z_1a2b3c4d. */
const idCreatedAt = (id: string): number => {
  const [date, time] = id.slice(0, 20).split("T") as [string, string];
  return Date.parse(`${date}T${time.slice(0, 2)}:${time.slice(3, 5)}:${time.slice(6, 8)}Z`);
};

const withWorkDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const readObjectText = async (ctx: SnapshotContext, key: string, dir: string): Promise<string> => {
  const file = join(dir, key.replace(/\//g, "__"));
  await ctx.storage.get(key, file);
  return readFile(file, "utf8");
};

/** Reads the commit and manifest, and confirms the manifest hash the commit recorded. */
const loadVerifiedManifest = async (ctx: SnapshotContext, id: string): Promise<BackupManifest> =>
  withWorkDir(async (dir) => {
    const commitText = await readObjectText(ctx, `${keyPrefix(ctx)}/${id}/commit.json`, dir);
    const manifestText = await readObjectText(ctx, `${keyPrefix(ctx)}/${id}/manifest.json`, dir);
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

/**
 * One listing of the namespace yields every snapshot, pin, and lease object. `totalBytes` counts
 * all of them, because all of them occupy the budget.
 */
export const listSnapshots = async (
  ctx: SnapshotContext,
): Promise<{
  completed: SnapshotRecord[];
  incomplete: { id: string; storedBytes: number }[];
  totalBytes: number;
}> => {
  assertNamespace(ctx.namespace);
  const snapshotPrefix = `${keyPrefix(ctx)}/`;
  const pinPrefix = `${ctx.namespace}/pins/`;
  const sizes = new Map<string, number>();
  const committed = new Set<string>();
  const pinned = new Set<string>();
  let totalBytes = 0;
  for await (const object of ctx.storage.list(`${ctx.namespace}/`)) {
    totalBytes += object.size;
    if (object.key.startsWith(pinPrefix)) {
      pinned.add(object.key.slice(pinPrefix.length));
    } else if (object.key.startsWith(snapshotPrefix)) {
      const [id, file] = object.key.slice(snapshotPrefix.length).split("/");
      if (!id || !file || !SNAPSHOT_ID.test(id)) continue;
      sizes.set(id, (sizes.get(id) ?? 0) + object.size);
      if (file === "commit.json") committed.add(id);
    }
  }

  const completed: SnapshotRecord[] = [];
  const incomplete: { id: string; storedBytes: number }[] = [];
  for (const [id, storedBytes] of sizes) {
    if (!committed.has(id)) {
      incomplete.push({ id, storedBytes });
      continue;
    }
    completed.push({
      manifest: await loadVerifiedManifest(ctx, id),
      storedBytes,
      pinned: pinned.has(id),
    });
  }
  // Newest first: the reserve heuristic reads the most recent successful sizes.
  completed.sort((a, b) => b.manifest.createdAt.localeCompare(a.manifest.createdAt));
  return { completed, incomplete, totalBytes };
};

const retentionCandidates = (records: SnapshotRecord[]) =>
  records.map((record) => ({
    id: record.manifest.snapshotId,
    createdAt: new Date(record.manifest.createdAt),
    status: "completed",
    pinned: record.pinned,
  }));

/** Deletes a snapshot under a lease. Ownership is re-checked between steps; the commit marker goes first. */
const deleteSnapshotLocked = async (
  ctx: SnapshotContext,
  lease: Lease,
  id: string,
): Promise<void> => {
  assertSnapshotId(id);
  const base = `${keyPrefix(ctx)}/${id}`;
  await lease.assertHeld();
  await ctx.storage.delete(`${base}/commit.json`);
  await lease.assertHeld();
  await ctx.storage.delete(`${base}/manifest.json`);
  await ctx.storage.delete(`${base}/database.dump`);
  await ctx.storage.delete(pinKey(ctx, id));
};

/** Applies the retention policy. Pinned and protected snapshots are never returned for deletion. */
export const planPrune = async (
  ctx: SnapshotContext,
): Promise<{
  delete: SnapshotRecord[];
  keep: string[];
  reasons: Map<string, readonly string[]>;
  completed: SnapshotRecord[];
  totalBytes: number;
}> => {
  const listing = await listSnapshots(ctx);
  const decision = selectRetention(
    retentionCandidates(listing.completed),
    ctx.retention ?? DEFAULT_RETENTION_POLICY,
  );
  const byId = new Map(listing.completed.map((record) => [record.manifest.snapshotId, record]));
  return {
    delete: decision.prune
      .map((id) => byId.get(id))
      .filter((r): r is SnapshotRecord => r !== undefined),
    keep: decision.keep.map((k) => k.id),
    reasons: new Map(decision.keep.map((k) => [k.id, k.reasons])),
    completed: listing.completed,
    totalBytes: listing.totalBytes,
  };
};

const pruneLocked = async (ctx: SnapshotContext, lease: Lease): Promise<string[]> => {
  const plan = await planPrune(ctx);
  for (const record of plan.delete) {
    await deleteSnapshotLocked(ctx, lease, record.manifest.snapshotId);
  }
  return plan.delete.map((record) => record.manifest.snapshotId);
};

/** Applies retention under the namespace lease and returns the deleted IDs. */
export const pruneSnapshots = (ctx: SnapshotContext): Promise<string[]> =>
  withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), (lease) => pruneLocked(ctx, lease));

/** Deletes incomplete objects older than the grace period. Newer ones may still be uploading. */
export const cleanupIncomplete = (ctx: SnapshotContext): Promise<string[]> =>
  withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), async (lease) => {
    const { incomplete } = await listSnapshots(ctx);
    const removed: string[] = [];
    for (const { id } of incomplete) {
      if (clock(ctx).getTime() - idCreatedAt(id) < INCOMPLETE_GRACE_MS) continue;
      await deleteSnapshotLocked(ctx, lease, id);
      removed.push(id);
    }
    return removed;
  });

/** Fails closed when the new artifact cannot fit after removing retention-expired snapshots. */
const ensureHardCapacity = async (
  ctx: SnapshotContext,
  lease: Lease,
  newBytes: number,
): Promise<void> => {
  const budget = ctx.maxBytes;
  if (budget === undefined) return;
  if ((await listSnapshots(ctx)).totalBytes + newBytes <= budget) return;
  await pruneLocked(ctx, lease);
  const used = (await listSnapshots(ctx)).totalBytes;
  if (used + newBytes > budget) {
    throw new SnapshotError(
      "capacity-exceeded",
      `Backup needs ${newBytes} bytes; ${used} of ${budget} bytes are used and no more snapshots are eligible for removal.`,
    );
  }
};

/**
 * After a successful commit, reduces retained history until the next backup's reserve fits. Only
 * unpinned, non-recent snapshots are candidates, removed by rank: monthly-only, then weekly, then
 * excess daily; oldest first inside a rank. A shortfall is reported, never bypassed.
 */
export const reserveAfterCommit = async (
  ctx: SnapshotContext,
  lease: Lease,
): Promise<CapacityReport | undefined> => {
  if (ctx.maxBytes === undefined) return undefined;
  const plan = await planPrune(ctx);
  const reserveBytes = reserveBytesFor(plan.completed.map((r) => r.manifest.artifact.size));
  const candidates: ReductionCandidate[] = [];
  for (const record of plan.completed) {
    const id = record.manifest.snapshotId;
    const reasons = plan.reasons.get(id);
    const rank = reasons ? reductionRankOf(reasons, record.pinned) : undefined;
    if (rank !== undefined) {
      candidates.push({
        id,
        rank,
        createdAt: Date.parse(record.manifest.createdAt),
        storedBytes: record.storedBytes,
      });
    }
  }
  const reduction = planAdaptiveReduction({
    budgetBytes: ctx.maxBytes,
    usedBytes: plan.totalBytes,
    requiredBytes: reserveBytes,
    candidates,
  });
  for (const id of reduction.delete) {
    await deleteSnapshotLocked(ctx, lease, id);
  }
  return {
    budgetBytes: ctx.maxBytes,
    usedBytes: reduction.projectedUsedBytes,
    reserveBytes,
    reserveSatisfied: reduction.satisfied,
    reducedSnapshots: reduction.delete,
  };
};

/**
 * Creates one snapshot under the namespace lease: dump, hard capacity check, immutable upload,
 * manifest, commit marker last, retention, then post-commit reserve reduction.
 * A failure before the commit leaves only incomplete objects, which are never advertised.
 */
export const createSnapshot = (
  ctx: SnapshotContext,
  source: PostgresSource,
): Promise<BackupManifest> =>
  withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), (lease) =>
    withWorkDir(async (dir) => {
      const now = clock(ctx);
      const id = newSnapshotId(now);
      const dumpFile = join(dir, "database.dump");
      await dumpPostgres(source, dumpFile);
      await lease.assertHeld();
      const { size } = await stat(dumpFile);
      const sha256 = await sha256File(dumpFile);

      await ensureHardCapacity(ctx, lease, size);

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
      const commitFile = join(dir, "commit.json");
      await writeFile(
        commitFile,
        `${JSON.stringify({ formatVersion: 1, snapshotId: id, manifestSha256: sha256Text(manifestText), committedAt: clock(ctx).toISOString() }, null, 2)}\n`,
      );

      await lease.assertHeld();
      await ctx.storage.put(artifactKey(ctx, id), dumpFile, { overwrite: false });
      await lease.assertHeld();
      await ctx.storage.put(`${keyPrefix(ctx)}/${id}/manifest.json`, manifestFile, {
        overwrite: false,
      });
      await lease.assertHeld();
      await ctx.storage.put(`${keyPrefix(ctx)}/${id}/commit.json`, commitFile, {
        overwrite: false,
      });

      await pruneLocked(ctx, lease);
      await reserveAfterCommit(ctx, lease);
      return manifest;
    }),
  );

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

/** Restores a verified snapshot into an explicitly selected, empty database. Read-only on storage. */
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

const setPin = (ctx: SnapshotContext, id: string, pinned: boolean): Promise<void> => {
  assertSnapshotId(id);
  return withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), async (lease) => {
    await lease.assertHeld();
    if (!pinned) {
      await ctx.storage.delete(pinKey(ctx, id));
      return;
    }
    await withWorkDir(async (dir) => {
      const file = join(dir, "pin");
      await writeFile(file, "");
      await ctx.storage.put(pinKey(ctx, id), file, { overwrite: false }).catch((error: unknown) => {
        if (!(error instanceof Error && "code" in error && error.code === "exists")) throw error;
      });
    });
  });
};

export const pinSnapshot = (ctx: SnapshotContext, id: string): Promise<void> =>
  setPin(ctx, id, true);
export const unpinSnapshot = (ctx: SnapshotContext, id: string): Promise<void> =>
  setPin(ctx, id, false);
