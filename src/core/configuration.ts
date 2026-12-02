import {
  defineBackupExecutor,
  type BackupExecutionRequest,
  type BackupExecutionResult,
  type BackupExecutorAdapter,
} from "./executor.js";
import { defineBackupTriggerProvider, type BackupTriggerProvider } from "./scheduler.js";
import type { BackupStorageAdapter } from "./storage.js";
import type { BackupDatabaseAdapter, DatabaseSource } from "./database.js";
import type { ManifestSigningOptions } from "./manifest.js";
import { normalizeRetentionPolicy, type RetentionPolicy } from "./retention.js";
import { createSnapshot, type SnapshotContext } from "./snapshots.js";
import { runBackupOccurrence } from "./occurrence.js";
import { assertNamespace } from "./storage.js";

/** Provider composition used by headless runners and the Payload plugin. */
export type BackupConfiguration = {
  trigger: BackupTriggerProvider;
  /** Existing public plugin option name is retained for compatibility. */
  executor: BackupExecutorAdapter;
  storage: BackupStorageAdapter;
  databaseAdapter?: BackupDatabaseAdapter;
  retention?: RetentionPolicy;
  encryption?: { recipients: readonly string[] };
  manifestSigning?: ManifestSigningOptions;
};

export const defineBackupConfiguration = <T extends BackupConfiguration>(configuration: T): T => {
  if (!configuration?.trigger || !configuration.executor || !configuration.storage) {
    throw new TypeError("payload-backups: trigger, executor and storage providers are required.");
  }
  defineBackupTriggerProvider(configuration.trigger);
  defineBackupExecutor(configuration.executor);
  normalizeRetentionPolicy(configuration.retention);
  assertNamespace(configuration.storage.namespace);
  if (
    typeof configuration.storage.name !== "string" ||
    typeof configuration.storage.put !== "function" ||
    typeof configuration.storage.get !== "function" ||
    typeof configuration.storage.stat !== "function" ||
    typeof configuration.storage.list !== "function" ||
    typeof configuration.storage.delete !== "function"
  ) {
    throw new TypeError("payload-backups: storage does not satisfy BackupStorageAdapter.");
  }
  if (configuration.storage.coordinationSafe !== true) {
    throw new TypeError(
      `payload-backups: storage provider "${configuration.storage.name}" must provide safe conditional coordination.`,
    );
  }
  if (
    configuration.executor.databaseEngines &&
    configuration.databaseAdapter &&
    !configuration.executor.databaseEngines.includes(configuration.databaseAdapter.engine)
  ) {
    throw new TypeError(
      `payload-backups: executor "${configuration.executor.name}" does not support database engine "${configuration.databaseAdapter.engine}".`,
    );
  }
  if (
    !configuration.databaseAdapter &&
    configuration.executor.databaseEngines &&
    !configuration.executor.databaseEngines.includes("postgres")
  ) {
    throw new TypeError(
      `payload-backups: executor "${configuration.executor.name}" does not support database engine "postgres".`,
    );
  }
  return configuration;
};

/** Runs the shared backup engine with explicitly composed providers; it does not initialize Payload. */
export const runBackupWithProviders = async (
  raw: BackupConfiguration,
  source: DatabaseSource,
  request: BackupExecutionRequest,
): Promise<BackupExecutionResult> => {
  const configuration = defineBackupConfiguration(raw);
  const retention = normalizeRetentionPolicy(configuration.retention);
  const executionRequest: BackupExecutionRequest = {
    requestId: request.requestId,
    trigger: request.trigger,
    retention,
  };
  const context: SnapshotContext = {
    storage: configuration.storage,
    databaseAdapter: configuration.databaseAdapter,
    retention,
    encryption: configuration.encryption,
    manifestSigning: configuration.manifestSigning,
  };
  const execute = () =>
    configuration.executor.execute(executionRequest, async () => {
      const occurrence = await runBackupOccurrence({
        storage: configuration.storage,
        occurrenceKey: request.requestId,
        run: (onWarning) => createSnapshot({ ...context, onWarning }, source),
      });
      return occurrence;
    });
  return configuration.trigger.invoke
    ? configuration.trigger.invoke(executionRequest, execute)
    : execute();
};
