import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  const keys = occurrenceKeys(options.namespace, options.occurrenceKey);
  if (await options.storage.stat(keys.done)) {
    return { status: "skipped", reason: "occurrence-already-handled" };
  }
  const claimContent = JSON.stringify({ claimedAt: new Date().toISOString() });
  if (!(await createMarker(options.storage, keys.claim, claimContent))) {
    if (Date.now() - (await claimedAtMs(options.storage, keys.claim)) < CLAIM_WINDOW_MS) {
      return { status: "skipped", reason: "occurrence-in-progress" };
    }
    throw new Error(
      "payload-backups: this occurrence was started by an earlier run that did not record completion. It is not retried automatically; inspect the namespace before re-running.",
    );
  }
  const manifest = await createSnapshot(
    { storage: options.storage, namespace: options.namespace },
    resolveDatabaseSource(payload, options.database),
  );
  await createMarker(options.storage, keys.done, "");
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
