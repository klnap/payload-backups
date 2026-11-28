import type { Payload, PayloadRequest } from "payload";
import { namespaceLeaseHeld } from "../core/coordination.js";
import { DEFAULT_RETENTION_POLICY } from "../core/retention.js";
import { planPrune, type SnapshotRecord } from "../core/snapshots.js";
import { SNAPSHOT_MAX_AGE_MS } from "../doctor/doctor.js";
import { payloadBackupScheduler } from "../scheduler/payload.js";
import { reportIncident, resolveIncident } from "../notifications/send.js";
import { assertAllowed, optionsOf } from "../plugin/operations.js";
import { BACKUP_TASK_SLUG, type ResolvedBackupsOptions } from "../plugin/options.js";

export type BackupHealth = "healthy" | "degraded" | "failing" | "unknown";

type LastAttempt = {
  status: "queued" | "processing" | "completed" | "failed";
  at: string;
};

type JobRow = {
  createdAt: string;
  completedAt?: string | null;
  hasError?: boolean | null;
  processing?: boolean | null;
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
  return { status, at: job.createdAt };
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
  const ctx = { storage: options.storage, namespace: options.namespace };
  const now = Date.now();

  let listing: Awaited<ReturnType<typeof planPrune>> | undefined;
  try {
    listing = await planPrune(ctx);
  } catch {
    listing = undefined;
  }
  const completed = listing?.listing.completed ?? [];
  const latest: SnapshotRecord | undefined = completed[0];
  const attempt = await lastAttemptOf(req.payload);
  const adapter = payloadBackupScheduler();
  const scheduler = await adapter.health();
  const leaseHeld = await namespaceLeaseHeld(ctx).catch(() => undefined);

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
        options.namespace,
        "overdue-backup",
        "The newest committed snapshot is older than the scheduled interval allows.",
      );
    } else {
      await resolveIncident(
        req.payload,
        options.storage,
        options.namespace,
        "overdue-backup",
        "A recent snapshot is committed.",
      );
    }
  }
  if (schedulerDegraded) {
    await reportIncident(
      req.payload,
      options.storage,
      options.namespace,
      "scheduler-degraded",
      `The backup scheduler reports ${scheduler.status}.`,
    );
  } else if (scheduler.status === "healthy") {
    await resolveIncident(
      req.payload,
      options.storage,
      options.namespace,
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
    storage: { provider: options.storage.name, engine: "postgres" as const },
    usage: {
      usedBytes: listing?.listing.totalBytes ?? null,
      maxBytes: null,
      reservedBytes,
      remainingBytes: null,
      incompleteObjects: listing?.listing.incomplete.length ?? null,
    },
    retention: {
      policy: DEFAULT_RETENTION_POLICY,
      retainedSnapshots: listing ? completed.length - listing.delete.length : null,
    },
    scheduler: {
      name: adapter.name,
      status: scheduler.status,
      lastDispatchAt: scheduler.lastDispatchAt ?? null,
      lastError: scheduler.lastError ?? null,
    },
    runner: {
      autoRunConfigured: req.payload.config.jobs?.autoRun !== undefined,
    },
    activeRun: leaseHeld ?? null,
    encryption: "not configured",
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

/** One page of committed snapshots, newest first, with retention classification. */
export const snapshotPage = async (req: PayloadRequest, page: number, limit: number) => {
  const options = optionsOf(req.payload);
  await assertAllowed(req, options.access.download);
  const plan = await planPrune({ storage: options.storage, namespace: options.namespace });
  const removal = new Set(plan.delete.map((record) => record.manifest.snapshotId));
  const rows = plan.listing.completed.map((record) => {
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
      encryption: "not configured" as const,
    };
  });
  const start = (page - 1) * limit;
  return {
    items: rows.slice(start, start + limit),
    page,
    limit,
    totalDocs: rows.length,
    totalPages: Math.max(1, Math.ceil(rows.length / limit)),
  };
};
