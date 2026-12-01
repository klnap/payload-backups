import type { Config, PayloadRequest } from "payload";
import { libpqEnvironment, postgresBackupDatabase } from "../adapters/database/postgres.js";
import {
  isDatabaseConsistency,
  isDatabaseEngine,
  type BackupDatabaseAdapter,
} from "../core/database.js";
import {
  type BackupExecutorAdapter,
  defineBackupExecutor,
  localBackupExecutor,
} from "../core/executor.js";
import type { ManifestSigningOptions } from "../core/manifest.js";
import { assertNamespace, type BackupStorageAdapter } from "../core/storage.js";
import { parseRecipients } from "../encryption/age.js";
import { BACKUP_JOB_QUEUE } from "../scheduler/payload.js";

export const BACKUP_TASK_SLUG = "payload-backups-run";
export const BACKUP_QUEUE = BACKUP_JOB_QUEUE;

/** Payload-style access function. Only a strict `true` grants access. */
export type BackupAccessFunction = (args: { req: PayloadRequest }) => boolean | Promise<boolean>;

export type BackupsPluginOptions = {
  /** `false` leaves the Payload config untouched. Defaults to `true`. */
  enabled?: boolean;
  /** Required when enabled. */
  storage?: BackupStorageAdapter;
  /** Required when enabled. Lowercase segments separated by "/", for example "acme/production". */
  namespace?: string;
  /** Explicit database source. PostgreSQL overrides must match Payload's configured database. */
  database?: { connectionString: string };
  /** Defaults to the first-party PostgreSQL adapter. Custom adapters require an explicit database source. */
  databaseAdapter?: BackupDatabaseAdapter;
  /** Five-field cron in UTC. Requires `jobs.autoRun` in the Payload config. */
  schedule?: { cron: string };
  /**
   * Encrypts each artifact with age before upload. Public keys only: the backup runner never needs a
   * private key. Include a recovery recipient whose identity is kept outside the application.
   * Omitted means unencrypted artifacts, as before. See docs/encryption.md.
   */
  encryption?: { recipients: string[] };
  /** Authenticate manifests independently of the storage account. */
  manifestSigning?: ManifestSigningOptions;
  /**
   * Shared secret with the Cloudflare scheduler Worker, at least 32 bytes. Pass the same value to
   * `cloudflareBackupScheduler`. Enables the signed dispatch route at `/api/payload-backups/dispatch`.
   */
  scheduler?: { secret: string };
  /** Runs backup requests locally by default, or dispatches them through a remote executor. */
  executor?: BackupExecutorAdapter;
  /**
   * Declares the one owner of recurring executions. Use github-actions when the generated workflow
   * contains a schedule; it cannot be combined with Payload or Cloudflare scheduling.
   */
  scheduleSource?: "payload" | "cloudflare-worker" | "github-actions";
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
  databaseAdapter: BackupDatabaseAdapter;
  schedule?: { cron: string };
  encryption?: { recipients: string[] };
  manifestSigning?: ManifestSigningOptions;
  access: { manage?: BackupAccessFunction; download?: BackupAccessFunction };
  executor: BackupExecutorAdapter;
  scheduleSource?: "payload" | "cloudflare-worker" | "github-actions";
};

const CRON_FIELDS: ReadonlyArray<readonly [name: string, min: number, max: number]> = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day-of-month", 1, 31],
  ["month", 1, 12],
  ["day-of-week", 0, 7],
];
const CRON_PART = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/;

/**
 * Validates a five-field UTC cron the way the scheduler will read it: each field's values must lie in
 * range, ranges must not be reversed, and steps must be positive. Letters (month or weekday names)
 * and seconds fields are rejected to keep one meaning.
 */
export const assertCron = (cron: string): void => {
  const fields = cron.trim().split(/\s+/);
  const shape = `payload-backups: schedule.cron "${cron}" must have five fields: minute hour day-of-month month day-of-week (UTC).`;
  if (fields.length !== 5) throw new Error(shape);
  fields.forEach((field, index) => {
    const [name, min, max] = CRON_FIELDS[index]!;
    if (field === "*") return;
    for (const part of field.split(",")) {
      const match = CRON_PART.exec(part);
      if (!match) {
        throw new Error(
          `payload-backups: schedule.cron ${name} "${part}" is not supported. Use numbers, ranges a-b, lists, steps */n, or *.`,
        );
      }
      const [start, end] =
        match[1] === "*"
          ? [min, max]
          : match[1]!.includes("-")
            ? (match[1]!.split("-").map(Number) as [number, number])
            : [Number(match[1]), Number(match[1])];
      if (start < min || end > max || start > end) {
        throw new Error(
          `payload-backups: schedule.cron ${name} "${part}" is out of range ${min}-${max} or reversed.`,
        );
      }
      if (match[2] !== undefined && Number(match[2]) < 1) {
        throw new Error(
          `payload-backups: schedule.cron ${name} step "${part}" must be at least 1.`,
        );
      }
    }
  });
};

