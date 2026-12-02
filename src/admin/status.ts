import type { Payload, PayloadRequest } from "payload";
import { namespaceLeaseHeld } from "../core/coordination.js";
import type { BackupExecutionRequest, BackupExecutionResult } from "../core/executor.js";
import { planPrune, type SnapshotRecord } from "../core/snapshots.js";
import { PROTECTED_RECENT_SNAPSHOTS } from "../core/retention.js";
import { SNAPSHOT_MAX_AGE_MS } from "../core/health.js";
import { reportIncident, resolveIncident } from "../notifications/send.js";
import {
  assertAllowed,
  latestRemoteExecutionStatus,
  optionsOf,
  readRemoteExecutionStatus,
} from "../plugin/operations.js";
import { BACKUP_TASK_SLUG, type ResolvedBackupsOptions } from "../plugin/options.js";
import { payloadBackupScheduler } from "../scheduler/payload.js";

type BackupHealth = "healthy" | "degraded" | "failing" | "unknown";

type LastAttempt = {
  status: "queued" | "processing" | "accepted" | "running" | "completed" | "failed" | "unknown";
  at: string;
  requestId?: string;
  runId?: string;
  runUrl?: string;
};

type JobRow = {
  createdAt: string;
  completedAt?: string | null;
  hasError?: boolean | null;
  processing?: boolean | null;
  input?: unknown;
};

/** Last queued or scheduled attempt, read from the Payload jobs collection. */
const lastAttemptOf = async (payload: Payload): Promise<LastAttempt | undefined> => {
  const found = await payload.find({
    collection: "payload-jobs" as never,
    overrideAccess: true,
    limit: 1,
    sort: "-createdAt",
    where: { taskSlug: { equals: BACKUP_TASK_SLUG } } as never,
  });
  const job = found.docs[0] as unknown as JobRow | undefined;
  if (!job) return undefined;
  const status = job.completedAt
    ? "completed"
    : job.hasError
      ? "failed"
      : job.processing
        ? "processing"
        : "queued";
  const input = job.input as { occurrenceKey?: unknown } | undefined;
  const requestId = typeof input?.occurrenceKey === "string" ? input.occurrenceKey : undefined;
  return { status, at: job.createdAt, ...(requestId && { requestId }) };
};

const ageSeconds = (iso: string, now: number): number =>
  Math.max(0, Math.floor((now - Date.parse(iso)) / 1000));

/**
 * Backup status for the Admin view. Reads only: listing, the jobs collection, the lease and the
 * scheduler. It reports each state as observed, and `unknown` when it cannot be observed.
 * Notifications for overdue backups and scheduler health are observed here, because the view is
 * the only periodic reader in this package.
 */
