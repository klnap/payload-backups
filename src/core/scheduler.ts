/**
 * Trigger configuration decides when execution starts. It does not own execution, retention,
 * capacity, consistency or storage.
 */

export type ScheduleSpec = {
  /** UTC five-field cron expression, validated by the plugin before reaching the scheduler. */
  cron: string;
  namespace: string;
};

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
