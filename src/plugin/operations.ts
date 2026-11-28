import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Forbidden, type Payload, type PayloadRequest } from "payload";
import { LeaseError } from "../core/coordination.js";
import { type BackupManifest, sha256File } from "../core/manifest.js";
import { postgresSourceFromPayloadAdapter, redactedTarget } from "../adapters/database/postgres.js";
import {
  checkDeletion,
  createSnapshot,
  deleteSnapshot,
  listSnapshots,
  pinSnapshot,
  planPrune,
  SnapshotError,
  type SnapshotRecord,
  unpinSnapshot,
  verifySnapshot,
} from "../core/snapshots.js";
import { BackupStorageError } from "../core/storage.js";
import { notifyBackupCompleted, reportIncident, resolveIncident } from "../notifications/send.js";
import type { OccurrenceDispatch } from "../scheduler/protocol.js";
import {
  BACKUP_QUEUE,
  BACKUP_TASK_SLUG,
  type BackupAccessFunction,
  type ResolvedBackupsOptions,
} from "./options.js";

/** Key under `config.custom` where the plugin keeps its resolved options for Local API helpers. */
export const CUSTOM_KEY = "payloadBackups";

export type BackupRunResult =
  | { status: "completed"; snapshotId: string; warnings: string[] }
  | { status: "skipped"; reason: "occurrence-already-handled" | "occurrence-in-progress" };

/**
 * Chooses the database source. The Payload adapter is authoritative. An explicit override is only
 * an assertion: it must name the same database, otherwise the backup fails closed.
 */
export const resolveDatabaseSource = (
  payload: Payload,
  database: ResolvedBackupsOptions["database"],
): { connectionString: string } => {
  const discovered = postgresSourceFromPayloadAdapter(payload.db);
  if (discovered) {
    if (
      database &&
      redactedTarget(database.connectionString) !== redactedTarget(discovered.connectionString)
    ) {
      throw new Error(
        `payload-backups: database.connectionString points to ${redactedTarget(database.connectionString)}, but Payload uses ${redactedTarget(discovered.connectionString)}. Remove the override or make both match.`,
      );
    }
    return discovered;
  }
  if (database) return database;
  throw new Error(
    "payload-backups: the Payload database adapter does not expose a connection string. Pass backups({ database: { connectionString } }) with a postgres:// URL.",
  );
};

const occurrenceKeys = (namespace: string, occurrenceKey: string) => {
  const digest = createHash("sha256").update(occurrenceKey).digest("hex");
  return {
    claim: `${namespace}/occurrences/${digest}`,
    done: `${namespace}/occurrences/${digest}.done`,
    failed: `${namespace}/occurrences/${digest}.failed`,
    queued: `${namespace}/occurrences/${digest}.queued`,
  };
};

/**
 * A claim younger than this is treated as a run in progress. It matches the default lease TTL, so a
 * run that is still alive is never reported as interrupted.
 */
const CLAIM_WINDOW_MS = 6 * 60 * 60 * 1000;