export const backupStatus = async (req: PayloadRequest) => {
  const options: ResolvedBackupsOptions = optionsOf(req.payload);
  await assertAllowed(req, options.access.download);
  const ctx = {
    storage: options.storage,
    retention: options.retention,
    manifestSigning: options.manifestSigning,
  };
  const now = Date.now();

  let listing: Awaited<ReturnType<typeof planPrune>> | undefined;
  try {
    listing = await planPrune(ctx);
  } catch {
    listing = undefined;
  }
  const completed = listing?.listing.completed ?? [];
  const latest: SnapshotRecord | undefined = completed[0];
  const jobAttempt = await lastAttemptOf(req.payload);
  let attempt: LastAttempt | undefined = jobAttempt;
  if (options.executor.mode === "remote" && jobAttempt?.requestId) {
    const request: BackupExecutionRequest = {
      requestId: jobAttempt.requestId,
      trigger: jobAttempt.requestId.startsWith("schedule:") ? "schedule" : "manual",
    };
    try {
      const remote: BackupExecutionResult = await readRemoteExecutionStatus(options, request);
      attempt = {
        status: remote.state,
        at: jobAttempt.at,
        requestId: jobAttempt.requestId,
        ...(remote.runId && { runId: remote.runId }),
        ...(remote.runUrl && { runUrl: remote.runUrl }),
      };
    } catch {
      attempt = { status: "unknown", at: jobAttempt.at, requestId: jobAttempt.requestId };
    }
  }
  if (options.executor.mode === "remote") {
    const latest = await latestRemoteExecutionStatus(options).catch(() => undefined);
    if (latest && (!attempt || Date.parse(latest.at) > Date.parse(attempt.at))) {
      attempt = {
        status: latest.execution.state,
        at: latest.at,
        requestId: latest.execution.requestId,
        ...(latest.execution.runId && { runId: latest.execution.runId }),
        ...(latest.execution.runUrl && { runUrl: latest.execution.runUrl }),
      };
    }
  }
  const adapter = payloadBackupScheduler();
  const scheduler = await adapter.health();
  const leaseHeld = await namespaceLeaseHeld({
    storage: options.storage,
    namespace: options.storage.namespace,
  }).catch(() => undefined);

  const overdue =
    options.schedule !== undefined &&
    latest !== undefined &&
    now - Date.parse(latest.manifest.createdAt) > SNAPSHOT_MAX_AGE_MS;
  const attemptFailed =
    attempt?.status === "failed" &&
    (latest === undefined || Date.parse(attempt.at) > Date.parse(latest.manifest.createdAt));
  const schedulerDegraded = scheduler.status === "degraded" || scheduler.status === "unavailable";

  let health: BackupHealth = "healthy";
  if (!listing) health = "unknown";
  else if (attemptFailed) health = "failing";
  else if (!latest) health = "unknown";
  else if (overdue || schedulerDegraded) health = "degraded";

  if (listing && options.schedule && latest) {
    if (overdue) {
      await reportIncident(
        req.payload,
        options.storage,
        options.storage.namespace,
        "overdue-backup",
        "The newest committed snapshot is older than the scheduled interval allows.",
      );
    } else {
      await resolveIncident(
        req.payload,
        options.storage,
        options.storage.namespace,
        "overdue-backup",
        "A recent snapshot is committed.",
      );
    }
  }
  if (schedulerDegraded) {
    await reportIncident(
      req.payload,
      options.storage,
      options.storage.namespace,
      "scheduler-degraded",
      `The backup scheduler reports ${scheduler.status}.`,
    );
  } else if (scheduler.status === "healthy") {
    await resolveIncident(
      req.payload,
      options.storage,
      options.storage.namespace,
      "scheduler-degraded",
      "The backup scheduler is healthy.",
    );
  }

  const reservedBytes = listing?.listing.reservedBytes ?? null;
  return {
    health,
    checkedAt: new Date(now).toISOString(),
    lastSuccessfulSnapshot: latest
      ? {
          id: latest.manifest.snapshotId,
          createdAt: latest.manifest.createdAt,
          ageSeconds: ageSeconds(latest.manifest.createdAt, now),
        }
      : null,
    lastAttempt: attempt ?? null,
    nextRun: scheduler.nextRunAt ?? null,
    storage: { provider: options.storage.name, engine: options.databaseAdapter.engine },
    usage: {
      usedBytes: listing?.listing.totalBytes ?? null,
      maxBytes: null,
      reservedBytes,
      remainingBytes: null,
      incompleteObjects: listing?.listing.incomplete.length ?? null,
    },
    retention: {
      policy: options.retention,
      retainedSnapshots: listing ? completed.length - listing.delete.length : null,
    },
    scheduler: {
      name: options.scheduleSource ?? adapter.name,
      status: scheduler.status,
      lastDispatchAt: scheduler.lastDispatchAt ?? null,
      lastError: scheduler.lastError ?? null,
    },
    runner: {
      autoRunConfigured: req.payload.config.jobs?.autoRun !== undefined,
      executor: options.executor.name,
      executionMode: options.executor.mode,
      scheduleSource: options.scheduleSource ?? "none",
    },
    activeRun: leaseHeld ?? null,
    encryption: options.encryption
      ? `enabled, ${options.encryption.recipients.length} recipient(s)`
      : "not configured",
    access: {
      manage: await allowed(req, options.access.manage),
      download: true,
    },
  };
};

