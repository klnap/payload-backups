import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Forbidden, type Payload, type PayloadRequest } from "payload";
import { postgresSourceFromPayloadAdapter, redactedTarget } from "../adapters/database/postgres.js";
import { sha256Text } from "../core/manifest.js";
import { createSnapshot, listSnapshots, type SnapshotRecord } from "../core/snapshots.js";
import { BackupStorageError } from "../core/storage.js";
import {
  BACKUP_QUEUE,
  BACKUP_TASK_SLUG,
  type BackupAccessFunction,
  type ResolvedBackupsOptions,
} from "./options.js";

/** Key under `config.custom` where the plugin keeps its resolved options for Local API helpers. */
export const CUSTOM_KEY = "payloadBackups";

export type BackupRunResult =
  | { status: "completed"; snapshotId: string }
  | { status: "skipped"; reason: "occurrence-already-handled" };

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

/**
 * Claims an occurrence with an exclusive storage write. Payload deletes completed job records by
 * default, so job records cannot prove that an occurrence ran. The claim lives beside the snapshots,
 * outside the snapshot prefix, and is never removed: each occurrence runs at most once.
 */
const claimOccurrence = async (
  storage: ResolvedBackupsOptions["storage"],
  namespace: string,
  occurrenceKey: string,
): Promise<boolean> => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-claim-"));
  try {
    const file = join(dir, "claim.json");
    await writeFile(
      file,
      `${JSON.stringify({ occurrenceKey, claimedAt: new Date().toISOString() })}\n`,
    );
    await storage.put(`${namespace}/occurrences/${sha256Text(occurrenceKey)}`, file, {
      overwrite: false,
    });
    return true;
  } catch (error) {
    if (error instanceof BackupStorageError && error.code === "exists") return false;
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * Runs one backup for an occurrence. A repeat of an occurrence that was already claimed returns
 * `skipped` without touching the database or creating a snapshot. A failed run is not retried.
 */
export const runBackup = async (
  payload: Payload,
  options: ResolvedBackupsOptions & { occurrenceKey: string },
): Promise<BackupRunResult> => {
  if (!(await claimOccurrence(options.storage, options.namespace, options.occurrenceKey))) {
    return { status: "skipped", reason: "occurrence-already-handled" };
  }
  const manifest = await createSnapshot(
    { storage: options.storage, namespace: options.namespace },
    resolveDatabaseSource(payload, options.database),
  );
  return { status: "completed", snapshotId: manifest.snapshotId };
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

const optionsOf = (payload: Payload): ResolvedBackupsOptions => {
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
