/**
 * Scheduler contract. A scheduler decides *when* to ask for a backup. It never runs a backup itself,
 * never decides retention, capacity, or consistency, and never reads the storage. The lifecycle
 * entry point is the only way a backup starts.
 *
 * Guarantees every scheduler must provide:
 * - `syncSchedule` is idempotent: calling it again with the same input changes nothing.
 * - Triggers are authenticated. A trigger without valid authentication never starts a backup.
 * - Duplicate triggers for the same occurrence are harmless: the lifecycle's lease serializes them,
 *   and the occurrence key makes the second request a no-op.
 * - Health reports the scheduler's own state (registered, last dispatch, last error). It never
 *   reports a next run time that the scheduler cannot actually determine.
 */

export type ScheduleSpec = {
  /** UTC five-field cron expression, validated by the plugin before reaching the scheduler. */
  cron: string;
  namespace: string;
};

export type SchedulerHealth = {
  status: "healthy" | "degraded" | "unavailable" | "unknown";
  lastDispatchAt?: string;
  lastError?: { category: string; at: string };
  /** Present only when the scheduler can actually determine it. */
  nextRunAt?: string;
};

export interface BackupSchedulerAdapter {
  readonly name: string;
  readonly kind: "payload-jobs" | "cloudflare" | "custom";
  syncSchedule(spec: ScheduleSpec): Promise<void>;
  health(): Promise<SchedulerHealth>;
}
