/**
 * Database adapter contract. Each supported engine implements this once. The lifecycle in
 * `snapshots.ts` depends only on this shape, never on an engine's client library.
 *
 * Guarantees every adapter must document and test:
 * - `dump` produces one artifact that represents one consistent point, or declares otherwise via
 *   `consistency`. A weaker mode must never be reported as a point-in-time backup.
 * - `dump` and `restore` receive credentials only through the connection string or environment,
 *   never through process arguments that other users can read.
 * - `restore` refuses a non-empty target unless the adapter documents an isolated restore.
 * - Every error is thrown as an `Error` with a `code` string from the adapter's error union.
 */

export type DatabaseEngine = "postgres" | (string & {});

/**
 * How the artifact relates to database state at one instant.
 * - transaction-snapshot: one repeatable-read or equivalent snapshot (PostgreSQL pg_dump).
 * - engine-snapshot: a snapshot taken by an engine API that is atomic for the whole database.
 * - provider-export: a provider export whose consistency is documented by the provider.
 * - maintenance-window: consistent only when the operator quiesces writers, with explicit acknowledgement.
 */
export type DatabaseConsistency =
  | "transaction-snapshot"
  | "engine-snapshot"
  | "provider-export"
  | "maintenance-window";

const DATABASE_CONSISTENCIES: readonly DatabaseConsistency[] = [
  "transaction-snapshot",
  "engine-snapshot",
  "provider-export",
  "maintenance-window",
];

export const isDatabaseEngine = (value: unknown): value is DatabaseEngine =>
  typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(value);

export const isDatabaseConsistency = (value: unknown): value is DatabaseConsistency =>
  typeof value === "string" && DATABASE_CONSISTENCIES.includes(value as DatabaseConsistency);

export type DatabaseSource = {
  /** Connection string or local file path, depending on the engine. Never persisted or logged. */
  connectionString: string;
};

export type DatabaseDumpResult = {
  engine: DatabaseEngine;
  format: string;
  consistency: DatabaseConsistency;
  /** Native tool or API version that produced the artifact. */
  toolVersion: string;
  /** Server or engine version at dump time. */
  serverVersion: string;
};

export interface BackupDatabaseAdapter {
  readonly engine: DatabaseEngine;
  /** Expected/default consistency. Each dump reports the consistency of its specific artifact. */
  readonly consistency: DatabaseConsistency;
  dump(
    source: DatabaseSource,
    outputFile: string,
    options?: { signal?: AbortSignal },
  ): Promise<DatabaseDumpResult>;
  /** Throws if the artifact is not a readable archive of this engine and format. */
  verifyArchive(file: string): Promise<void>;
  /** Restores into an explicit target. Refuses non-empty targets. */
  restore(target: DatabaseSource, file: string, options?: { signal?: AbortSignal }): Promise<void>;
  /** True when the target has no user data. */
  isEmpty(target: DatabaseSource): Promise<boolean>;
}
