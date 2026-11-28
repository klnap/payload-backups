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
  type Lease,
  LeaseError,
  type NamespaceState,
  readState,
  type StateChange,
  type StateGuard,
  SKEW_MARGIN_MS,
  withLease,
} from "./coordination.js";
import { type BackupManifest, parseManifest, sha256File, sha256Text } from "./manifest.js";
import {
  DEFAULT_RETENTION_POLICY,
  PROTECTED_RECENT_SNAPSHOTS,
  type RetentionPolicy,
  selectRetention,
} from "./retention.js";
import { type BackupStorageAdapter, BackupStorageError, assertNamespace } from "./storage.js";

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
    | "capacity-exceeded"
    | "not-committed"
    | "pinned"
    | "retention-floor"
    | "delete-incomplete";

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

type Physical = { total: number; bySnapshot: Map<string, number> };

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

/** A concurrent delete removes objects under a reader. That read reports not-found, never a raw storage error. */
const readObject = async (ctx: SnapshotContext, id: string, key: string, file: string) => {
  try {
    await ctx.storage.get(key, file);
  } catch (error) {
    if (error instanceof BackupStorageError && error.code === "not-found") {
      throw new SnapshotError("not-found", `Snapshot ${id} was deleted while it was being read.`);
    }
    throw error;
  }
};

