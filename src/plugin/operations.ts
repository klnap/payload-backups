import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Forbidden, type Payload, type PayloadRequest } from "payload";
import { postgresSourceFromPayloadAdapter, redactedTarget } from "../adapters/database/postgres.js";
import type { BackupExecutionRequest, BackupExecutionResult } from "../core/executor.js";
import { BackupExecutorError } from "../core/executor.js";
import type { BackupDatabaseAdapter } from "../core/database.js";
import { type BackupOccurrenceResult, runBackupOccurrence } from "../core/occurrence.js";
import {
  createSnapshot,
  listSnapshots,
  SnapshotError,
  type SnapshotRecord,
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

export type BackupRunResult = BackupOccurrenceResult;

const occurrenceMarker = (namespace: string, key: string, suffix = "") =>
  `${namespace}/occurrences/${createHash("sha256").update(key).digest("hex")}${suffix}`;

const assertCoordinationSafe = (storage: ResolvedBackupsOptions["storage"]): void => {
  if (storage.coordinationSafe !== true) {
    throw new Error(
      `payload-backups: storage "${storage.name}" does not guarantee coordination safety, so backups are refused. See the recovery guide at https://github.com/klnap/payload-backups/blob/main/docs/recovery.md.`,
    );
  }
};

const createQueuedMarker = async (storage: ResolvedBackupsOptions["storage"], key: string) => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-queue-"));
  try {
    const file = join(dir, "marker");
    await writeFile(file, JSON.stringify({ queuedAt: new Date().toISOString() }));
    await storage.put(key, file, { overwrite: false });
    return true;
  } catch (error) {
    if (error instanceof BackupStorageError && error.code === "exists") return false;
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/**
 * Chooses the database source. The Payload adapter is authoritative. An explicit override is only
 * an assertion: it must name the same database, otherwise the backup fails closed.
 */
export const resolveDatabaseSource = (
  payload: Payload,
  database: ResolvedBackupsOptions["database"],
  databaseAdapter?: BackupDatabaseAdapter,
): { connectionString: string } => {
  if (databaseAdapter && databaseAdapter.engine !== "postgres") {
    if (database) return database;
    throw new Error(
      `payload-backups: the custom ${databaseAdapter.engine} database adapter requires database.connectionString.`,
    );
  }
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
  return runBackupOccurrence({
    storage: options.storage,
    occurrenceKey: options.occurrenceKey,
    run: (onWarning) =>
      createSnapshot(
        {
          storage: options.storage,
          databaseAdapter: options.databaseAdapter,
          retention: options.retention,
          encryption: options.encryption,
          manifestSigning: options.manifestSigning,
          onWarning,
        },
        resolveDatabaseSource(payload, options.database, options.databaseAdapter),
      ),
  });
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
  if (occurrence.namespace !== options.storage.namespace) {
    throw new Error(
      `payload-backups: dispatch names namespace "${occurrence.namespace}", but this installation uses "${options.storage.namespace}".`,
    );
  }
  assertCoordinationSafe(options.storage);
  // The Cloudflare dispatch key is namespace@instant. The Payload schedule uses schedule:instant for the same
  // occurrence. Both map to one key so the two schedulers cannot run the same instant twice.
  const instant = occurrence.key.slice(occurrence.key.indexOf("@") + 1);
  const occurrenceKey = `schedule:${instant}`;
  const queued = occurrenceMarker(options.storage.namespace, occurrenceKey, ".queued");
  if (!(await createQueuedMarker(options.storage, queued))) return "duplicate";
  try {
    await payload.jobs.queue({
      input: { occurrenceKey, trigger: "scheduler" },
      overrideAccess: true,
      queue: BACKUP_QUEUE,
      task: BACKUP_TASK_SLUG,
    });
  } catch (error) {
    // Nothing was queued, so a retried delivery of this occurrence must be able to queue it.
    await options.storage.delete(queued).catch(() => undefined);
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
): Promise<{ jobId: number | string; execution?: BackupExecutionResult }> => {
  const options = optionsOf(payload);
  await assertAllowed(args.req, options.access.manage);
  if (options.executor.mode === "remote") {
    const requestId = `manual:${randomUUID()}`;
    const request: BackupExecutionRequest = {
      requestId,
      trigger: "manual",
      retention: options.retention,
    };
    const execution = await dispatchRemote(options, request, () =>
      options.executor.execute(request, () =>
        runBackupReported(payload, { ...options, occurrenceKey: requestId }),
      ),
    );
    return { jobId: execution.runId ?? execution.requestId, execution };
  }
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

/** Runs the configured executor for a queued Payload, Payload schedule, or Worker occurrence. */
export const executeBackup = async (
  payload: Payload,
  options: ResolvedBackupsOptions & { occurrenceKey: string; trigger: "manual" | "schedule" },
): Promise<BackupExecutionResult> => {
  const request: BackupExecutionRequest = {
    requestId: options.occurrenceKey,
    trigger: options.trigger,
    retention: options.retention,
  };
  const runLocally = () =>
    runBackupReported(payload, { ...options, occurrenceKey: options.occurrenceKey });
  const execute = () =>
    options.executor.mode !== "remote"
      ? options.executor.execute(request, runLocally)
      : dispatchRemote(options, request, () => options.executor.execute(request, runLocally));
  return options.triggerProvider?.invoke
    ? options.triggerProvider.invoke(request, execute)
    : execute();
};

const executionKeys = (options: ResolvedBackupsOptions, requestId: string) => {
  const digest = createHash("sha256").update(requestId).digest("hex");
  return {
    claim: options.storage.namespace + "/executions/" + digest + ".json",
    result: options.storage.namespace + "/executions/" + digest + ".result.json",
  };
};

const saveExecutionResult = async (
  options: ResolvedBackupsOptions,
  result: BackupExecutionResult,
): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-execution-"));
  try {
    const file = join(dir, "result.json");
    await writeFile(file, JSON.stringify(result));
    await options.storage
      .put(executionKeys(options, result.requestId).result, file, {
        overwrite: false,
      })
      .catch((error) => {
        if (!(error instanceof BackupStorageError && error.code === "exists")) throw error;
      });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const readExecutionResult = async (
  options: ResolvedBackupsOptions,
  requestId: string,
): Promise<BackupExecutionResult | undefined> => {
  const key = executionKeys(options, requestId).result;
  if (!(await options.storage.stat(key))) return undefined;
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-execution-"));
  try {
    const file = join(dir, "result.json");
    await options.storage.get(key, file);
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<BackupExecutionResult>;
    if (parsed.requestId !== requestId || typeof parsed.state !== "string") return undefined;
    return parsed as BackupExecutionResult;
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const dispatchRemote = async (
  options: ResolvedBackupsOptions,
  request: BackupExecutionRequest,
  dispatch: () => Promise<BackupExecutionResult>,
): Promise<BackupExecutionResult> => {
  const keys = executionKeys(options, request.requestId);
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-execution-"));
  let ownsClaim = false;
  const createdAt = new Date().toISOString();
  try {
    const file = join(dir, "claim.json");
    await writeFile(
      file,
      JSON.stringify({ requestId: request.requestId, trigger: request.trigger, createdAt }),
    );
    try {
      await options.storage.put(keys.claim, file, { overwrite: false });
      ownsClaim = true;
    } catch (error) {
      if (!(error instanceof BackupStorageError && error.code === "exists")) throw error;
    }
    const previous = await readExecutionResult(options, request.requestId);
    if (!ownsClaim) {
      if (options.executor.status) return options.executor.status(request, previous);
      return previous ?? { requestId: request.requestId, state: "unknown" };
    }
    try {
      const result = await dispatch();
      await saveExecutionResult(options, result);
      return result;
    } catch (error) {
      if (error instanceof BackupExecutorError && error.outcome === "rejected") {
        await options.storage.delete(keys.claim).catch(() => undefined);
      }
      // Keep the claim after an unclassified error: the dispatch may have reached GitHub.
      throw error;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Lists committed snapshots after the access.download check. */
export const listBackups = async (
  payload: Payload,
  args: { req: PayloadRequest },
): Promise<SnapshotRecord[]> => {
  const options = optionsOf(payload);
  await assertAllowed(args.req, options.access.download);
  const listing = await listSnapshots(contextOf(options));
  return listing.completed;
};

/** Snapshot access context. Both paths use the resolved storage and namespace. */
const contextOf = (options: ResolvedBackupsOptions) => ({
  storage: options.storage,
  databaseAdapter: options.databaseAdapter,
  retention: options.retention,
  manifestSigning: options.manifestSigning,
});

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
      options.storage.namespace,
      "backup-failed",
      "The backup run failed. Check the Payload job log for the error.",
    );
    if (error instanceof SnapshotError && error.code === "capacity-exceeded") {
      await reportIncident(
        payload,
        options.storage,
        options.storage.namespace,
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
      options.storage.namespace,
      "backup-failed",
      "A backup committed again.",
    );
    // The snapshot is committed; a notification problem must not change that outcome.
    await notifyBackupCompleted(payload, options.storage.namespace, result.snapshotId).catch(
      () => undefined,
    );
  }
  return result;
};
