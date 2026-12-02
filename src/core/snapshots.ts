import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  postgresBackupDatabase,
  withPostgresVerificationDatabase,
} from "../adapters/database/postgres.js";
import {
  isDatabaseConsistency,
  isDatabaseEngine,
  type BackupDatabaseAdapter,
  type DatabaseSource,
} from "./database.js";
import {
  decryptFile,
  EncryptionError,
  encryptFile,
  parseRecipients,
  recipientFingerprint,
} from "../encryption/age.js";
import {
  planAdaptiveReduction,
  type ReductionCandidate,
  reductionRankOf,
  reserveBytesFor,
} from "./capacity.js";
import {
  clearRestoreHold,
  isPublishedSnapshot,
  type Lease,
  LeaseError,
  type NamespaceState,
  readState,
  type RestoreReport,
  SNAPSHOT_ID,
  type SnapshotState,
  type StateChange,
  type StateGuard,
  withLease,
} from "./coordination.js";
import {
  type BackupManifest,
  type ManifestEncryption,
  manifestSerializer,
  type ManifestSigningOptions,
  parseManifest,
  sha256File,
  sha256Text,
} from "./manifest.js";
import {
  normalizeRetentionPolicy,
  PROTECTED_RECENT_SNAPSHOTS,
  type RetentionPolicy,
  selectRetention,
} from "./retention.js";
import { assertNamespace, type BackupStorageAdapter, BackupStorageError } from "./storage.js";

const INCOMPLETE_GRACE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LEASE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_UPLOAD_DEADLINE_MS = 2 * 60 * 60 * 1000;
/** Reserved for the manifest and commit-side metadata that follow the artifact upload. */
const MANIFEST_RESERVE_BYTES = 64 * 1024;
/** Limits independent manifest reads while keeping provider latency from serializing whole-namespace reads. */
const MANIFEST_READ_CONCURRENCY = 8;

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
    | "delete-incomplete"
    | "upload-in-progress"
    | "identity-required"
    | "identity-mismatch"
    | "decrypt-failed"
    | "database-engine-mismatch"
    | "database-adapter-error"
    | "restore-in-progress"
    | "restore-target-not-empty";

  constructor(code: SnapshotError["code"], message: string) {
    super(message);
    this.name = "SnapshotError";
    this.code = code;
  }
}

export type SnapshotContext = {
  storage: BackupStorageAdapter;
  /** Defaults to the first-party PostgreSQL adapter. */
  databaseAdapter?: BackupDatabaseAdapter;
  /** Explicit storage budget in decimal bytes. Omitted means no budget. */
  maxBytes?: number;
  retention?: RetentionPolicy;
  leaseTtlMs?: number;
  /** An upload may not start after this window from its reservation. */
  uploadDeadlineMs?: number;
  /** Public keys only. Omitted means artifacts are stored unencrypted, as before. */
  encryption?: { recipients: readonly string[] };
  manifestSigning?: ManifestSigningOptions;
  /**
   * Receives warnings about unresolved reservations and about work after a commit. Neither fails the caller.
   * Defaults to stderr.
   */
  onWarning?: (message: string) => void;
  now?: () => Date;
};

export type SnapshotRecord = {
  manifest: BackupManifest;
  /** Bytes of every physical object under the snapshot: artifact and manifest. */
  storedBytes: number;
  pinned: boolean;
  restoreHold?: string;
  committedAt?: number;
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

const keyPrefix = (ctx: SnapshotContext) => `${ctx.storage.namespace}/snapshots`;
const artifactKey = (ctx: SnapshotContext, id: string) => `${keyPrefix(ctx)}/${id}/database.dump`;
const manifestKey = (ctx: SnapshotContext, id: string) => `${keyPrefix(ctx)}/${id}/manifest.json`;
const leaseCtx = (ctx: SnapshotContext) => ({
  storage: ctx.storage,
  namespace: ctx.storage.namespace,
  now: ctx.now,
});
const clockMs = (ctx: SnapshotContext) => (ctx.now ?? (() => new Date()))().getTime();
const ownerId = () => `payload-backups:${process.pid}:${randomUUID()}`;
const leaseTtl = (ctx: SnapshotContext) => ctx.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
const uploadDeadline = (ctx: SnapshotContext) => ctx.uploadDeadlineMs ?? DEFAULT_UPLOAD_DEADLINE_MS;
const databaseAdapterOf = (ctx: SnapshotContext): BackupDatabaseAdapter =>
  ctx.databaseAdapter ?? postgresBackupDatabase;

const assertManifestEngine = (ctx: SnapshotContext, manifest: BackupManifest): void => {
  const adapter = databaseAdapterOf(ctx);
  if (manifest.engine !== adapter.engine) {
    throw new SnapshotError(
      "database-engine-mismatch",
      `Snapshot ${manifest.snapshotId} uses the ${manifest.engine} adapter, but this installation is configured for ${adapter.engine}.`,
    );
  }
};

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

const WORK_DIR_PREFIX = "payload-backups-work-";
/** A holder loses its lease after the lease TTL, so a work directory older than that has no live owner. */
const STALE_WORK_MS = DEFAULT_LEASE_TTL_MS;

/**
 * Removes work directories left by a killed process (SIGKILL skips `finally`), which can hold
 * plaintext dumps. Only this package's prefix, owned by the current uid, and older than STALE_WORK_MS.
 */
const sweepStaleWorkDirs = async (): Promise<void> => {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const root = tmpdir();
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    if (!entry.startsWith(WORK_DIR_PREFIX)) continue;
    const path = join(root, entry);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory() || info.uid !== uid || Date.now() - info.mtimeMs < STALE_WORK_MS) {
      continue;
    }
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
};

const withWorkDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
  await sweepStaleWorkDirs();
  // mkdtemp creates the directory with mode 0700, so the files inside are private to this uid.
  const dir = await mkdtemp(join(tmpdir(), WORK_DIR_PREFIX));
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

const parseSnapshotManifest = (ctx: SnapshotContext, id: string, text: string): BackupManifest => {
  const manifest = parseManifest(text, ctx.manifestSigning);
  if (
    manifest.snapshotId !== id ||
    manifest.namespace !== ctx.storage.namespace ||
    manifest.artifact.key !== artifactKey(ctx, id)
  ) {
    throw new SnapshotError(
      "manifest-mismatch",
      `Snapshot ${id} manifest identity or artifact key is invalid.`,
    );
  }
  return manifest;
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
    return parseSnapshotManifest(ctx, id, text);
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
 * Bytes charged for unresolved reservations: the reserved size less what has landed. A reservation is charged
 * until it is resolved, not until its deadline: an abandoned upload may still land after the deadline.
 */
const reservedCharge = (state: NamespaceState, physical: Physical): number => {
  let bytes = 0;
  for (const [id, entry] of Object.entries(state.snapshots)) {
    if (entry.status !== "reserved") continue;
    bytes += Math.max(0, entry.bytes - (physical.bySnapshot.get(id) ?? 0));
  }
  return bytes;
};

/**
 * Admission guard for a reservation. Runs against the freshest state inside the write, so the check
 * and the reservation are one authoritative state. Refuses when physical bytes plus open reservations plus
 * the new reservation exceed the budget.
 */
export const admitReservation =
  (ctx: SnapshotContext, bytes: number): StateGuard =>
  async (state) => {
    const budget = ctx.maxBytes;
    if (budget === undefined) return;
    const physical = await physicalUsage(ctx);
    const used = physical.total + reservedCharge(state, physical);
    // A charge that is not finite cannot be compared with the budget: refuse rather than admit.
    if (!Number.isFinite(used)) {
      throw new SnapshotError(
        "capacity-exceeded",
        "Capacity cannot be verified: the charged bytes are not finite.",
      );
    }
    if (used + bytes > budget) {
      throw new SnapshotError(
        "capacity-exceeded",
        `Backup needs ${bytes} bytes; ${used} of ${budget} bytes are used and no more snapshots are eligible for removal.`,
      );
    }
  };

/**
 * Reads a namespace listing against an already-read authoritative state. Each committed manifest is
 * still downloaded, hash-checked and signature-checked; only independent reads run concurrently.
 */
export const listSnapshotsFromState = async (
  ctx: SnapshotContext,
  state: NamespaceState,
): Promise<NamespaceListing> => {
  assertNamespace(ctx.storage.namespace);
  const physical = await physicalUsage(ctx);
  const reservedBytes = reservedCharge(state, physical);

  const published = Object.entries(state.snapshots).filter((entry) =>
    isPublishedSnapshot(entry[1]),
  );
  const completed: SnapshotRecord[] = [];
  for (let offset = 0; offset < published.length; offset += MANIFEST_READ_CONCURRENCY) {
    const batch = published.slice(offset, offset + MANIFEST_READ_CONCURRENCY);
    const records = await Promise.all(
      batch.map(async ([id, entry]) => {
        if (!isPublishedSnapshot(entry)) return undefined;
        return {
          manifest: await loadManifest(ctx, id, entry.manifestSha256),
          storedBytes: physical.bySnapshot.get(id) ?? 0,
          pinned: entry.pinned,
          ...(entry.status === "restoring" && { restoreHold: entry.restoreHold }),
          ...(entry.committedAt !== undefined && { committedAt: entry.committedAt }),
        } satisfies SnapshotRecord;
      }),
    );
    completed.push(...records.filter((record): record is SnapshotRecord => record !== undefined));
  }

  // Match retention ordering so equal-time listings and explicit deletion agree.
  completed.sort(
    (a, b) =>
      Date.parse(b.manifest.createdAt) - Date.parse(a.manifest.createdAt) ||
      (a.manifest.snapshotId < b.manifest.snapshotId
        ? -1
        : a.manifest.snapshotId > b.manifest.snapshotId
          ? 1
          : 0),
  );

  const incomplete = [...physical.bySnapshot]
    .filter(([id]) => !isPublishedSnapshot(state.snapshots[id]))
    .map(([id, storedBytes]) => ({ id, storedBytes }));
  return {
    completed,
    incomplete,
    totalBytes: physical.total + reservedBytes,
    reservedBytes,
  };
};

/**
 * One physical listing plus one state read. `completed` requires a committed state entry. Unresolved
 * reservations count toward `totalBytes` until they are resolved.
 */
export const listSnapshots = async (ctx: SnapshotContext): Promise<NamespaceListing> => {
  assertNamespace(ctx.storage.namespace);
  const { state } = await readState(ctx.storage, ctx.storage.namespace);
  return listSnapshotsFromState(ctx, state);
};

export const planPrune = async (
  ctx: SnapshotContext,
): Promise<{
  delete: SnapshotRecord[];
  reasons: Map<string, readonly string[]>;
  listing: NamespaceListing;
}> => {
  const retention = normalizeRetentionPolicy(ctx.retention);
  const head = await readState(ctx.storage, ctx.storage.namespace);
  if (head.etag !== undefined) {
    if (head.state.protocolVersion !== 2) {
      throw new LeaseError(
        "migration-required",
        `Namespace ${ctx.storage.namespace} uses the legacy coordination format. Adopt its retention policy before planning a prune.`,
      );
    }
    if (!head.state.retentionPolicy || head.state.retentionRevision === undefined) {
      throw new LeaseError(
        "retention-policy-required",
        `Namespace ${ctx.storage.namespace} has no adopted retention policy. Adopt it before planning a prune.`,
      );
    }
    if (!samePolicy(head.state.retentionPolicy, retention)) {
      throw new LeaseError(
        "retention-policy-conflict",
        `Retention policy conflict for ${ctx.storage.namespace}: stored revision ${head.state.retentionRevision} does not match this runner.`,
      );
    }
  }
  const listing = await listSnapshotsFromState(ctx, head.state);
  const decision = selectRetention(
    listing.completed.map((r) => ({
      id: r.manifest.snapshotId,
      createdAt: new Date(r.manifest.createdAt),
      status: "completed",
      pinned: r.pinned || r.restoreHold !== undefined,
    })),
    retention,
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
 * Deletion refusals, checked on one authoritative state. A snapshot already being deleted is allowed, so a
 * later call finishes its removal. Only the pin refusal can be overridden.
 */
const assertDeletable = async (
  ctx: SnapshotContext,
  state: NamespaceState,
  id: string,
  allowPinned: boolean,
): Promise<void> => {
  const entry = state.snapshots[id];
  if (entry?.status === "deleting") return;
  if (!isPublishedSnapshot(entry)) {
    throw new SnapshotError(
      entry ? "not-committed" : "not-found",
      entry
        ? `Snapshot ${id} is not committed (status ${entry.status}). Only committed snapshots can be deleted.`
        : `No snapshot ${id} in this namespace.`,
    );
  }
  if (entry.restoreHold !== undefined) {
    throw new SnapshotError(
      "restore-in-progress",
      `Snapshot ${id} is protected by restore hold ${entry.restoreHold}.`,
    );
  }
  if (entry.pinned && !allowPinned) {
    throw new SnapshotError("pinned", `Snapshot ${id} is pinned. Unpin it before deleting.`);
  }
  // Use manifest timestamps and the retention planner's deterministic tie-breaker. State timestamps
  // are recorded after a backup reservation, and IDs encode only seconds followed by random bytes.
  const candidates = [];
  for (const [snapshotId, snapshot] of Object.entries(state.snapshots)) {
    if (!isPublishedSnapshot(snapshot)) continue;
    const manifest = await loadManifest(ctx, snapshotId, snapshot.manifestSha256);
    candidates.push({
      id: snapshotId,
      createdAt: new Date(manifest.createdAt),
      status: "completed",
      pinned: false,
    });
  }
  const newest = selectRetention(candidates, { daily: 0, weekly: 0, monthly: 0 })
    .keep.filter((snapshot) => snapshot.reasons.includes("recent"))
    .map((snapshot) => snapshot.id);
  if (newest.includes(id)) {
    throw new SnapshotError(
      "retention-floor",
      `Snapshot ${id} is one of the ${PROTECTED_RECENT_SNAPSHOTS} newest completed snapshots and cannot be deleted.`,
    );
  }
};

/**
 * Logs the delete first. Only a state with status `deleting` authorizes removing objects, and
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
  const logged = await lease.record({ type: "delete", snapshotId: id }, guard);
  if (
    !logged &&
    (await readState(ctx.storage, ctx.storage.namespace)).state.snapshots[id]?.status !== "deleting"
  ) {
    throw new SnapshotError("restore-in-progress", `Deletion of snapshot ${id} was refused.`);
  }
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
  const policy = normalizeRetentionPolicy(ctx.retention);
  const policyRevision = await lease.assertRetentionPolicy(policy);
  await resolveReservations(
    ctx,
    lease,
    (await readState(ctx.storage, ctx.storage.namespace)).state,
  );
  const plan = await planPrune(ctx);
  await resumeDeletes(ctx, lease, (await readState(ctx.storage, ctx.storage.namespace)).state);
  for (const record of plan.delete) {
    await deleteSnapshotLocked(ctx, lease, record.manifest.snapshotId, async (state) => {
      if (
        state.retentionRevision !== policyRevision ||
        !state.retentionPolicy ||
        !samePolicy(state.retentionPolicy, policy)
      ) {
        throw new LeaseError(
          "retention-policy-revision",
          `Retention policy changed while pruning ${ctx.storage.namespace}; no further snapshots will be deleted.`,
        );
      }
    });
  }
  return plan.delete.map((record) => record.manifest.snapshotId);
};

const samePolicy = (left: RetentionPolicy, right: RetentionPolicy): boolean => {
  const a = normalizeRetentionPolicy(left);
  const b = normalizeRetentionPolicy(right);
  return a.daily === b.daily && a.weekly === b.weekly && a.monthly === b.monthly;
};

/** Applies retention under the namespace lease and returns the deleted IDs. */
export const pruneSnapshots = (ctx: SnapshotContext): Promise<string[]> => {
  const normalized = { ...ctx, retention: normalizeRetentionPolicy(ctx.retention) };
  return withLease(
    leaseCtx(normalized),
    ownerId(),
    leaseTtl(normalized),
    (lease) => pruneLocked(normalized, lease),
    { retentionPolicy: normalized.retention },
  );
};

/**
 * Fences the artifact key of an unresolved reservation whose artifact is absent. The conditional create
 * commits before any later artifact write, and a later write to the key fails with "exists". Returns false
 * when an artifact landed at the key first.
 */
const fenceArtifact = (ctx: SnapshotContext, id: string): Promise<boolean> =>
  withWorkDir(async (dir) => {
    const file = join(dir, "fence");
    await writeFile(file, "");
    try {
      await ctx.storage.put(artifactKey(ctx, id), file, { overwrite: false });
      return true;
    } catch (error) {
      if (error instanceof BackupStorageError && error.code === "exists") return false;
      throw error;
    }
  });

/**
 * Aborts the in-progress uploads of an artifact key, for a caller that has fenced the key or found no reservation.
 * Returns false when uploads may remain. An adapter that lists uploads but cannot abort them returns false.
 * The result never releases a charge: an empty listing does not prove that no create will be applied later.
 */
const retireUploads = async (ctx: SnapshotContext, id: string): Promise<boolean> => {
  if (!ctx.storage.abortUploads) return ctx.storage.listUploads === undefined;
  try {
    return await ctx.storage.abortUploads(artifactKey(ctx, id));
  } catch {
    return false;
  }
};

/**
 * Resolves one unresolved reservation under the lease. An earlier holder's request may still land, so a
 * reservation is resolved only by a definitive outcome:
 * - the artifact landed: it is verified against the stored manifest, the manifest is written, and the
 *   commit is recorded. A mismatch throws, and the reservation stays charged;
 * - the artifact is absent, or the key holds a zero-byte fence: the key is fenced and its uploads are
 *   aborted, but the reservation is never released. A create the holder started can still be applied after
 *   any listing. Release needs a configured, verified incomplete-upload lifecycle bound, which does not exist
 *   yet, so the charge stays and the reservation needs operator intervention.
 */
const resolveReservation = async (
  ctx: SnapshotContext,
  lease: Lease,
  id: string,
  entry: Extract<SnapshotState, { status: "reserved" }>,
): Promise<void> => {
  const key = artifactKey(ctx, id);
  const first = await ctx.storage.stat(key);
  if ((first === null && (await fenceArtifact(ctx, id))) || first?.size === 0) {
    if (ctx.storage.listUploads === undefined) {
      await lease.record({ type: "abort", snapshotId: id });
      return;
    }
    const retired = await retireUploads(ctx, id);
    throw new SnapshotError(
      "upload-in-progress",
      `Snapshot ${id} has no artifact, so an upload may still be created. Its ${entry.bytes} bytes stay charged and need operator intervention${retired ? "" : "; its uploads could not be aborted"}.`,
    );
  }
  const landed = first ?? (await ctx.storage.stat(key));
  const manifestText = entry.manifest;
  if (manifestText === undefined) {
    throw new SnapshotError(
      "artifact-mismatch",
      `Snapshot ${id} has no manifest to verify its artifact.`,
    );
  }
  const manifest = parseSnapshotManifest(ctx, id, manifestText);
  if (landed?.size !== manifest.artifact.size) {
    throw new SnapshotError(
      "artifact-mismatch",
      `Snapshot ${id} artifact does not match its reservation.`,
    );
  }
  await withWorkDir(async (dir) => {
    const file = join(dir, "database.dump");
    await readObject(ctx, id, key, file);
    if ((await sha256File(file)) !== manifest.artifact.sha256) {
      throw new SnapshotError(
        "artifact-mismatch",
        `Snapshot ${id} artifact does not match its reservation.`,
      );
    }
  });
  await withWorkDir(async (dir) => {
    const file = join(dir, "manifest.json");
    await writeFile(file, manifestText);
    try {
      await ctx.storage.put(manifestKey(ctx, id), file, { overwrite: false });
    } catch (error) {
      if (!(error instanceof BackupStorageError && error.code === "exists")) throw error;
      // A manifest from an earlier attempt is accepted only when it is byte-identical.
      await loadManifest(ctx, id, sha256Text(manifestText));
    }
  });
  await lease.record({
    type: "commit",
    snapshotId: id,
    manifestSha256: sha256Text(manifestText),
    bytes: manifest.artifact.size,
  });
};

/**
 * Resolves every unresolved reservation. One that cannot be resolved stays charged, is reported through
 * `onWarning`, and does not stop the others, so the namespace keeps working and its bytes stay counted.
 */
const resolveReservations = async (
  ctx: SnapshotContext,
  lease: Lease,
  state: NamespaceState,
): Promise<void> => {
  for (const [id, entry] of Object.entries(state.snapshots)) {
    if (entry.status !== "reserved") continue;
    await resolveReservation(ctx, lease, id, entry).catch((error: unknown) => {
      const cause = error instanceof Error ? error.message : String(error);
      (ctx.onWarning ?? console.warn)(
        `Reservation ${id} is unresolved and stays charged: ${cause}`,
      );
    });
  }
};

/**
 * Resolves unresolved reservations, finishes interrupted deletes, then deletes orphaned physical objects
 * older than the grace period. Objects with a state entry are never removed here. A zero-byte artifact key
 * is a fence and is kept: removing it would let a late artifact write land. A reservation whose artifact is
 * absent is fenced and its uploads are aborted, but its charge is kept (see `resolveReservation`).
 */
export const cleanupIncomplete = (ctx: SnapshotContext): Promise<string[]> =>
  withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), (lease) => cleanupLocked(ctx, lease));

/** Cleanup body. The caller holds the lease, so it also runs inside `createSnapshot` before each reservation. */
const cleanupLocked = async (ctx: SnapshotContext, lease: Lease): Promise<string[]> => {
  await resolveReservations(
    ctx,
    lease,
    (await readState(ctx.storage, ctx.storage.namespace)).state,
  );
  // Uploads are listed before the state is read: a reservation is recorded before its upload starts.
  const uploadKeys: string[] = [];
  if (ctx.storage.listUploads) {
    for await (const key of ctx.storage.listUploads(`${keyPrefix(ctx)}/`)) uploadKeys.push(key);
  }
  const { state } = await readState(ctx.storage, ctx.storage.namespace);
  await resumeDeletes(ctx, lease, state);
  for (const key of uploadKeys) {
    const id = key.slice(keyPrefix(ctx).length + 1).split("/")[0] ?? "";
    // No reservation accounts for this upload, so nothing can count it: abort it. A completion that still lands
    // leaves an unrecorded object, which the orphan rule below removes after the grace period.
    if (SNAPSHOT_ID.test(id) && state.snapshots[id] === undefined) {
      await retireUploads(ctx, id);
    }
  }
  const listing = await listSnapshots(ctx);
  const now = clockMs(ctx);
  const removed: string[] = [];
  for (const { id, storedBytes } of listing.incomplete) {
    if (storedBytes === 0 || state.snapshots[id] !== undefined) continue;
    if (now - idCreatedAt(id) < INCOMPLETE_GRACE_MS) continue;
    await removeObjects(ctx, id);
    removed.push(id);
  }
  return removed;
};

/**
 * What `cleanupIncomplete` would fence and abort, and remove, now. Read-only. `abort` lists reservations whose
 * artifact is absent or a zero-byte fence: cleanup fences them and aborts their uploads, but keeps their charge.
 */
export const planCleanup = async (
  ctx: SnapshotContext,
): Promise<{ abort: string[]; remove: string[] }> => {
  const { state } = await readState(ctx.storage, ctx.storage.namespace);
  const abort: string[] = [];
  for (const [id, entry] of Object.entries(state.snapshots)) {
    if (entry.status !== "reserved") continue;
    const landed = await ctx.storage.stat(artifactKey(ctx, id));
    if (landed === null || landed.size === 0) abort.push(id);
  }
  const now = clockMs(ctx);
  const listing = await listSnapshotsFromState(ctx, state);
  const remove = confirmedOrphanIds(state, listing, now);
  return { abort, remove };
};

/** Applies the cleanup grace rule to an already validated physical listing without re-reading manifests. */
export const confirmedOrphanIds = (
  state: NamespaceState,
  listing: NamespaceListing,
  now: number,
): string[] =>
  listing.incomplete
    .filter(
      ({ id, storedBytes }) =>
        storedBytes > 0 &&
        state.snapshots[id] === undefined &&
        now - idCreatedAt(id) >= INCOMPLETE_GRACE_MS,
    )
    .map(({ id }) => id);

/**
 * After a successful commit, reduces retained history until the next backup's reserve fits. Only
 * unpinned, non-recent snapshots are candidates, removed by rank: monthly-only, then weekly, then
 * excess daily; oldest first inside a rank. A shortfall is reported, never bypassed.
 */
export const reserveAfterCommit = async (
  ctx: SnapshotContext,
  lease: Lease,
): Promise<CapacityReport | undefined> => {
  const retention = normalizeRetentionPolicy(ctx.retention);
  ctx = { ...ctx, retention };
  if (ctx.maxBytes === undefined) return undefined;
  const policyRevision = await lease.assertRetentionPolicy(retention);
  const plan = await planPrune(ctx);
  const reserveBytes = reserveBytesFor(plan.listing.completed.map((r) => r.manifest.artifact.size));
  const candidates: ReductionCandidate[] = [];
  for (const record of plan.listing.completed) {
    const id = record.manifest.snapshotId;
    const reasons = plan.reasons.get(id);
    const rank = reasons
      ? reductionRankOf(reasons, record.pinned || record.restoreHold !== undefined)
      : undefined;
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
    await deleteSnapshotLocked(ctx, lease, id, async (state) => {
      if (
        state.retentionRevision !== policyRevision ||
        !state.retentionPolicy ||
        !samePolicy(state.retentionPolicy, retention)
      ) {
        throw new LeaseError(
          "retention-policy-revision",
          `Retention policy changed while reducing capacity for ${ctx.storage.namespace}; no further snapshots will be deleted.`,
        );
      }
    });
  }
  return {
    budgetBytes: ctx.maxBytes,
    usedBytes: reduction.projectedUsedBytes,
    reserveBytes,
    reserveSatisfied: reduction.satisfied,
    reducedSnapshots: reduction.delete,
  };
};

/** A snapshot whose dump and manifest exist locally. Its reservation, uploads and commit use the same values. */
export type SnapshotDraft = {
  id: string;
  /** The stored object: the dump, or its ciphertext when encrypted. */
  artifactFile: string;
  manifestText: string;
  reservedUntil: number;
};

/** Reserves capacity atomically with the admission check. On refusal, retention runs once and retries. */
export const reserveSnapshot = async (
  ctx: SnapshotContext,
  lease: Lease,
  draft: SnapshotDraft,
): Promise<void> => {
  ctx = { ...ctx, retention: normalizeRetentionPolicy(ctx.retention) };
  const { size } = await stat(draft.artifactFile);
  const change: Extract<StateChange, { type: "reserve" }> = {
    type: "reserve",
    snapshotId: draft.id,
    bytes: size + MANIFEST_RESERVE_BYTES,
    reservedUntil: draft.reservedUntil,
    manifest: draft.manifestText,
  };
  const reserve = async () => {
    if (!(await lease.record(change, admitReservation(ctx, change.bytes)))) {
      throw new SnapshotError(
        "restore-in-progress",
        `Snapshot ID ${draft.id} is protected by a restore hold.`,
      );
    }
  };
  try {
    await reserve();
  } catch (error) {
    if (!(error instanceof SnapshotError && error.code === "capacity-exceeded")) throw error;
    await pruneLocked(ctx, lease);
    await reserve();
  }
};

/** Refuses an upload that starts after the window closed or after the lease was lost. */
const assertWindow = async (ctx: SnapshotContext, lease: Lease, draft: SnapshotDraft) => {
  await lease.assertHeld();
  if (clockMs(ctx) >= draft.reservedUntil) {
    throw new LeaseError("lost", `Upload window for ${draft.id} closed before the next write.`);
  }
};

/** Uploads abort at the window's end or the lease expiry, so a late transfer is abandoned by the client. */
const windowSignal = (ctx: SnapshotContext, lease: Lease, draft: SnapshotDraft) =>
  AbortSignal.timeout(Math.max(0, Math.min(draft.reservedUntil, lease.expiresAt) - clockMs(ctx)));

/** Uploads the artifact. A failure may still land later: the reservation stays unresolved until fenced. */
export const uploadArtifact = async (
  ctx: SnapshotContext,
  lease: Lease,
  draft: SnapshotDraft,
): Promise<void> => {
  await assertWindow(ctx, lease, draft);
  await ctx.storage.put(artifactKey(ctx, draft.id), draft.artifactFile, {
    overwrite: false,
    signal: windowSignal(ctx, lease, draft),
  });
};

/** Uploads the manifest after the artifact. */
export const uploadManifest = (
  ctx: SnapshotContext,
  lease: Lease,
  draft: SnapshotDraft,
): Promise<void> =>
  withWorkDir(async (dir) => {
    await assertWindow(ctx, lease, draft);
    const file = join(dir, "manifest.json");
    await writeFile(file, draft.manifestText);
    await ctx.storage.put(manifestKey(ctx, draft.id), file, {
      overwrite: false,
      signal: windowSignal(ctx, lease, draft),
    });
  });

/**
 * Records the commit. Publication is the committed state alone. Throws when the state refuses the commit, so a
 * snapshot is never reported as committed without the state showing it.
 */
export const commitSnapshot = async (lease: Lease, draft: SnapshotDraft): Promise<void> => {
  const written = await lease.record({
    type: "commit",
    snapshotId: draft.id,
    manifestSha256: sha256Text(draft.manifestText),
    bytes: parseManifest(draft.manifestText).artifact.size,
  });
  if (!written) {
    throw new SnapshotError(
      "not-committed",
      `Snapshot ${draft.id} was not committed: its reservation is no longer open.`,
    );
  }
};

/** Housekeeping after the commit. The snapshot stays committed; the failure is reported as a warning. */
const warnAfterCommit = (ctx: SnapshotContext, step: string, error: unknown): void => {
  const cause = error instanceof Error ? error.message : String(error);
  (ctx.onWarning ?? console.warn)(`Snapshot committed, but ${step} failed: ${cause}`);
};

/**
 * Creates one snapshot under the namespace lease.
 *
 * Order: dump, encryption when configured, manifest, orphan cleanup, reservation with admission, artifact,
 * manifest, commit, then retention and reserve. Reservation and manifest size the stored object, which is the
 * ciphertext when encrypted. Publication is the committed state alone. Uploads happen before it, so a holder
 * that loses its lease during upload leaves an unresolved reservation, which stays charged until it is resolved.
 */
export const createSnapshot = (
  ctx: SnapshotContext,
  source: DatabaseSource,
): Promise<BackupManifest> => {
  const retention = normalizeRetentionPolicy(ctx.retention);
  ctx = { ...ctx, retention };
  return withLease(
    leaseCtx(ctx),
    ownerId(),
    leaseTtl(ctx),
    async (lease) => {
      await lease.assertRetentionPolicy(retention);
      return withWorkDir(async (dir) => {
        const now = new Date(clockMs(ctx));
        const id = newSnapshotId(now);
        const recipients = ctx.encryption && parseRecipients(ctx.encryption.recipients);
        const serializeManifest = manifestSerializer(ctx.manifestSigning);
        const dumpFile = join(dir, "database.dump");
        const database = databaseAdapterOf(ctx);
        const dump = await database.dump(source, dumpFile);
        if (
          !isDatabaseEngine(database.engine) ||
          dump.engine !== database.engine ||
          !isDatabaseConsistency(dump.consistency) ||
          typeof dump.format !== "string" ||
          dump.format.length === 0 ||
          dump.format.length > 128 ||
          typeof dump.serverVersion !== "string" ||
          dump.serverVersion.length === 0 ||
          typeof dump.toolVersion !== "string" ||
          dump.toolVersion.length === 0
        ) {
          throw new SnapshotError(
            "database-adapter-error",
            "The configured database adapter returned invalid dump metadata.",
          );
        }
        await lease.assertHeld();
        await database.verifyArchive(dumpFile);
        await lease.assertHeld();
        let artifactFile = dumpFile;
        let encryption: ManifestEncryption | undefined;
        if (recipients) {
          // The plaintext dump is removed as soon as it is encrypted, before any upload.
          await chmod(dumpFile, 0o600);
          artifactFile = join(dir, "database.dump.age");
          await encryptFile(dumpFile, artifactFile, recipients);
          await rm(dumpFile, { force: true });
          encryption = {
            format: "age-v1",
            recipientCount: recipients.length,
            recipientFingerprints: recipients.map(recipientFingerprint),
          };
        }
        // Size and hash describe the stored object: the ciphertext when encrypted.
        const { size } = await stat(artifactFile);
        const sha256 = await sha256File(artifactFile);
        const manifest: BackupManifest = {
          formatVersion: 1,
          snapshotId: id,
          namespace: ctx.storage.namespace,
          createdAt: now.toISOString(),
          engine: dump.engine,
          serverVersion: dump.serverVersion,
          toolVersion: dump.toolVersion,
          format: dump.format,
          consistency: dump.consistency,
          artifact: { key: artifactKey(ctx, id), size, sha256 },
          ...(encryption && { encryption }),
        };
        // Orphans from crashed runs count against the budget, so reclaim them under the lease before this reservation.
        await cleanupLocked(ctx, lease);
        const draft: SnapshotDraft = {
          id,
          artifactFile,
          manifestText: serializeManifest(manifest),
          reservedUntil: clockMs(ctx) + uploadDeadline(ctx),
        };
        await reserveSnapshot(ctx, lease, draft);
        await uploadArtifact(ctx, lease, draft);
        await uploadManifest(ctx, lease, draft);
        await commitSnapshot(lease, draft);
        await pruneLocked(ctx, lease).catch((error: unknown) =>
          warnAfterCommit(ctx, "retention", error),
        );
        await reserveAfterCommit(ctx, lease).catch((error: unknown) =>
          warnAfterCommit(ctx, "capacity reduction", error),
        );
        return manifest;
      });
    },
    { retentionPolicy: retention },
  );
};

const loadCommitted = async (
  ctx: SnapshotContext,
  id: string,
): Promise<{ manifest: BackupManifest }> => {
  assertSnapshotId(id);
  const { state } = await readState(ctx.storage, ctx.storage.namespace);
  const entry = state.snapshots[id];
  if (!isPublishedSnapshot(entry)) {
    throw new SnapshotError(
      "not-found",
      `No committed snapshot ${id} in namespace ${ctx.storage.namespace}.`,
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

/**
 * Verifies a committed snapshot: state commit, manifest hash, artifact size and SHA-256, archive readability.
 * An encrypted artifact is checked by its ciphertext hash only: reading it needs an identity, which
 * verification never takes. Restore reads the archive after decryption.
 */
export const verifySnapshot = async (ctx: SnapshotContext, id: string): Promise<BackupManifest> => {
  const { manifest } = await loadCommitted(ctx, id);
  assertManifestEngine(ctx, manifest);
  return withWorkDir(async (dir) => {
    const file = await verifyArtifact(ctx, manifest, dir);
    if (!manifest.encryption) await databaseAdapterOf(ctx).verifyArchive(file);
    return manifest;
  });
};

type RestoreOptions = {
  /**
   * age identity file content (AGE-SECRET-KEY-1...). Required for encrypted snapshots. The caller
   * supplies it from an operator-chosen source; the backup runner never has one.
   */
  identity?: string;
};

/** Maps decryption failures to snapshot errors. The identity and age's stderr never appear in them. */
const decryptArtifact = async (
  id: string,
  input: string,
  output: string,
  identity: string,
): Promise<void> => {
  try {
    await decryptFile(input, output, identity);
  } catch (error) {
    if (error instanceof EncryptionError && error.code === "identity-mismatch") {
      throw new SnapshotError(
        "identity-mismatch",
        `The identity does not match any recipient of snapshot ${id}. Use a recipient or recovery identity for this snapshot.`,
      );
    }
    if (error instanceof EncryptionError && error.code === "decrypt-failed") {
      throw new SnapshotError("decrypt-failed", `Snapshot ${id}: ${error.message}`);
    }
    throw error;
  }
};

/** Materializes, decrypts and validates the archive before a restore can touch a database. */
const withVerifiedArchive = async <T>(
  ctx: SnapshotContext,
  id: string,
  options: RestoreOptions,
  use: (file: string, manifest: BackupManifest) => Promise<T>,
): Promise<T> => {
  const { manifest } = await loadCommitted(ctx, id);
  assertManifestEngine(ctx, manifest);
  if (manifest.encryption && !options.identity) {
    throw new SnapshotError(
      "identity-required",
      `Snapshot ${id} is encrypted. Pass an identity (--identity or --identity-env) to restore it.`,
    );
  }
  const database = databaseAdapterOf(ctx);
  return withWorkDir(async (dir) => {
    let file = await verifyArtifact(ctx, manifest, dir);
    if (manifest.encryption && options.identity) {
      // verifyArtifact stored the ciphertext as database.dump, so the plaintext needs its own name.
      const plain = join(dir, "decrypted.dump");
      await decryptArtifact(id, file, plain, options.identity);
      file = plain;
    }
    await database.verifyArchive(file);
    return use(file, manifest);
  });
};

const withVerifiedRestoreArtifact = async <T>(
  ctx: SnapshotContext,
  id: string,
  options: RestoreOptions & { recordRestore?: boolean },
  use: (file: string, manifest: BackupManifest) => Promise<T>,
): Promise<T> => {
  assertSnapshotId(id);
  const token = randomUUID().replaceAll("-", "");
  const coordination = leaseCtx(ctx);
  await withLease(coordination, ownerId(), leaseTtl(ctx), async (lease) => {
    await lease.record({ type: "hold-restore", snapshotId: id, token }, async (state) => {
      const snapshot = state.snapshots[id];
      if (!isPublishedSnapshot(snapshot)) {
        throw new SnapshotError(
          "not-found",
          `No committed snapshot ${id} in namespace ${ctx.storage.namespace}.`,
        );
      }
      if (snapshot.restoreHold !== undefined) {
        throw new SnapshotError(
          "restore-in-progress",
          `Snapshot ${id} already has restore hold ${snapshot.restoreHold}.`,
        );
      }
    });
  });
  const start = performance.now();
  let report: RestoreReport | undefined;
  let outcome: { value: T } | { error: unknown };
  try {
    const value = await withVerifiedArchive(ctx, id, options, async (file, manifest) => {
      const restored = await use(file, manifest);
      if (options.recordRestore) {
        report = {
          snapshotId: id,
          completedAt: clockMs(ctx),
          durationMs: Math.round(performance.now() - start),
          bytes: manifest.artifact.size,
        };
      }
      return restored;
    });
    outcome = { value };
  } catch (error) {
    outcome = { error };
  }
  try {
    await clearRestoreHold(coordination, id, token, report);
  } catch (error) {
    const message = `Could not release restore hold ${token} on snapshot ${id}.`;
    if ("error" in outcome) throw new AggregateError([outcome.error, error], message);
    throw new Error(message, { cause: error });
  }
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
};

/**
 * Restores a verified snapshot into an explicitly selected, empty database with a durable restore hold.
 */
export const restoreSnapshot = (
  ctx: SnapshotContext,
  id: string,
  target: DatabaseSource,
  options: RestoreOptions = {},
): Promise<BackupManifest> => {
  const database = databaseAdapterOf(ctx);
  return withVerifiedRestoreArtifact(
    ctx,
    id,
    { ...options, recordRestore: true },
    async (file, manifest) => {
      // The adapter must still enforce emptiness at the point it restores, since a target can
      // change between this check and the restore operation.
      if (!(await database.isEmpty(target))) {
        throw new SnapshotError(
          "restore-target-not-empty",
          `Restore target is not empty. Use a fresh ${database.engine} database.`,
        );
      }
      await database.restore(target, file);
      return manifest;
    },
  );
};

export type SnapshotRestoreVerificationOptions = {
  /** age identity file content (AGE-SECRET-KEY-1...). Required for encrypted snapshots. */
  identity?: string;
  /** Maintenance database on a dedicated PostgreSQL verification server. The role needs CREATEDB. */
  server: DatabaseSource;
  /** Throw if application-level checks fail. Close any application resources before returning. */
  checkApplication?: (target: DatabaseSource) => Promise<void>;
};

export type SnapshotRestoreVerification = {
  snapshotId: string;
  level: "restore-verified" | "application-verified";
};

/** Restore a PostgreSQL snapshot into a database created specifically for this verification. */
export const verifySnapshotRestore = async (
  ctx: SnapshotContext,
  id: string,
  options: SnapshotRestoreVerificationOptions,
): Promise<SnapshotRestoreVerification> => {
  if (databaseAdapterOf(ctx) !== postgresBackupDatabase) {
    throw new SnapshotError(
      "database-adapter-error",
      "Verification restores require the first-party PostgreSQL adapter.",
    );
  }
  const { server, checkApplication } = options;
  return withVerifiedRestoreArtifact(ctx, id, options, (file, manifest) =>
    withPostgresVerificationDatabase(server, async (target) => {
      await postgresBackupDatabase.restore(target, file);
      await checkApplication?.(target);
      return {
        snapshotId: manifest.snapshotId,
        level: checkApplication ? "application-verified" : "restore-verified",
      };
    }),
  );
};

type DeleteOptions = {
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
      assertDeletable(ctx, state, id, options.allowPinned === true),
    ),
  );

/** Runs the deletion refusals without changing state, so a caller can refuse before prompting. */
export const checkDeletion = async (
  ctx: SnapshotContext,
  id: string,
  options: DeleteOptions = {},
): Promise<void> => {
  assertSnapshotId(id);
  const { state } = await readState(ctx.storage, ctx.storage.namespace);
  await assertDeletable(ctx, state, id, options.allowPinned === true);
};

const setPin = async (ctx: SnapshotContext, id: string, pinned: boolean): Promise<void> => {
  assertSnapshotId(id);
  await withLease(leaseCtx(ctx), ownerId(), leaseTtl(ctx), (lease) =>
    lease.record({ type: "pin", snapshotId: id, pinned }, async (state) => {
      if (!isPublishedSnapshot(state.snapshots[id])) {
        throw new SnapshotError(
          "not-found",
          `No committed snapshot ${id} in namespace ${ctx.storage.namespace}.`,
        );
      }
    }),
  );
};

export const pinSnapshot = (ctx: SnapshotContext, id: string): Promise<void> =>
  setPin(ctx, id, true);
export const unpinSnapshot = (ctx: SnapshotContext, id: string): Promise<void> =>
  setPin(ctx, id, false);
