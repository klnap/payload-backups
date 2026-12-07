import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { BackupDatabaseAdapter, DatabaseSource } from "../../core/database.js";

const run = promisify(execFile);

/** Dumps and restores can run long. Each native process has its own bounded timeout. */
const PROCESS_TIMEOUT_MS = 60 * 60 * 1000;

const CONNECTION_PARAMETERS = new Map([
  ["channel_binding", "PGCHANNELBINDING"],
  ["passfile", "PGPASSFILE"],
  ["sslmode", "PGSSLMODE"],
  ["sslrootcert", "PGSSLROOTCERT"],
  ["sslcert", "PGSSLCERT"],
  ["sslkey", "PGSSLKEY"],
  ["sslcrl", "PGSSLCRL"],
  ["sslcrldir", "PGSSLCRLDIR"],
]);

/** Keep process startup settings separate from libpq connection parameters. */
const toolEnvironment = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  NODE_ENV: process.env.NODE_ENV,
});

export type PostgresSource = DatabaseSource;

class PostgresBackupError extends Error {
  readonly code:
    | "unsupported-url"
    | "tool-failed"
    | "target-not-empty"
    | "target-in-use"
    | "archive-invalid";

  constructor(code: PostgresBackupError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PostgresBackupError";
    this.code = code;
  }
}

/** Converts a URL into libpq environment variables so credentials stay out of process arguments. */
export const libpqEnvironment = (connectionString: string): Record<string, string> => {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new PostgresBackupError("unsupported-url", "Connection string is not a valid URL.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new PostgresBackupError(
      "unsupported-url",
      "Connection string must use postgres:// or postgresql://.",
    );
  }
  const env: Record<string, string> = {};
  // A URL keeps IPv6 hosts in brackets, but libpq resolves a bare address and fails on "[::1]".
  if (url.hostname) env.PGHOST = decodeURIComponent(url.hostname).replace(/^\[(.*)\]$/, "$1");
  if (url.port) env.PGPORT = url.port;
  if (url.username) env.PGUSER = decodeURIComponent(url.username);
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (database) env.PGDATABASE = database;
  for (const key of url.searchParams.keys()) {
    const variable = CONNECTION_PARAMETERS.get(key);
    if (!variable) {
      // Query parameters such as host or port can redirect the connection away from the checked target.
      throw new PostgresBackupError(
        "unsupported-url",
        `Connection string parameter "${key}" is not supported by backups.`,
      );
    }
    const value = url.searchParams.get(key);
    if (value) env[variable] = value;
  }
  return env;
};

/** Identifies the database without exposing credentials, for logs and manifests. */
export const redactedTarget = (connectionString: string): string => {
  const env = libpqEnvironment(connectionString);
  const host = env.PGHOST ?? "localhost";
  // Bracket IPv6 so the port colon stays unambiguous.
  return `${host.includes(":") ? `[${host}]` : host}:${env.PGPORT ?? "5432"}/${env.PGDATABASE ?? ""}`;
};

