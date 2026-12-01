import { execFile } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { namespaceLeaseHeld, readState } from "../core/coordination.js";
import type { ManifestSigningOptions } from "../core/manifest.js";
import { planReconcile } from "../core/reconcile.js";
import { listSnapshots } from "../core/snapshots.js";
import { assertNamespace, type BackupStorageAdapter } from "../core/storage.js";

const run = promisify(execFile);

/** A committed snapshot older than this is reported. Daily schedules leave a margin beyond 24 hours. */
export const SNAPSHOT_MAX_AGE_MS = 26 * 60 * 60 * 1000;
/** Capacity warning threshold, matching the 80% notification. */
export const CAPACITY_WARN_RATIO = 0.8;

export type CheckStatus = "ok" | "warn" | "fail";

export type DoctorCheck = {
  name: string;
  status: CheckStatus;
  message: string;
  /** Set for warn and fail. One sentence naming the fix. */
  remediation?: string;
  details?: Record<string, string | number | null>;
};

export type DoctorOptions = {
  /** Filesystem storage root. Used for the configuration check. */
  storageRoot?: string;
  namespace: string;
  storage: BackupStorageAdapter;
  maxBytes?: number;
  rpoMs?: number;
  manifestSigning?: ManifestSigningOptions;
  now?: () => Date;
};