/** Creates a marker with content. Returns false when it already exists. */
const createMarker = async (
  storage: ResolvedBackupsOptions["storage"],
  key: string,
  content: string,
): Promise<boolean> => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-claim-"));
  try {
    const file = join(dir, "marker");
    await writeFile(file, content);
    await storage.put(key, file, { overwrite: false });
    return true;
  } catch (error) {
    if (error instanceof BackupStorageError && error.code === "exists") return false;
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Reads a claim time. An unreadable claim has no trustworthy time and counts as interrupted. */
const claimedAtMs = async (
  storage: ResolvedBackupsOptions["storage"],
  key: string,
): Promise<number> => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-claim-"));
  try {
    const file = join(dir, "marker");
    await storage.get(key, file);
    const parsed = JSON.parse(await readFile(file, "utf8")) as { claimedAt?: unknown };
    return typeof parsed.claimedAt === "string" ? Date.parse(parsed.claimedAt) : 0;
  } catch {
    return 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Refuses before any write when the storage cannot coordinate. Every occurrence write is a claim. */
const assertCoordinationSafe = (storage: ResolvedBackupsOptions["storage"]): void => {
  if (storage.coordinationSafe !== true) {
    throw new Error(
      `payload-backups: storage "${storage.name}" does not guarantee coordination safety, so backups are refused. See docs/coordination.md.`,
    );
  }
};

/**
 * Runs one backup for an occurrence. Two markers: a claim carrying its start time, written before the
 * run, and a done marker written after the snapshot commits.
 * - done exists: skipped.
 * - claim exists and is younger than the run window: another delivery is running it, so skipped.
 * - claim exists and the window has passed: the run was interrupted. Throws, so the failure is visible.
 */
export const runBackup = async (
  payload: Payload,
  options: ResolvedBackupsOptions & { occurrenceKey: string },
): Promise<BackupRunResult> => {
  assertCoordinationSafe(options.storage);
  const keys = occurrenceKeys(options.namespace, options.occurrenceKey);
  if (await options.storage.stat(keys.done)) {
    return { status: "skipped", reason: "occurrence-already-handled" };
  }
  // An earlier run of this occurrence that failed is reported again, never as success.
  if (await options.storage.stat(keys.failed)) {
    throw new Error(
      "payload-backups: an earlier run of this occurrence failed. It is not retried automatically; inspect the failure and the namespace before re-running.",
    );
  }
  const claimContent = JSON.stringify({ claimedAt: new Date().toISOString() });
  if (!(await createMarker(options.storage, keys.claim, claimContent))) {
    if (Date.now() - (await claimedAtMs(options.storage, keys.claim)) < CLAIM_WINDOW_MS) {
      return { status: "skipped", reason: "occurrence-in-progress" };
    }
    throw new Error(
      "payload-backups: this occurrence was interrupted before it recorded completion. It is not retried automatically; inspect the namespace before re-running.",
    );
  }
  let manifest: Awaited<ReturnType<typeof createSnapshot>>;
  // Work after the commit (retention, capacity reduction) reports here; the snapshot stays committed.
  const warnings: string[] = [];
  try {
    manifest = await createSnapshot(
      {
        storage: options.storage,
        namespace: options.namespace,
        encryption: options.encryption,
        onWarning: (message) => warnings.push(message),
      },
      resolveDatabaseSource(payload, options.database),
    );
  } catch (error) {
    // A busy lease means no dump ran: another operation holds the namespace. Release the claim so a later
    // delivery can run the occurrence. Do not record a failure for it.
    if (error instanceof LeaseError && error.code === "busy") {
      await options.storage.delete(keys.claim).catch(() => undefined);
      throw error;
    }
    // Record the failure so a re-run cannot report a false success. The marker is best effort: if it
    // cannot be written, the claim without a done marker still blocks success after the run window.
    await createMarker(
      options.storage,
      keys.failed,
      JSON.stringify({ failedAt: new Date().toISOString() }),
    ).catch(() => undefined);
    throw error;
  }
  // The snapshot is already committed. A failed done marker must not turn a successful backup into a
  // reported failure. A later delivery then sees only the claim; after the run window it fails loudly.
  await createMarker(options.storage, keys.done, "").catch(() => undefined);
  return { status: "completed", snapshotId: manifest.snapshotId, warnings };
};

/**
 * Accepts one signed scheduler dispatch. The queued marker is created exclusively, so a repeated
 * delivery of the same occurrence is a duplicate and queues nothing. The job runs through runBackup,
 * which keeps the occurrence claim as the single execution path.
 */
export const acceptDispatch = async (
  payload: Payload,
  options: ResolvedBackupsOptions,
  occurrence: OccurrenceDispatch,
): Promise<"accepted" | "duplicate"> => {
  if (occurrence.namespace !== options.namespace) {
    throw new Error(
      `payload-backups: dispatch names namespace "${occurrence.namespace}", but this installation uses "${options.namespace}".`,
    );
  }
  assertCoordinationSafe(options.storage);
  // The Cloudflare dispatch key is namespace@instant. The Payload schedule uses schedule:instant for the same
  // occurrence. Both map to one key so the two schedulers cannot run the same instant twice.
  const instant = occurrence.key.slice(occurrence.key.indexOf("@") + 1);
  const occurrenceKey = `schedule:${instant}`;
  const keys = occurrenceKeys(options.namespace, occurrenceKey);
  const queuedAt = JSON.stringify({ queuedAt: new Date().toISOString() });
  if (!(await createMarker(options.storage, keys.queued, queuedAt))) return "duplicate";
  try {
    await payload.jobs.queue({
      input: { occurrenceKey, trigger: "scheduler" },
      overrideAccess: true,
      queue: BACKUP_QUEUE,
      task: BACKUP_TASK_SLUG,
    });
  } catch (error) {
    // Nothing was queued, so a retried delivery of this occurrence must be able to queue it.
    await options.storage.delete(keys.queued).catch(() => undefined);
    throw error;
  }
  return "accepted";
};

/** Fails closed: a missing, false, non-boolean or throwing access function denies the request. */
export const assertAllowed = async (
  req: PayloadRequest,
  access: BackupAccessFunction | undefined,
): Promise<void> => {
  let allowed = false;
  if (access) {
    try {
      allowed = (await access({ req })) === true;
    } catch {
      allowed = false;
    }
  }
  if (!allowed) throw new Forbidden(req.t);
};

export const optionsOf = (payload: Payload): ResolvedBackupsOptions => {
  const options = payload.config.custom?.[CUSTOM_KEY] as ResolvedBackupsOptions | undefined;
  if (!options) {
    throw new Error("payload-backups: the backups() plugin is not in this Payload config.");
  }
  return options;
};

/** Queues a manual backup on the payload-backups queue after the access.manage check. */
export const queueBackup = async (
  payload: Payload,
  args: { req: PayloadRequest },
): Promise<{ jobId: number | string }> => {
  await assertAllowed(args.req, optionsOf(payload).access.manage);
  // Manual runs get a unique occurrence. Access was checked above, so the Jobs access policy is skipped.
  const job = await payload.jobs.queue({
    input: { occurrenceKey: `manual:${randomUUID()}`, trigger: "manual" },
    overrideAccess: true,
    queue: BACKUP_QUEUE,
    req: args.req,
    task: BACKUP_TASK_SLUG,
  });
  return { jobId: job.id };
};

/** Lists committed snapshots after the access.download check. */
export const listBackups = async (
  payload: Payload,
  args: { req: PayloadRequest },
): Promise<SnapshotRecord[]> => {
  const options = optionsOf(payload);
  await assertAllowed(args.req, options.access.download);
  const listing = await listSnapshots({ storage: options.storage, namespace: options.namespace });
  return listing.completed;
};

/** Snapshot access context. Both paths use the resolved storage and namespace. */
const contextOf = (options: ResolvedBackupsOptions) => ({
  storage: options.storage,
  namespace: options.namespace,
});

/** Snapshot IDs that the lifecycle rejects as invalid or unknown. Not an incident. */
const isUnknownSnapshot = (error: unknown): boolean =>
  error instanceof SnapshotError &&
  (error.code === "not-found" || error.code === "invalid-snapshot-id");

/**
 * Runs one backup for a queued occurrence and reports the outcome. Notifications never throw, so
 * they cannot change the committed result or the error the job reports.
 */
export const runBackupReported = async (
  payload: Payload,
  options: ResolvedBackupsOptions & { occurrenceKey: string },
): Promise<BackupRunResult> => {
  let result: BackupRunResult;
  try {
    result = await runBackup(payload, options);
  } catch (error) {
    await reportIncident(
      payload,
      options.storage,
      options.namespace,
      "backup-failed",
      "The backup run failed. Check the Payload job log for the error.",
    );
    if (error instanceof SnapshotError && error.code === "capacity-exceeded") {
      await reportIncident(
        payload,
        options.storage,
        options.namespace,
        "capacity-exceeded",
        "No snapshot is eligible for removal, so the next backup does not fit the storage budget.",
      );
    }
    throw error;
  }
  if (result.status === "completed") {
    await resolveIncident(
      payload,
      options.storage,
      options.namespace,
      "backup-failed",
      "A backup committed again.",
    );
    // The snapshot is committed; a notification problem must not change that outcome.
    await notifyBackupCompleted(payload, options.namespace, result.snapshotId).catch(
      () => undefined,
    );
  }
  return result;
};

/** Verifies one committed snapshot after the access.download check. Reports a failed verification. */
export const verifyBackup = async (
  payload: Payload,
  args: { req: PayloadRequest; id: string },
): Promise<BackupManifest> => {
  const options = optionsOf(payload);
  await assertAllowed(args.req, options.access.download);
  try {
    const manifest = await verifySnapshot(contextOf(options), args.id);
    await resolveIncident(
      payload,
      options.storage,
      options.namespace,
      "verification-failed",
      `Snapshot ${args.id} verified.`,
    );
    return manifest;
  } catch (error) {
    if (!isUnknownSnapshot(error)) {
      await reportIncident(
        payload,
        options.storage,
        options.namespace,
        "verification-failed",
        `Snapshot ${args.id} failed verification. Inspect the namespace, then verify again.`,
      );
    }
    throw error;
  }
};

/** Pins or unpins a committed snapshot after the access.manage check. */
export const setBackupPinned = async (
  payload: Payload,
  args: { req: PayloadRequest; id: string; pinned: boolean },
): Promise<void> => {
  const options = optionsOf(payload);
  await assertAllowed(args.req, options.access.manage);
  await (args.pinned ? pinSnapshot : unpinSnapshot)(contextOf(options), args.id);
};

/** Deletes one committed snapshot after the access.manage check. Refusals are enforced by the core. */
export const deleteBackup = async (
  payload: Payload,
  args: { req: PayloadRequest; id: string },
): Promise<void> => {
  const options = optionsOf(payload);
  await assertAllowed(args.req, options.access.manage);
  await deleteSnapshot(contextOf(options), args.id);
};

/** Runs the deletion refusals without deleting, after the access.manage check. */
export const checkBackupDeletion = async (
  payload: Payload,
  args: { req: PayloadRequest; id: string },
): Promise<void> => {
  const options = optionsOf(payload);
  await assertAllowed(args.req, options.access.manage);
  await checkDeletion(contextOf(options), args.id);
};

/** Returns what retention would remove, after the access.download check. Nothing is deleted. */
export const previewCleanup = async (
  payload: Payload,
  args: { req: PayloadRequest },
): Promise<{
  remove: { snapshotId: string; storedBytes: number; createdAt: string }[];
  bytesReclaimed: number;
  keep: { snapshotId: string; reasons: readonly string[] }[];
}> => {
  const options = optionsOf(payload);
  await assertAllowed(args.req, options.access.download);
  const plan = await planPrune(contextOf(options));
  const remove = plan.delete.map((record) => ({
    snapshotId: record.manifest.snapshotId,
    storedBytes: record.storedBytes,
    createdAt: record.manifest.createdAt,
  }));
  const keep = [...plan.reasons].map(([snapshotId, reasons]) => ({ snapshotId, reasons }));
  return {
    remove,
    bytesReclaimed: remove.reduce((sum, item) => sum + item.storedBytes, 0),
    keep,
  };
};

/**
 * Copies a committed snapshot artifact into a fresh directory after the access.download check.
 * The caller streams `file` and then calls `cleanup`.
 */
export const openBackupArtifact = async (
  payload: Payload,
  args: { req: PayloadRequest; id: string },
): Promise<{ file: string; size: number; cleanup: () => Promise<void> }> => {
  const options = optionsOf(payload);
  await assertAllowed(args.req, options.access.download);
  const listing = await listSnapshots(contextOf(options));
  const record = listing.completed.find((item) => item.manifest.snapshotId === args.id);
  if (!record) {
    throw new SnapshotError(
      "not-found",
      `No committed snapshot ${args.id} in namespace ${options.namespace}.`,
    );
  }
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-download-"));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const file = join(dir, "database.dump");
  try {
    await options.storage.get(record.manifest.artifact.key, file).catch((error: unknown) => {
      if (error instanceof BackupStorageError && error.code === "not-found") {
        throw new SnapshotError(
          "not-found",
          `Snapshot ${args.id} was deleted while it was being downloaded.`,
        );
      }
      throw error;
    });
    // Never serve bytes that do not match the committed manifest: the operator would restore them.
    const { size } = await stat(file);
    if (
      size !== record.manifest.artifact.size ||
      (await sha256File(file)) !== record.manifest.artifact.sha256
    ) {
      throw new SnapshotError(
        "artifact-mismatch",
        `Snapshot ${args.id} artifact does not match its manifest.`,
      );
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { file, size: record.manifest.artifact.size, cleanup };
};