const exec = async (
  file: string,
  args: string[],
  connectionString: string,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> => {
  const connection = libpqEnvironment(connectionString);
  try {
    const { stdout, stderr } = await run(file, args, {
      env: { ...toolEnvironment(), ...connection, PGCONNECT_TIMEOUT: "10" },
      timeout: PROCESS_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      signal,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    const failure = error as { stderr?: unknown; message?: unknown };
    const stderr = typeof failure.stderr === "string" ? failure.stderr : "";
    const password = connection.PGPASSWORD;
    const detail = stderr
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(-5)
      .join("\n")
      .split(password ?? "\u0000")
      .join("***");
    const message =
      typeof failure.message === "string" ? failure.message.split("\n")[0] : "unknown error";
    throw new PostgresBackupError(
      "tool-failed",
      `${file} failed: ${message}${detail ? `\n${detail}` : ""}`,
    );
  }
};

/**
 * Creates a custom-format archive of the whole database. Use `schema` to narrow the scope when
 * several applications share one database. The dump is one repeatable-read transaction.
 */
const dumpPostgres = async (
  source: PostgresSource,
  outputFile: string,
  options: { schema?: string; signal?: AbortSignal } = {},
): Promise<void> => {
  const args = [
    "--format=custom",
    "--no-password",
    "--lock-wait-timeout=30s",
    "--file",
    outputFile,
  ];
  if (options.schema) {
    args.push("--schema", options.schema);
  }
  await exec("pg_dump", args, source.connectionString, options.signal);
};

/**
 * Restores a custom-format archive into an explicitly selected database inside a single
 * transaction. Ownership and ACLs are not restored, so the target role owns every object.
 */
export const restorePostgres = async (
  target: PostgresSource,
  archiveFile: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> => {
  options.signal?.throwIfAborted();
  const database = libpqEnvironment(target.connectionString).PGDATABASE;
  if (!database) {
    throw new PostgresBackupError(
      "unsupported-url",
      "Restore target must name a database in its connection string.",
    );
  }
  const { empty, idle } = await inspectPostgresRestoreTarget(target);
  if (!empty) {
    throw new PostgresBackupError(
      "target-not-empty",
      `Target ${redactedTarget(target.connectionString)} already contains user objects. Restore into a fresh database.`,
    );
  }
  if (!idle) {
    throw new PostgresBackupError(
      "target-in-use",
      `Target ${redactedTarget(target.connectionString)} has other database clients. Disconnect them before restoring.`,
    );
  }
  await exec(
    "pg_restore",
    [
      "--dbname",
      `postgresql:///${encodeURIComponent(database)}`,
      "--no-owner",
      "--no-privileges",
      "--single-transaction",
      "--exit-on-error",
      "--no-password",
      archiveFile,
    ],
    target.connectionString,
    options.signal,
  );
};

/** Lists archive entries. Succeeds only when pg_restore can read the archive's table of contents. */
export const listPostgresArchive = async (archiveFile: string): Promise<number> => {
  return new Promise<number>((resolve, reject) => {
    const child = spawn("pg_restore", ["--list", archiveFile], {
      env: toolEnvironment(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let entries = 0;
    let hasContent = false;
    let comment = false;
    let stderr = "";
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      killTimer.unref();
    }, PROCESS_TIMEOUT_MS);
    timeout.unref();

    const finishError = (message: string) => {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      reject(
        new PostgresBackupError(
          "archive-invalid",
          `pg_restore cannot read the archive: ${message}`,
        ),
      );
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      for (const character of chunk) {
        if (character === "\n") {
          if (hasContent && !comment) entries++;
          hasContent = false;
          comment = false;
        } else if (!hasContent && character !== " " && character !== "\t" && character !== "\r") {
          hasContent = true;
          comment = character === ";";
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length);
    });
    child.once("error", () => finishError("the pg_restore process could not be started."));
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      if (hasContent && !comment) entries++;
      if (timedOut) {
        finishError("timed out after one hour.");
      } else if (code === 0) {
        resolve(entries);
      } else {
        const detail = stderr
          .trim()
          .replace(/\p{Cc}/gu, " ")
          .slice(0, 500);
        finishError(
          signal
            ? `process was stopped by ${signal}.`
            : `process exited with code ${code}.${detail ? ` ${detail}` : ""}`,
        );
      }
    });
  });
};

const postgresServerVersion = async (source: PostgresSource): Promise<string> => {
  const { stdout } = await exec(
    "psql",
    ["--no-password", "-tAX", "-c", "show server_version"],
    source.connectionString,
  );
  const version = stdout.trim().split(/\s+/)[0];
  if (!version) {
    throw new PostgresBackupError("tool-failed", "Could not read the server version.");
  }
  return version;
};

const postgresToolVersion = async (): Promise<string> => {
  const { stdout } = await run("pg_dump", ["--version"], {
    env: toolEnvironment(),
    timeout: 10_000,
  });
  return stdout.trim();
};

/** Provision a new database for a drill. Only a database created by this call is dropped. */
export const withPostgresVerificationDatabase = async <T>(
  server: PostgresSource,
  verify: (target: PostgresSource) => Promise<T>,
): Promise<T> => {
  const { connectionString } = server;
  const connection = libpqEnvironment(connectionString);
  if (!connection.PGHOST || !connection.PGUSER || !connection.PGDATABASE) {
    throw new PostgresBackupError(
      "unsupported-url",
      "A verification server URL must name its host, user and maintenance database.",
    );
  }
  const name = `pb_verify_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(connectionString);
  url.pathname = `/${name}`;
  const sql = (statement: string) =>
    exec(
      "psql",
      ["--no-password", "-X", "-v", "ON_ERROR_STOP=1", "-c", statement],
      connectionString,
    );

  try {
    await sql(`CREATE DATABASE "${name}" TEMPLATE template0`);
  } catch (error) {
    throw new PostgresBackupError(
      "tool-failed",
      `Could not confirm creation of verification database "${name}". Inspect it on the verification server.`,
      { cause: error },
    );
  }
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await verify({ connectionString: url.href }) };
  } catch (error) {
    outcome = { error };
  }
  try {
    await sql(`DROP DATABASE "${name}" WITH (FORCE)`);
  } catch (error) {
    const cleanup = new PostgresBackupError(
      "tool-failed",
      `Could not drop verification database "${name}". Inspect it on the verification server.`,
      { cause: error },
    );
    if ("error" in outcome) {
      throw new AggregateError([outcome.error, cleanup], cleanup.message);
    }
    throw cleanup;
  }
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
};

const inspectPostgresRestoreTarget = async (source: PostgresSource) => {
  const { stdout } = await exec(
    "psql",
    [
      "--no-password",
      "-tAX",
      "-c",
      "SELECT NOT (" +
        "EXISTS (" +
        "SELECT 1 FROM pg_namespace n WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') " +
        "AND n.nspname NOT LIKE 'pg_toast%' AND (n.nspname <> 'public' " +
        "OR EXISTS (SELECT 1 FROM pg_class c WHERE c.relnamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_type t WHERE t.typnamespace = n.oid AND t.typtype <> 'p') " +
        "OR EXISTS (SELECT 1 FROM pg_operator o WHERE o.oprnamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_opclass o WHERE o.opcnamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_opfamily o WHERE o.opfnamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_collation c WHERE c.collnamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_conversion c WHERE c.connamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_statistic_ext s WHERE s.stxnamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_ts_config c WHERE c.cfgnamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_ts_dict d WHERE d.dictnamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_ts_parser p WHERE p.prsnamespace = n.oid) " +
        "OR EXISTS (SELECT 1 FROM pg_ts_template t WHERE t.tmplnamespace = n.oid))" +
        ") OR EXISTS (SELECT 1 FROM pg_largeobject_metadata) " +
        "OR EXISTS (SELECT 1 FROM pg_language WHERE oid >= 16384) " +
        "OR EXISTS (SELECT 1 FROM pg_cast WHERE oid >= 16384) " +
        "OR EXISTS (SELECT 1 FROM pg_transform WHERE oid >= 16384) " +
        "OR EXISTS (SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql') " +
        "OR EXISTS (SELECT 1 FROM pg_event_trigger) " +
        "OR EXISTS (SELECT 1 FROM pg_publication) " +
        "OR EXISTS (SELECT 1 FROM pg_foreign_server) " +
        "OR EXISTS (SELECT 1 FROM pg_foreign_data_wrapper) " +
        "OR EXISTS (SELECT 1 FROM pg_user_mapping) " +
        "OR EXISTS (SELECT 1 FROM pg_default_acl) " +
        "OR EXISTS (SELECT 1 FROM pg_db_role_setting WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()))), " +
        "NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() " +
        "AND pid <> pg_backend_pid() AND (backend_type = 'client backend' OR backend_type IS NULL))",
    ],
    source.connectionString,
  );
  const [empty, idle] = stdout.trim().split("|");
  return { empty: empty === "t", idle: idle === "t" };
};

/** True when no user-created database objects remain in the target database. */
export const isEmptyPostgresDatabase = async (source: PostgresSource): Promise<boolean> =>
  (await inspectPostgresRestoreTarget(source)).empty;

/** First-party PostgreSQL implementation of the database adapter contract. */
export const postgresBackupDatabase: BackupDatabaseAdapter = {
  engine: "postgres",
  consistency: "transaction-snapshot",
  async dump(source, outputFile, options) {
    await dumpPostgres(source, outputFile, { signal: options?.signal });
    const [serverVersion, toolVersion] = await Promise.all([
      postgresServerVersion(source),
      postgresToolVersion(),
    ]);
    return {
      engine: "postgres",
      format: "pg-custom",
      consistency: "transaction-snapshot",
      serverVersion,
      toolVersion,
    };
  },
  async verifyArchive(file) {
    await listPostgresArchive(file);
  },
  restore: (target, file, options) => restorePostgres(target, file, options),
  isEmpty: isEmptyPostgresDatabase,
};

/**
 * Reads the connection string Payload was initialized with. Returns `undefined` when the adapter
 * does not expose one, so the caller must configure an explicit database override.
 */
export const postgresSourceFromPayloadAdapter = (adapter: unknown): PostgresSource | undefined => {
  const options = (adapter as { poolOptions?: { connectionString?: unknown } } | undefined)
    ?.poolOptions;
  const connectionString = options?.connectionString;
  return typeof connectionString === "string" && connectionString.length > 0
    ? { connectionString }
    : undefined;
};