/** Reads the manifest and checks it against the hash in the committed state. */
const loadManifest = async (
  ctx: SnapshotContext,
  id: string,
  manifestSha256: string,
): Promise<BackupManifest> =>
  withWorkDir(async (dir) => {
    const file = join(dir, "manifest.json");
    await readObject(ctx, id, manifestKey(ctx, id), file);
    const text = await readFile(file, "utf8");
    if (sha256Text(text) !== manifestSha256) {
      throw new SnapshotError(
        "manifest-mismatch",
        `Snapshot ${id} manifest does not match its committed state.`,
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

/** One physical listing. Coordination state is small and is not budgeted. */
const physicalUsage = async (ctx: SnapshotContext): Promise<Physical> => {
  const prefix = `${keyPrefix(ctx)}/`;
  const physical: Physical = { total: 0, bySnapshot: new Map() };
  for await (const object of ctx.storage.list(prefix)) {
    if (!object.key.startsWith(prefix)) continue;
    const id = object.key.slice(prefix.length).split("/")[0] ?? "";
    if (!SNAPSHOT_ID.test(id)) continue;
    physical.total += object.size;
    physical.bySnapshot.set(id, (physical.bySnapshot.get(id) ?? 0) + object.size);
  }
  return physical;
};

/**
 * Bytes charged for unresolved reservations: the larger of the reserved size and what has landed.
 * Counted until the same instant at which cleanup may abort the reservation. A late write that lands
 * after that margin is uncharged until it lands; the storage contract forbids landing after the signal.
 */
const reservedCharge = (state: NamespaceState, physical: Physical, now: number): number => {
  let bytes = 0;
  for (const [id, entry] of Object.entries(state.snapshots)) {
    if (entry.status !== "reserved" || now >= entry.reservedUntil + SKEW_MARGIN_MS) continue;
    bytes += Math.max(0, entry.bytes - (physical.bySnapshot.get(id) ?? 0));
  }
  return bytes;
};

/**
 * Admission guard for a reservation. Runs against the freshest state inside the write, so the check
 * and the reservation are one state version. Refuses when physical bytes plus open reservations plus
 * the new reservation exceed the budget.
 */
export const admitReservation =
  (ctx: SnapshotContext, bytes: number): StateGuard =>
  async (state) => {
    const budget = ctx.maxBytes;
    if (budget === undefined) return;
    const physical = await physicalUsage(ctx);
    const used = physical.total + reservedCharge(state, physical, clockMs(ctx));
    if (used + bytes > budget) {
      throw new SnapshotError(
        "capacity-exceeded",
        `Backup needs ${bytes} bytes; ${used} of ${budget} bytes are used and no more snapshots are eligible for removal.`,
      );
    }
  };

/**
 * One physical listing plus one state read. `completed` requires a committed state entry. Unresolved
 * reservations count toward `totalBytes` until their deadline passes.
 */
export const listSnapshots = async (ctx: SnapshotContext): Promise<NamespaceListing> => {
  assertNamespace(ctx.namespace);
  const { state } = await readState(ctx.storage, ctx.namespace);
  const physical = await physicalUsage(ctx);
  const reservedBytes = reservedCharge(state, physical, clockMs(ctx));

  const completed: SnapshotRecord[] = [];
  for (const [id, entry] of Object.entries(state.snapshots)) {
    if (entry.status !== "committed") continue;
    completed.push({
      manifest: await loadManifest(ctx, id, entry.manifestSha256),
      storedBytes: physical.bySnapshot.get(id) ?? 0,
      pinned: entry.pinned,
    });
  }
  // Newest first: the reserve heuristic reads the most recent successful sizes.
  completed.sort((a, b) => b.manifest.createdAt.localeCompare(a.manifest.createdAt));

  const incomplete = [...physical.bySnapshot]
    .filter(([id]) => state.snapshots[id]?.status !== "committed")
    .map(([id, storedBytes]) => ({ id, storedBytes }));
  return {
    completed,
    incomplete,
    totalBytes: physical.total + reservedBytes,
    reservedBytes,
  };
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

/** Removes the artifact, then the manifest. A failure reports every object that may still exist. */
const removeObjects = async (ctx: SnapshotContext, id: string): Promise<void> => {
  const keys = [artifactKey(ctx, id), manifestKey(ctx, id)];
  for (const key of keys) {
    try {
      await ctx.storage.delete(key);
    } catch (error) {
      const leftovers = await objectKeysOf(ctx, id).catch(() => keys);
      throw new SnapshotError(
        "delete-incomplete",
        `Deleting snapshot ${id} failed; it is no longer listed. Leftover object keys: ${leftovers.join(", ")}. Run delete ${id} again to finish. Cause: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
};

const objectKeysOf = async (ctx: SnapshotContext, id: string): Promise<string[]> => {
  const keys: string[] = [];
  for await (const object of ctx.storage.list(`${keyPrefix(ctx)}/${id}/`)) keys.push(object.key);
  return keys;
};

/**
 * Deletion refusals, checked on one state version. A snapshot already being deleted is allowed, so a
 * later call finishes its removal. Only the pin refusal can be overridden.
 */
const assertDeletable = (state: NamespaceState, id: string, allowPinned: boolean): void => {
  const entry = state.snapshots[id];
  if (entry?.status === "deleting") return;
  if (entry?.status !== "committed") {
    throw new SnapshotError(
      entry ? "not-committed" : "not-found",
      entry
        ? `Snapshot ${id} is not committed (status ${entry.status}). Only committed snapshots can be deleted.`
        : `No snapshot ${id} in this namespace.`,
    );
  }
  if (entry.pinned && !allowPinned) {
    throw new SnapshotError("pinned", `Snapshot ${id} is pinned. Unpin it before deleting.`);
  }
  // IDs start with their UTC creation stamp, so reverse string order is newest first, as in listings.
  const newest = Object.keys(state.snapshots)
    .filter((key) => state.snapshots[key]?.status === "committed")
    .sort((a, b) => b.localeCompare(a))
    .slice(0, PROTECTED_RECENT_SNAPSHOTS);
  if (newest.includes(id)) {
    throw new SnapshotError(
      "retention-floor",
      `Snapshot ${id} is one of the ${PROTECTED_RECENT_SNAPSHOTS} newest completed snapshots and cannot be deleted.`,
    );
  }
};

/**
 * Logs the delete first. Only a state version with status `deleting` authorizes removing objects, and
 * physical removal can be resumed by any later holder if this one stops midway. The entry is purged
 * only after its objects are gone.
 */
const deleteSnapshotLocked = async (
  ctx: SnapshotContext,
  lease: Lease,
  id: string,
  guard?: StateGuard,
): Promise<void> => {
  assertSnapshotId(id);
  await lease.record({ type: "delete", snapshotId: id }, guard);
  await removeObjects(ctx, id);
  await lease.record({ type: "purge", snapshotId: id });
};

/** Finishes physical removal for deletes logged by an earlier holder that stopped midway. */
const resumeDeletes = async (
  ctx: SnapshotContext,
  lease: Lease,
  state: NamespaceState,
): Promise<void> => {
  for (const [id, entry] of Object.entries(state.snapshots)) {
    if (entry.status !== "deleting") continue;
    await removeObjects(ctx, id);
    await lease.record({ type: "purge", snapshotId: id });
  }
};

const pruneLocked = async (ctx: SnapshotContext, lease: Lease): Promise<string[]> => {
  const plan = await planPrune(ctx);
  await resumeDeletes(ctx, lease, (await readState(ctx.storage, ctx.namespace)).state);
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
    const { state } = await readState(ctx.storage, ctx.namespace);
    const now = clockMs(ctx);
    for (const [id, entry] of Object.entries(state.snapshots)) {
      if (entry.status === "reserved" && now >= entry.reservedUntil + SKEW_MARGIN_MS) {
        await lease.record({ type: "abort", snapshotId: id });
      }
    }
    await resumeDeletes(ctx, lease, state);
    const listing = await listSnapshots(ctx);
    const removed: string[] = [];
    for (const { id } of listing.incomplete) {
      const entry = state.snapshots[id];
      if (now - (entry?.createdAt ?? idCreatedAt(id)) < INCOMPLETE_GRACE_MS) continue;
      // Never delete bytes that a holder may still be uploading under an open reservation.
      if (entry?.status === "reserved" && now < entry.reservedUntil + SKEW_MARGIN_MS) continue;
      await removeObjects(ctx, id);
      removed.push(id);
    }
    return removed;
  });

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

/** Reserves capacity atomically with the admission check. On refusal, retention runs once and retries. */
const reserveCapacity = async (
  ctx: SnapshotContext,
  lease: Lease,
  change: Extract<StateChange, { type: "reserve" }>,
): Promise<void> => {
  try {
    await lease.record(change, admitReservation(ctx, change.bytes));
  } catch (error) {
    if (!(error instanceof SnapshotError && error.code === "capacity-exceeded")) throw error;
    await pruneLocked(ctx, lease);
    await lease.record(change, admitReservation(ctx, change.bytes));
  }
};

/**
 * Creates one snapshot under the namespace lease.
 *
 * Order: dump, reservation with admission, guarded uploads, commit, retention, reserve.
 * Publication is the committed state version alone. Uploads happen before it, so a holder that loses
 * its lease during upload leaves only orphaned bytes, which stay reserved until the upload window closes.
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
      const reservedUntil = clockMs(ctx) + uploadDeadline(ctx);
      await reserveCapacity(ctx, lease, {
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
      // Uploads stop at the reservation deadline and at the lease expiry, whichever comes first.
      const uploadSignal = () =>
        AbortSignal.timeout(Math.max(0, Math.min(reservedUntil, lease.expiresAt) - clockMs(ctx)));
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

      await lease.record({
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
  const { state } = await readState(ctx.storage, ctx.namespace);
  const entry = state.snapshots[id];
  if (entry?.status !== "committed") {
    throw new SnapshotError(
      "not-found",
      `No committed snapshot ${id} in namespace ${ctx.namespace}.`,
    );
  }
  return { manifest: await loadManifest(ctx, id, entry.manifestSha256) };
};

const verifyArtifact = async (
  ctx: SnapshotContext,
  manifest: BackupManifest,
  dir: string,
): Promise<string> => {
  const file = join(dir, "database.dump");
  await readObject(ctx, manifest.snapshotId, manifest.artifact.key, file);
  const { size } = await stat(file);
  if (size !== manifest.artifact.size || (await sha256File(file)) !== manifest.artifact.sha256) {
    throw new SnapshotError(
      "artifact-mismatch",
      `Snapshot ${manifest.snapshotId} artifact does not match its manifest.`,
    );
  }
  return file;
};

/** Verifies a committed snapshot: state commit, manifest hash, artifact size and SHA-256, archive readability. */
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

export type DeleteOptions = {
  /** Library-only override for pinned snapshots. The CLI and Admin never pass it. */
  allowPinned?: boolean;
};

/**
 * Deletes one committed snapshot under the namespace lease. Refusals (not found, not committed,
 * pinned, retention floor) are checked on the freshest state. A snapshot left in `deleting` by an
 * interrupted delete is finished by calling this again. Bytes are released only after removal.
 */
export const deleteSnapshot = (
  ctx: SnapshotContext,
  id: string,
  options: DeleteOptions = {},
): Promise<void> =>
  withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), (lease) =>
    deleteSnapshotLocked(ctx, lease, id, async (state) =>
      assertDeletable(state, id, options.allowPinned === true),
    ),
  );

/** Runs the deletion refusals without changing state, so a caller can refuse before prompting. */
export const checkDeletion = async (
  ctx: SnapshotContext,
  id: string,
  options: DeleteOptions = {},
): Promise<void> => {
  assertSnapshotId(id);
  const { state } = await readState(ctx.storage, ctx.namespace);
  assertDeletable(state, id, options.allowPinned === true);
};

const setPin = (ctx: SnapshotContext, id: string, pinned: boolean): Promise<void> => {
  assertSnapshotId(id);
  return withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), (lease) =>
    lease.record({ type: "pin", snapshotId: id, pinned }, async (state) => {
      if (state.snapshots[id]?.status !== "committed") {
        throw new SnapshotError(
          "not-found",
          `No committed snapshot ${id} in namespace ${ctx.namespace}.`,
        );
      }
    }),
  );
};

export const pinSnapshot = (ctx: SnapshotContext, id: string): Promise<void> =>
  setPin(ctx, id, true);
export const unpinSnapshot = (ctx: SnapshotContext, id: string): Promise<void> =>
  setPin(ctx, id, false);