const UTC_ZONES = new Set(["UTC", "Etc/UTC", "GMT", "Etc/GMT", "Etc/Universal", "Universal"]);

const assertDatabaseAdapter = (adapter: BackupDatabaseAdapter): void => {
  if (
    !adapter ||
    !isDatabaseEngine(adapter.engine) ||
    !isDatabaseConsistency(adapter.consistency) ||
    typeof adapter.dump !== "function" ||
    typeof adapter.verifyArchive !== "function" ||
    typeof adapter.restore !== "function" ||
    typeof adapter.isEmpty !== "function"
  ) {
    throw new TypeError("payload-backups: databaseAdapter does not satisfy BackupDatabaseAdapter.");
  }
};

/**
 * Payload 3.94.2 evaluates schedules in the process timezone (queues/operations/handleSchedules),
 * not in UTC. Scheduling is therefore allowed only when the process itself runs in UTC.
 */
export const assertUtcProcess = (
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
): void => {
  if (!UTC_ZONES.has(timeZone)) {
    throw new Error(
      `payload-backups: scheduled backups require the process timezone to be UTC, but it is "${timeZone}". Payload evaluates schedules in the process timezone. Start the process with TZ=UTC.`,
    );
  }
};

export const resolveBackupsOptions = (
  options: BackupsPluginOptions,
  config: Config,
): ResolvedBackupsOptions => {
  if (!options.storage) {
    throw new Error(
      "payload-backups: storage is required when the plugin is enabled. Pass a storage adapter, for example cloudflareR2BackupStorage(...), or set enabled: false.",
    );
  }
  if (!options.namespace) {
    throw new Error(
      'payload-backups: namespace is required. Use a stable identifier such as "acme/production".',
    );
  }
  assertNamespace(options.namespace);
  const databaseAdapter = options.databaseAdapter ?? postgresBackupDatabase;
  assertDatabaseAdapter(databaseAdapter);
  if (databaseAdapter.engine !== "postgres" && !options.database) {
    throw new Error(
      `payload-backups: database.connectionString is required for the custom ${databaseAdapter.engine} database adapter.`,
    );
  }
  if (
    options.database !== undefined &&
    (typeof options.database.connectionString !== "string" ||
      options.database.connectionString.length === 0)
  ) {
    throw new Error("payload-backups: database.connectionString must be a non-empty string.");
  }
  if (options.database && databaseAdapter.engine === "postgres") {
    // Validates the URL shape without reading or logging the credentials.
    libpqEnvironment(options.database.connectionString);
  }
  if (options.schedule) {
    assertCron(options.schedule.cron);
    assertUtcProcess();
    if (config.jobs?.autoRun === undefined) {
      throw new Error(
        "payload-backups: schedule needs a scheduler. Configure jobs.autoRun in the Payload config so the payload-backups queue is processed on the cron.",
      );
    }
  }
  const executor = defineBackupExecutor(options.executor ?? localBackupExecutor());
  if (executor.databaseEngines && !executor.databaseEngines.includes(databaseAdapter.engine)) {
    throw new Error(
      `payload-backups: executor "${executor.name}" does not support the ${databaseAdapter.engine} database adapter.`,
    );
  }
  const scheduleSource =
    options.scheduleSource ??
    (options.schedule ? "payload" : options.scheduler ? "cloudflare-worker" : undefined);
  if (options.schedule && options.scheduler && options.scheduleSource === undefined) {
    throw new Error(
      "payload-backups: choose one scheduleSource and configure only its scheduler to prevent duplicate schedules.",
    );
  }
  if (scheduleSource === "payload" && (!options.schedule || options.scheduler)) {
    throw new Error(
      "payload-backups: scheduleSource payload requires schedule and cannot include the Cloudflare dispatch scheduler.",
    );
  }
  if (scheduleSource === "cloudflare-worker" && (!options.scheduler || options.schedule)) {
    throw new Error(
      "payload-backups: scheduleSource cloudflare-worker requires scheduler and cannot include Payload schedule.",
    );
  }
  if (scheduleSource === "github-actions") {
    if (executor.mode !== "remote") {
      throw new Error("payload-backups: scheduleSource github-actions requires a remote executor.");
    }
    if (options.schedule || options.scheduler) {
      throw new Error(
        "payload-backups: GitHub Actions owns this schedule. Remove schedule and scheduler configuration to prevent duplicate scheduled backups.",
      );
    }
  }
  return {
    storage: options.storage,
    namespace: options.namespace,
    database: options.database,
    databaseAdapter,
    schedule: options.schedule,
    executor,
    scheduleSource,
    encryption: options.encryption && {
      recipients: parseRecipients(options.encryption.recipients),
    },
    manifestSigning: options.manifestSigning,
    access: options.access ?? {},
  };
};