const allowed = async (
  req: PayloadRequest,
  access: ResolvedBackupsOptions["access"]["manage"],
): Promise<boolean> => {
  try {
    await assertAllowed(req, access);
    return true;
  } catch {
    return false;
  }
};

export type SnapshotCursor = { createdAt: string; id: string };

const CURSOR_PATTERN = /^(.+)\|(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z_[a-f0-9]{8})$/;

const encodeCursor = (record: SnapshotRecord): string =>
  Buffer.from(`${record.manifest.createdAt}|${record.manifest.snapshotId}`).toString("base64url");

/** Reads a cursor this module wrote. Anything else, including a malformed time or ID, is null. */
export const decodeCursor = (value: string): SnapshotCursor | null => {
  const match = CURSOR_PATTERN.exec(Buffer.from(value, "base64url").toString("utf8"));
  if (!match || !Number.isFinite(Date.parse(match[1]))) return null;
  return { createdAt: match[1], id: match[2] };
};

/** Newest first by creation time, then by ID, so the order is total and repeatable. */
const newestFirst = (a: SnapshotRecord, b: SnapshotRecord): number => {
  return (
    Date.parse(b.manifest.createdAt) - Date.parse(a.manifest.createdAt) ||
    (a.manifest.snapshotId < b.manifest.snapshotId
      ? -1
      : a.manifest.snapshotId > b.manifest.snapshotId
        ? 1
        : 0)
  );
};

/** Derives page refusals from the validated listing instead of rereading every manifest per row. */
const refusalOf = (record: SnapshotRecord, protectedRecent: ReadonlySet<string>): string | null => {
  if (record.restoreHold !== undefined) return "restore-in-progress";
  if (record.pinned) return "pinned";
  return protectedRecent.has(record.manifest.snapshotId) ? "retention-floor" : null;
};

/**
 * One page of committed snapshots, newest first, with retention classification. The cursor is the
 * last row of the previous page, so a backup committed between requests never shifts later pages.
 * Delete refusals are reported only to callers with manage access; they come from the core.
 */
export const snapshotPage = async (
  req: PayloadRequest,
  cursor: SnapshotCursor | null,
  limit: number,
) => {
  const options = optionsOf(req.payload);
  await assertAllowed(req, options.access.download);
  const canManage = await allowed(req, options.access.manage);
  const ctx = {
    storage: options.storage,
    retention: options.retention,
    manifestSigning: options.manifestSigning,
  };
  const plan = await planPrune(ctx);
  const removal = new Set(plan.delete.map((record) => record.manifest.snapshotId));
  const ordered = [...plan.listing.completed].sort(newestFirst);
  const protectedRecent = new Set(
    ordered.slice(0, PROTECTED_RECENT_SNAPSHOTS).map((record) => record.manifest.snapshotId),
  );
  const remaining = cursor
    ? ordered.filter(
        (record) =>
          record.manifest.createdAt < cursor.createdAt ||
          (record.manifest.createdAt === cursor.createdAt &&
            record.manifest.snapshotId < cursor.id),
      )
    : ordered;
  const records = remaining.slice(0, limit);
  const items = await Promise.all(
    records.map(async (record) => {
      const id = record.manifest.snapshotId;
      return {
        id,
        createdAt: record.manifest.createdAt,
        sizeBytes: record.manifest.artifact.size,
        storedBytes: record.storedBytes,
        durationMs: null,
        status: "completed" as const,
        verification: "unknown" as const,
        retention: removal.has(id) ? ["removal-candidate"] : [...(plan.reasons.get(id) ?? [])],
        pinned: record.pinned,
        encryption: record.manifest.encryption ? ("encrypted" as const) : ("unencrypted" as const),
        deletion: canManage ? { refusal: refusalOf(record, protectedRecent) } : null,
      };
    }),
  );
  return {
    namespace: options.storage.namespace,
    items,
    limit,
    totalDocs: ordered.length,
    nextCursor: remaining.length > limit ? encodeCursor(records[records.length - 1]) : null,
  };
};
