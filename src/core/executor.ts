import type { BackupOccurrenceResult } from "./occurrence.js";
import type { DatabaseEngine } from "./database.js";
import type { RetentionPolicy } from "./retention.js";

export type BackupExecutionRequest = {
  /** Stable identifier reused for retries of this logical request. */
  requestId: string;
  trigger: "manual" | "schedule";
  /** Optional normalized policy transported to a remote runner when explicitly configured. */
  retention?: RetentionPolicy;
};

export type BackupExecutionState = "accepted" | "running" | "completed" | "failed" | "unknown";

export type BackupExecutionResult = {
  requestId: string;
  state: BackupExecutionState;
  runId?: string;
  runUrl?: string;
  snapshotId?: string;
  message?: string;
};

export class BackupExecutorError extends Error {
  readonly category: string;
  readonly outcome: "rejected" | "unknown";
  constructor(category: string, message: string, outcome: "rejected" | "unknown") {
    super(message);
    this.name = "BackupExecutorError";
    this.category = category;
    this.outcome = outcome;
  }
}

export interface BackupExecutorAdapter {
  readonly name: string;
  /** Whether the adapter runs in this process or accepts an external asynchronous run. */
  readonly mode: "local" | "remote";
  /** Engines an asynchronous executor can actually run. Omitted means the adapter owns validation. */
  readonly databaseEngines?: readonly DatabaseEngine[];
  execute(
    request: BackupExecutionRequest,
    runLocally: () => Promise<BackupOccurrenceResult>,
  ): Promise<BackupExecutionResult>;
  status?(
    request: BackupExecutionRequest,
    previous?: BackupExecutionResult,
  ): Promise<BackupExecutionResult>;
}

/** Validates the stable executor adapter contract and returns the adapter unchanged. */
export const defineBackupExecutor = <T extends BackupExecutorAdapter>(adapter: T): T => {
  if (!adapter || typeof adapter.name !== "string" || adapter.name.length === 0) {
    throw new TypeError("Backup executor name must be a non-empty string.");
  }
  if (adapter.mode !== "local" && adapter.mode !== "remote") {
    throw new TypeError("Backup executor mode must be local or remote.");
  }
  if (typeof adapter.execute !== "function") {
    throw new TypeError("Backup executor execute must be a function.");
  }
  if (adapter.status !== undefined && typeof adapter.status !== "function") {
    throw new TypeError("Backup executor status must be a function when provided.");
  }
  if (
    adapter.databaseEngines !== undefined &&
    (!Array.isArray(adapter.databaseEngines) ||
      adapter.databaseEngines.length === 0 ||
      adapter.databaseEngines.some((engine) => typeof engine !== "string" || engine.length === 0))
  ) {
    throw new TypeError(
      "Backup executor databaseEngines must be a non-empty array of engine names.",
    );
  }
  return adapter;
};

/** Executes backups in the current process. This remains the plugin default. */
export const localBackupExecutor = (): BackupExecutorAdapter =>
  defineBackupExecutor({
    name: "local",
    mode: "local",
    async execute(request, runLocally) {
      const result = await runLocally();
      return result.status === "completed"
        ? { requestId: request.requestId, state: "completed", snapshotId: result.snapshotId }
        : result.reason === "occurrence-in-progress"
          ? {
              requestId: request.requestId,
              state: "running",
              message: "This occurrence is already running.",
            }
          : {
              requestId: request.requestId,
              state: "completed",
              message: "This occurrence already completed.",
            };
    },
  });
