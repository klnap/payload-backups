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
import {
  confirmLedgerEntry,
  type EntryBody,
  type Lease,
  type LedgerEntry,
  LeaseError,
  readLedger,
  replayLedger,
  SKEW_MARGIN_MS,
  withLease,
} from "./coordination.js";
import { type BackupManifest, parseManifest, sha256File, sha256Text } from "./manifest.js";
import { DEFAULT_RETENTION_POLICY, type RetentionPolicy, selectRetention } from "./retention.js";
import { type BackupStorageAdapter, assertNamespace } from "./storage.js";

const SNAPSHOT_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z_[a-f0-9]{8}$/;
const INCOMPLETE_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LEASE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_UPLOAD_DEADLINE_MS = 2 * 60 * 60 * 1000;
/** Reserved for the manifest and commit-side metadata that follow the artifact upload. */
const MANIFEST_RESERVE_BYTES = 64 * 1024;

export class SnapshotError extends Error {
  readonly code:
    | "invalid-snapshot-id"
    | "not-found"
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
  /** An upload may not start after this window from its reservation. */
  uploadDeadlineMs?: number;
  now?: () => Date;
};

export type SnapshotRecord = {
  manifest: BackupManifest;
  /** Bytes of every physical object under the snapshot: artifact and manifest. */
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

export type NamespaceListing = {
  completed: SnapshotRecord[];
  incomplete: { id: string; storedBytes: number }[];
  /** Physical bytes in the namespace plus unresolved reservations that have not yet been uploaded. */
  totalBytes: number;
  reservedBytes: number;
};

type CommitEntry = Extract<LedgerEntry, { type: "commit" }>;
type ReserveEntry = Extract<LedgerEntry, { type: "reserve" }>;

type View = {
  commits: Map<string, CommitEntry>;
  deleted: Set<string>;
  pinned: Map<string, boolean>;
  reservations: Map<string, ReserveEntry>;
};

const keyPrefix = (ctx: SnapshotContext) => `${ctx.namespace}/snapshots`;
const artifactKey = (ctx: SnapshotContext, id: string) => `${keyPrefix(ctx)}/${id}/database.dump`;
const manifestKey = (ctx: SnapshotContext, id: string) => `${keyPrefix(ctx)}/${id}/manifest.json`;
const leaseCtx = (ctx: SnapshotContext) => ({
  storage: ctx.storage,
  namespace: ctx.namespace,
  now: ctx.now,
});
const clockMs = (ctx: SnapshotContext) => (ctx.now ?? (() => new Date()))().getTime();
const ownerId = () => `payload-backups:${process.pid}:${randomUUID()}`;
const leaseTtl = (ctx: SnapshotContext) => ctx.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
const uploadDeadline = (ctx: SnapshotContext) => ctx.uploadDeadlineMs ?? DEFAULT_UPLOAD_DEADLINE_MS;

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

/** Builds the authoritative view from valid ledger entries only. Input order is ledger order. */
const buildView = (entries: readonly LedgerEntry[], valid: ReadonlySet<number>): View => {
  const view: View = {
    commits: new Map(),
    deleted: new Set(),
    pinned: new Map(),
    reservations: new Map(),
  };
  for (const entry of entries) {
    if (!valid.has(entry.index)) continue;
    switch (entry.type) {
      case "reserve":
        view.reservations.set(entry.snapshotId, entry);
        break;
      case "commit":
        if (!view.commits.has(entry.snapshotId)) view.commits.set(entry.snapshotId, entry);
        view.reservations.delete(entry.snapshotId);
        break;
      case "abort":
        view.reservations.delete(entry.snapshotId);
        break;
      case "delete":
        view.deleted.add(entry.snapshotId);
        break;
      case "pin":
        view.pinned.set(entry.snapshotId, entry.pinned);
        break;
      default:
        break;
    }
  }
  return view;
};

const readView = async (ctx: SnapshotContext): Promise<View> => {
  const entries = await readLedger(ctx.storage, ctx.namespace);
  return buildView(entries, replayLedger(entries).valid);
};

/** Reads the manifest and checks it against the hash in the ledger commit. */
const loadManifest = async (
  ctx: SnapshotContext,
  id: string,
  commit: CommitEntry,
): Promise<BackupManifest> =>
  withWorkDir(async (dir) => {
    const file = join(dir, "manifest.json");
    await ctx.storage.get(manifestKey(ctx, id), file);
    const text = await readFile(file, "utf8");
    if (sha256Text(text) !== commit.manifestSha256) {
      throw new SnapshotError(
        "manifest-mismatch",
        `Snapshot ${id} manifest does not match its ledger commit.`,
      );
    }
    const manifest = parseManifest(text);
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
 * One physical listing plus one ledger read. `completed` requires a valid ledger commit and no valid
 * delete. Unresolved reservations count toward `totalBytes` until their deadline passes.
 */
export const listSnapshots = async (ctx: SnapshotContext): Promise<NamespaceListing> => {
  assertNamespace(ctx.namespace);
  const view = await readView(ctx);
  const prefix = `${keyPrefix(ctx)}/`;
  const physical = new Map<string, number>();
  let physicalTotal = 0;
  // Budget covers snapshot artifacts and manifests. Ledger metadata is small and is not budgeted.
  for await (const object of ctx.storage.list(prefix)) {
    if (!object.key.startsWith(prefix)) continue;
    const id = object.key.slice(prefix.length).split("/")[0] ?? "";
    if (!SNAPSHOT_ID.test(id)) continue;
    physicalTotal += object.size;
    physical.set(id, (physical.get(id) ?? 0) + object.size);
  }

  const now = clockMs(ctx);
  let reservedBytes = 0;
  for (const [id, reserve] of view.reservations) {
    // Counted until the same instant at which cleanup may abort the reservation. A late write that
    // lands inside that margin is still charged against the budget.
    if (now >= reserve.reservedUntil + SKEW_MARGIN_MS) continue;
    reservedBytes += Math.max(0, reserve.bytes - (physical.get(id) ?? 0));
  }

  const completed: SnapshotRecord[] = [];
  for (const [id, commit] of view.commits) {
    if (view.deleted.has(id)) continue;
    completed.push({
      manifest: await loadManifest(ctx, id, commit),
      storedBytes: physical.get(id) ?? 0,
      pinned: view.pinned.get(id) ?? false,
    });
  }
  // Newest first: the reserve heuristic reads the most recent successful sizes.
  completed.sort((a, b) => b.manifest.createdAt.localeCompare(a.manifest.createdAt));

  const incomplete = [...physical]
    .filter(([id]) => !(view.commits.has(id) && !view.deleted.has(id)))
    .map(([id, storedBytes]) => ({ id, storedBytes }));
  return { completed, incomplete, totalBytes: physicalTotal + reservedBytes, reservedBytes };
};

export const planPrune = async (
  ctx: SnapshotContext,
): Promise<{
  delete: SnapshotRecord[];
  reasons: Map<string, readonly string[]>;
  listing: NamespaceListing;
}> => {
  const listing = await listSnapshots(ctx);
  const decision = selectRetention(
    listing.completed.map((r) => ({
      id: r.manifest.snapshotId,
      createdAt: new Date(r.manifest.createdAt),
      status: "completed",
      pinned: r.pinned,
    })),
    ctx.retention ?? DEFAULT_RETENTION_POLICY,
  );
  const byId = new Map(listing.completed.map((r) => [r.manifest.snapshotId, r]));
  return {
    delete: decision.prune
      .map((id) => byId.get(id))
      .filter((r): r is SnapshotRecord => r !== undefined),
    reasons: new Map(decision.keep.map((k) => [k.id, k.reasons])),
    listing,
  };
};

/**
 * Logs the delete first. Only a valid delete entry authorizes removing objects, and physical removal
 * can be resumed by any later holder if this one stops midway.
 */
const deleteSnapshotLocked = async (
  ctx: SnapshotContext,
  lease: Lease,
  id: string,
): Promise<void> => {
  assertSnapshotId(id);
  await lease.record({ type: "delete", snapshotId: id });
  await removeObjects(ctx, id);
};

/** Records the commit. An "unknown" outcome is resolved by reading the ledger, never by retrying. */
const recordCommit = async (ctx: SnapshotContext, lease: Lease, body: EntryBody): Promise<void> => {
  try {
    await lease.record(body);
  } catch (error) {
    if (
      error instanceof LeaseError &&
      error.code === "unknown" &&
      error.entryIndex !== undefined &&
      (await confirmLedgerEntry(leaseCtx(ctx), error.entryIndex))
    ) {
      return; // the commit is valid in the ledger: publication happened
    }
    throw error;
  }
};

const removeObjects = async (ctx: SnapshotContext, id: string): Promise<void> => {
  await ctx.storage.delete(artifactKey(ctx, id));
  await ctx.storage.delete(manifestKey(ctx, id));
};

const pruneLocked = async (ctx: SnapshotContext, lease: Lease): Promise<string[]> => {
  const plan = await planPrune(ctx);
  // Resume physical removal for deletes logged by an earlier holder that stopped midway.
  const view = await readView(ctx);
  for (const { id } of plan.listing.incomplete) {
    if (view.deleted.has(id)) await removeObjects(ctx, id);
  }
  for (const record of plan.delete) {
    await deleteSnapshotLocked(ctx, lease, record.manifest.snapshotId);
  }
  return plan.delete.map((record) => record.manifest.snapshotId);
};

/** Applies retention under the namespace lease and returns the deleted IDs. */
export const pruneSnapshots = (ctx: SnapshotContext): Promise<string[]> =>
  withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), (lease) => pruneLocked(ctx, lease));

/**
 * Releases abandoned reservations whose upload window has closed, then deletes orphaned physical
 * objects older than the grace period. Newer objects may belong to a holder that is still uploading.
 */
export const cleanupIncomplete = (ctx: SnapshotContext): Promise<string[]> =>
  withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), async (lease) => {
    const view = await readView(ctx);
    const now = clockMs(ctx);
    for (const [id, reserve] of view.reservations) {
      if (now >= reserve.reservedUntil + SKEW_MARGIN_MS) {
        await lease.record({ type: "abort", snapshotId: id });
      }
    }
    const listing = await listSnapshots(ctx);
    const removed: string[] = [];
    for (const { id } of listing.incomplete) {
      if (now - idCreatedAt(id) < INCOMPLETE_GRACE_MS) continue;
      // Never delete bytes that a holder may still be uploading under an open reservation.
      const open = view.reservations.get(id);
      if (open && now < open.reservedUntil + SKEW_MARGIN_MS) continue;
      await removeObjects(ctx, id);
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
  const reserveBytes = reserveBytesFor(plan.listing.completed.map((r) => r.manifest.artifact.size));
  const candidates: ReductionCandidate[] = [];
  for (const record of plan.listing.completed) {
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
    usedBytes: plan.listing.totalBytes,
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
 * Creates one snapshot under the namespace lease.
 *
 * Order: dump, capacity check, reservation entry, guarded uploads, commit entry, retention, reserve.
 * Publication is the commit entry alone. Uploads happen before it, so a holder that loses its lease
 * during upload leaves only orphaned bytes, which stay reserved until the upload window closes.
 */
export const createSnapshot = (
  ctx: SnapshotContext,
  source: PostgresSource,
): Promise<BackupManifest> =>
  withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), (lease) =>
    withWorkDir(async (dir) => {
      const now = new Date(clockMs(ctx));
      const id = newSnapshotId(now);
      const dumpFile = join(dir, "database.dump");
      await dumpPostgres(source, dumpFile);
      await lease.assertHeld();
      const { size } = await stat(dumpFile);
      const sha256 = await sha256File(dumpFile);

      const reservationBytes = size + MANIFEST_RESERVE_BYTES;
      await ensureHardCapacity(ctx, lease, reservationBytes);

      const reservedUntil = clockMs(ctx) + uploadDeadline(ctx);
      await lease.record({
        type: "reserve",
        snapshotId: id,
        bytes: reservationBytes,
        reservedUntil,
      });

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

      // Uploads abort at the window's end, so a late transfer cannot land after reservedUntil.
      const uploadSignal = () => AbortSignal.timeout(Math.max(0, reservedUntil - clockMs(ctx)));
      // A holder never starts an upload after its window closes, nor after losing the lease.
      const guard = async () => {
        await lease.assertHeld();
        if (clockMs(ctx) >= reservedUntil) {
          throw new LeaseError("lost", `Upload window for ${id} closed before the next write.`);
        }
      };
      await guard();
      await ctx.storage.put(artifactKey(ctx, id), dumpFile, {
        overwrite: false,
        signal: uploadSignal(),
      });
      await guard();
      await ctx.storage.put(manifestKey(ctx, id), manifestFile, {
        overwrite: false,
        signal: uploadSignal(),
      });

      await recordCommit(ctx, lease, {
        type: "commit",
        snapshotId: id,
        manifestSha256: sha256Text(manifestText),
        bytes: size,
      });
      await pruneLocked(ctx, lease);
      await reserveAfterCommit(ctx, lease);
      return manifest;
    }),
  );

const loadCommitted = async (
  ctx: SnapshotContext,
  id: string,
): Promise<{ manifest: BackupManifest }> => {
  assertSnapshotId(id);
  const view = await readView(ctx);
  const commit = view.commits.get(id);
  if (!commit || view.deleted.has(id)) {
    throw new SnapshotError(
      "not-found",
      `No committed snapshot ${id} in namespace ${ctx.namespace}.`,
    );
  }
  return { manifest: await loadManifest(ctx, id, commit) };
};

const verifyArtifact = async (
  ctx: SnapshotContext,
  manifest: BackupManifest,
  dir: string,
): Promise<string> => {
  const file = join(dir, "database.dump");
  await ctx.storage.get(manifest.artifact.key, file);
  const { size } = await stat(file);
  if (size !== manifest.artifact.size || (await sha256File(file)) !== manifest.artifact.sha256) {
    throw new SnapshotError(
      "artifact-mismatch",
      `Snapshot ${manifest.snapshotId} artifact does not match its manifest.`,
    );
  }
  return file;
};

/** Verifies a committed snapshot: ledger commit, manifest hash, artifact size and SHA-256, archive readability. */
export const verifySnapshot = async (ctx: SnapshotContext, id: string): Promise<BackupManifest> => {
  const { manifest } = await loadCommitted(ctx, id);
  return withWorkDir(async (dir) => {
    const file = await verifyArtifact(ctx, manifest, dir);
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
  const { manifest } = await loadCommitted(ctx, id);
  return withWorkDir(async (dir) => {
    const file = await verifyArtifact(ctx, manifest, dir);
    await listPostgresArchive(file);
    await restorePostgres(target, file);
    return manifest;
  });
};

const setPin = (ctx: SnapshotContext, id: string, pinned: boolean): Promise<void> => {
  assertSnapshotId(id);
  return withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), async (lease) => {
    const view = await readView(ctx);
    if (!view.commits.has(id) || view.deleted.has(id)) {
      throw new SnapshotError(
        "not-found",
        `No committed snapshot ${id} in namespace ${ctx.namespace}.`,
      );
    }
    await lease.record({ type: "pin", snapshotId: id, pinned });
  });
};

export const pinSnapshot = (ctx: SnapshotContext, id: string): Promise<void> =>
  setPin(ctx, id, true);
export const unpinSnapshot = (ctx: SnapshotContext, id: string): Promise<void> =>
  setPin(ctx, id, false);
