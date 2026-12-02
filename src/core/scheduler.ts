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
  /** @deprecated Describes legacy built-in implementations only. New providers use open contracts. */
  readonly kind: "payload-jobs" | "cloudflare" | "custom";
  syncSchedule(spec: ScheduleSpec): Promise<void>;
  health(): Promise<SchedulerHealth>;
}

/** Public contract for native scheduler configuration providers. */
export interface BackupTriggerProvider {
  readonly name: string;
  readonly capabilities: readonly string[];
  generate(spec: ScheduleSpec & { command: readonly string[] }): {
    readonly configuration: string;
    readonly instructions: readonly string[];
  };
  /** Optional runtime dispatch used by event driven third-party triggers. Native schedulers generate configuration instead. */
  invoke?(
    request: import("./executor.js").BackupExecutionRequest,
    execute: () => Promise<import("./executor.js").BackupExecutionResult>,
  ): Promise<import("./executor.js").BackupExecutionResult>;
}

/** Validates the minimum open trigger contract without restricting provider names. */
export const defineBackupTriggerProvider = <T extends BackupTriggerProvider>(provider: T): T => {
  if (!provider || typeof provider.name !== "string" || provider.name.trim().length === 0) {
    throw new TypeError("Backup trigger name must be a non-empty string.");
  }
  if (
    !Array.isArray(provider.capabilities) ||
    provider.capabilities.some((capability) => typeof capability !== "string" || !capability)
  ) {
    throw new TypeError("Backup trigger capabilities must be an array of non-empty strings.");
  }
  if (typeof provider.generate !== "function") {
    throw new TypeError("Backup trigger generate must be a function.");
  }
  if (provider.invoke !== undefined && typeof provider.invoke !== "function") {
    throw new TypeError("Backup trigger invoke must be a function when provided.");
  }
  return provider;
};
