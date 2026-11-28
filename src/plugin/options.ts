import type { Config, PayloadRequest } from "payload";
import { libpqEnvironment } from "../adapters/database/postgres.js";
import { type BackupStorageAdapter, assertNamespace } from "../core/storage.js";

export const BACKUP_TASK_SLUG = "payload-backups-run";
export const BACKUP_QUEUE = "payload-backups";

/** Payload-style access function. Only a strict `true` grants access. */
export type BackupAccessFunction = (args: { req: PayloadRequest }) => boolean | Promise<boolean>;

export type BackupsPluginOptions = {
  /** `false` leaves the Payload config untouched. Defaults to `true`. */
  enabled?: boolean;
  /** Required when enabled. */
  storage?: BackupStorageAdapter;
  /** Required when enabled. Lowercase segments separated by "/", for example "acme/production". */
  namespace?: string;
  /**
   * Only needed when the Payload database adapter does not expose its connection string. When both
   * are available, this must name the same database as the adapter.
   */
  database?: { connectionString: string };
  /** Five-field cron in UTC. Requires `jobs.autoRun` in the Payload config. */
  schedule?: { cron: string };
  access?: {
    /** Required to queue a manual backup. Missing means denied. */
    manage?: BackupAccessFunction;
    /** Required to list snapshots. Missing means denied. */
    download?: BackupAccessFunction;
  };
};

export type ResolvedBackupsOptions = {
  storage: BackupStorageAdapter;
  namespace: string;
  database?: { connectionString: string };
  schedule?: { cron: string };
  access: { manage?: BackupAccessFunction; download?: BackupAccessFunction };
};

const CRON_FIELD = /^[0-9*/,-]+$/;

/** Validates a five-field cron. Payload's optional seconds field is rejected to keep one meaning. */
export const assertCron = (cron: string): void => {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5 || !fields.every((field) => CRON_FIELD.test(field))) {
    throw new Error(
      `payload-backups: schedule.cron "${cron}" must have five numeric or wildcard fields: minute hour day-of-month month day-of-week (UTC).`,
    );
  }
};

/** Validates plugin options against the host config. Fails before any job or database access. */
export const resolveBackupsOptions = (
  options: BackupsPluginOptions,
  config: Config,
): ResolvedBackupsOptions => {
  if (!options.storage) {
    throw new Error(
      "payload-backups: storage is required when the plugin is enabled. Pass a storage adapter, for example createFilesystemStorage(dir), or set enabled: false.",
    );
  }
  if (!options.namespace) {
    throw new Error(
      'payload-backups: namespace is required. Use a stable identifier such as "acme/production".',
    );
  }
  assertNamespace(options.namespace);
  if (options.database) {
    // Validates the URL shape without reading or logging the credentials.
    libpqEnvironment(options.database.connectionString);
  }
  if (options.schedule) {
    assertCron(options.schedule.cron);
    if (config.jobs?.autoRun === undefined) {
      throw new Error(
        "payload-backups: schedule needs a scheduler. Configure jobs.autoRun in the Payload config so the payload-backups queue is processed on the cron.",
      );
    }
  }
  return {
    storage: options.storage,
    namespace: options.namespace,
    database: options.database,
    schedule: options.schedule,
    access: options.access ?? {},
  };
};
