import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Dumps and restores can run long. Each native process has its own bounded timeout. */
const PROCESS_TIMEOUT_MS = 60 * 60 * 1000;

export type PostgresSource = {
  /** Connection string with credentials. Never persisted, logged, or passed as an argument. */
  connectionString: string;
};

export class PostgresBackupError extends Error {
  readonly code: "unsupported-url" | "tool-failed" | "target-not-empty" | "archive-invalid";

  constructor(code: PostgresBackupError["code"], message: string) {
    super(message);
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
  if (url.hostname) env.PGHOST = decodeURIComponent(url.hostname);
  if (url.port) env.PGPORT = url.port;
  if (url.username) env.PGUSER = decodeURIComponent(url.username);
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (database) env.PGDATABASE = database;
  for (const key of url.searchParams.keys()) {
    if (key !== "sslmode" && key !== "channel_binding") {
      // Query parameters such as host or port can redirect the connection away from the checked target.
      throw new PostgresBackupError(
        "unsupported-url",
        `Connection string parameter "${key}" is not supported by backups.`,
      );
    }
  }
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  const channelBinding = url.searchParams.get("channel_binding");
  if (channelBinding) env.PGCHANNELBINDING = channelBinding;
  return env;
};

/** Identifies the database without exposing credentials, for logs and manifests. */
export const redactedTarget = (connectionString: string): string => {
  const env = libpqEnvironment(connectionString);
  return `${env.PGHOST ?? "localhost"}:${env.PGPORT ?? "5432"}/${env.PGDATABASE ?? ""}`;
};

const exec = async (
  file: string,
  args: string[],
  connectionString: string,
): Promise<{ stdout: string; stderr: string }> => {
  try {
    const { stdout, stderr } = await run(file, args, {
      env: { ...process.env, ...libpqEnvironment(connectionString), PGCONNECT_TIMEOUT: "10" },
      timeout: PROCESS_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    const failure = error as { stderr?: unknown; message?: unknown };
    const stderr = typeof failure.stderr === "string" ? failure.stderr : "";
    const password = libpqEnvironment(connectionString).PGPASSWORD;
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
export const dumpPostgres = async (
  source: PostgresSource,
  outputFile: string,
  options: { schema?: string } = {},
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
  await exec("pg_dump", args, source.connectionString);
};

/**
 * Restores a custom-format archive into an explicitly selected database inside a single
 * transaction. Ownership and ACLs are not restored, so the target role owns every object.
 */
export const restorePostgres = async (
  target: PostgresSource,
  archiveFile: string,
): Promise<void> => {
  if (!(await isEmptyPostgresDatabase(target))) {
    throw new PostgresBackupError(
      "target-not-empty",
      `Target ${redactedTarget(target.connectionString)} already has user tables. Restore into an empty database.`,
    );
  }
  const database = libpqEnvironment(target.connectionString).PGDATABASE;
  if (!database) {
    throw new PostgresBackupError(
      "unsupported-url",
      "Restore target must name a database in its connection string.",
    );
  }
  await exec(
    "pg_restore",
    [
      "--dbname",
      database,
      "--no-owner",
      "--no-privileges",
      "--single-transaction",
      "--exit-on-error",
      "--no-password",
      archiveFile,
    ],
    target.connectionString,
  );
};

/** Lists archive entries. Succeeds only when pg_restore can read the archive's table of contents. */
export const listPostgresArchive = async (archiveFile: string): Promise<number> => {
  const { stdout } = await run("pg_restore", ["--list", archiveFile], {
    timeout: PROCESS_TIMEOUT_MS,
  }).catch((error: Error) => {
    throw new PostgresBackupError(
      "archive-invalid",
      `pg_restore cannot read the archive: ${error.message.split("\n")[0]}`,
    );
  });
  return stdout.split("\n").filter((line) => line.trim() !== "" && !line.startsWith(";")).length;
};

export const postgresServerVersion = async (source: PostgresSource): Promise<string> => {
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

export const postgresToolVersion = async (): Promise<string> => {
  const { stdout } = await run("pg_dump", ["--version"], { timeout: 10_000 });
  return stdout.trim();
};

/** True when no user table exists outside the system schemas. */
export const isEmptyPostgresDatabase = async (source: PostgresSource): Promise<boolean> => {
  const { stdout } = await exec(
    "psql",
    [
      "--no-password",
      "-tAX",
      "-c",
      "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace " +
        "where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema') " +
        "and n.nspname not like 'pg_toast%'",
    ],
    source.connectionString,
  );
  return stdout.trim() === "0";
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