const ok = (name: string, message: string): DoctorCheck => ({ name, status: "ok", message });
const problem = (
  name: string,
  status: "warn" | "fail",
  message: string,
  remediation: string,
): DoctorCheck => ({ name, status, message, remediation });

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Reads a tool's first version line. A missing binary is reported, not thrown. */
const toolVersion = async (name: string): Promise<DoctorCheck> => {
  const check = `tool:${name}`;
  try {
    const { stdout } = await run(name, ["--version"], { timeout: 10_000 });
    return ok(check, stdout.split("\n")[0]?.trim() || `${name} found`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return problem(
      check,
      "fail",
      code === "ENOENT" ? `${name} is not on PATH.` : `${name} did not report a version.`,
      `Install the PostgreSQL client tools, so that ${name} is on PATH, and run doctor again.`,
    );
  }
};

const configurationChecks = async (options: DoctorOptions): Promise<DoctorCheck[]> => {
  const checks: DoctorCheck[] = [];
  try {
    assertNamespace(options.namespace);
    checks.push(ok("config:namespace", `Namespace "${options.namespace}" is valid.`));
  } catch (error) {
    checks.push(
      problem(
        "config:namespace",
        "fail",
        errorText(error),
        "Use lowercase segments separated by slashes, for example acme/production.",
      ),
    );
  }
  if (options.storageRoot === undefined) return checks;
  try {
    const info = await stat(options.storageRoot);
    if (!info.isDirectory()) throw new Error("not a directory");
    await access(options.storageRoot, constants.R_OK | constants.W_OK);
    checks.push(ok("config:storage-dir", "Storage directory is readable and writable."));
  } catch {
    checks.push(
      problem(
        "config:storage-dir",
        "fail",
        `Storage directory ${options.storageRoot} is missing, not a directory, or not writable.`,
        "Create the directory, or pass the correct --storage-dir, and grant write access.",
      ),
    );
  }
  return checks;
};

const storageReachable = async (options: DoctorOptions): Promise<DoctorCheck> => {
  try {
    for await (const _first of options.storage.list(`${options.namespace}/`)) break;
    return ok("storage:reachable", "Storage lists the namespace.");
  } catch (error) {
    return problem(
      "storage:reachable",
      "fail",
      `Storage could not be listed: ${errorText(error)}`,
      "Check the storage location and permissions, then run doctor again.",
    );
  }
};

const snapshotAge = async (options: DoctorOptions): Promise<DoctorCheck> => {
  const { completed } = await listSnapshots({
    storage: options.storage,
    namespace: options.namespace,
    now: options.now,
    manifestSigning: options.manifestSigning,
  });
  const latest = completed[0];
  if (!latest) {
    return problem(
      "snapshot:latest",
      options.rpoMs === undefined ? "warn" : "fail",
      `No committed snapshot in namespace ${options.namespace}.`,
      "Run `payload-backups create` once, then check that the schedule runs.",
    );
  }
  const now = (options.now ?? (() => new Date()))().getTime();
  const startedAt = Date.parse(latest.manifest.createdAt);
  if (!Number.isFinite(startedAt) || startedAt > now) {
    throw new Error("The latest snapshot has an invalid or future start time.");
  }
  const ageMs = now - startedAt;
  const hours = (ageMs / 3_600_000).toFixed(1);
  const committedAt =
    latest.committedAt === undefined ? null : new Date(latest.committedAt).toISOString();
  const message = `Latest snapshot ${latest.manifest.snapshotId}: ${latest.manifest.artifact.size} bytes, ${hours} hours since backup start, committed ${committedAt ?? "at an unrecorded time"}.`;
  const exceeds = ageMs > (options.rpoMs ?? SNAPSHOT_MAX_AGE_MS);
  const outcome = exceeds
    ? problem(
        "snapshot:latest",
        options.rpoMs === undefined ? "warn" : "fail",
        options.rpoMs === undefined ? message : `${message} Configured RPO exceeded.`,
        "Check the backup schedule and the last run's logs, then run `payload-backups create`.",
      )
    : ok("snapshot:latest", message);
  return {
    ...outcome,
    details: {
      snapshotId: latest.manifest.snapshotId,
      committedAt,
      bytes: latest.manifest.artifact.size,
      backupAgeMs: ageMs,
      rpoMs: options.rpoMs ?? null,
    },
  };
};

const latestRestore = async ({ storage, namespace }: DoctorOptions): Promise<DoctorCheck> => {
  const { state } = await readState(storage, namespace);
  const report = state.lastRestore;
  if (!report) {
    return problem(
      "restore:latest",
      "warn",
      "No successful restore has been recorded.",
      "Record a successful restore in this namespace.",
    );
  }
  const completedAt = new Date(report.completedAt).toISOString();
  return {
    ...ok(
      "restore:latest",
      `Restored ${report.snapshotId} at ${completedAt} in ${report.durationMs} ms (${report.bytes} bytes).`,
    ),
    details: { ...report, completedAt },
  };
};

const capacityCheck = async (options: DoctorOptions): Promise<DoctorCheck> => {
  if (options.maxBytes === undefined) {
    return ok("capacity", "No storage budget is set (--max-bytes), so capacity is not checked.");
  }
  const { totalBytes } = await listSnapshots({
    storage: options.storage,
    namespace: options.namespace,
    now: options.now,
  });
  const ratio = totalBytes / options.maxBytes;
  const message = `Using ${totalBytes} of ${options.maxBytes} bytes (${Math.round(ratio * 100)}%).`;
  const remediation =
    "Raise --max-bytes, or run `payload-backups prune --dry-run` and then `payload-backups prune`.";
  if (ratio > 1) return problem("capacity", "fail", message, remediation);
  if (ratio >= CAPACITY_WARN_RATIO) return problem("capacity", "warn", message, remediation);
  return ok("capacity", message);
};

const leaseCheck = async (options: DoctorOptions): Promise<DoctorCheck> => {
  const held = await namespaceLeaseHeld({
    storage: options.storage,
    namespace: options.namespace,
    now: options.now,
  });
  return held
    ? problem(
        "lease",
        "warn",
        "A backup holder currently owns the namespace lease.",
        "Wait for the running backup to finish. An abandoned lease expires on its own.",
      )
    : ok("lease", "No backup holds the namespace lease.");
};

/** Reconcile's read-only plan, counted per category. A fail means an operator must intervene. */
const reconcileCheck = async (options: DoctorOptions): Promise<DoctorCheck> => {
  const plan = await planReconcile(
    {
      storage: options.storage,
      namespace: options.namespace,
      now: options.now,
      maxBytes: options.maxBytes,
      manifestSigning: options.manifestSigning,
    },
    // Verification reads landed artifacts. It runs only for reservations that have landed, which are rare.
    { verify: true },
  );
  const counts = new Map<string, number>();
  for (const item of plan.items) {
    if (item.category === "committed" || item.category === "aborted") continue;
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  }
  if (plan.interruptedDeletes.length > 0) {
    counts.set("interruptedDeletes", plan.interruptedDeletes.length);
  }
  if (counts.size === 0) return ok("reconcile", "No unresolved storage obligations.");
  const summary = [...counts].map(([category, count]) => `${category} ${count}`).join(", ");
  return problem(
    "reconcile",
    counts.has("intervention") ? "fail" : "warn",
    `Unresolved storage obligations: ${summary}.`,
    "Run `payload-backups reconcile --dry-run` to see the plan, then `payload-backups reconcile` to apply it.",
  );
};

/** A check that throws (for example, an unreadable manifest) is reported as a failure, not a crash. */
const guarded = async (name: string, check: () => Promise<DoctorCheck>): Promise<DoctorCheck> => {
  try {
    return await check();
  } catch (error) {
    return problem(
      name,
      "fail",
      `Check could not complete: ${errorText(error)}`,
      "Fix the storage problem reported above, then run doctor again.",
    );
  }
};

/**
 * Read-only diagnostics: never writes storage, never connects to a database, never dumps. Checks
 * run in order. When the namespace is invalid, storage checks are skipped.
 */
export const runDoctor = async (options: DoctorOptions): Promise<DoctorCheck[]> => {
  const checks = await configurationChecks(options);
  if (checks.some((check) => check.status === "fail" && check.name === "config:namespace")) {
    return checks;
  }
  const reachable = await storageReachable(options);
  checks.push(reachable);
  if (reachable.status === "ok") {
    checks.push(
      await guarded("snapshot:latest", () => snapshotAge(options)),
      await guarded("restore:latest", () => latestRestore(options)),
      await guarded("capacity", () => capacityCheck(options)),
      await guarded("lease", () => leaseCheck(options)),
      await guarded("reconcile", () => reconcileCheck(options)),
    );
  }
  checks.push(
    await toolVersion("pg_dump"),
    await toolVersion("pg_restore"),
    await toolVersion("psql"),
    ok("schedule", "Schedules run in UTC. A cron of 0 2 * * * means 02:00 UTC."),
  );
  return checks;
};
