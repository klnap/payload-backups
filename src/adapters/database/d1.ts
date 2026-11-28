import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { createClient } from "@libsql/client";
import type {
  BackupDatabaseAdapter,
  DatabaseDumpResult,
  DatabaseSource,
} from "../../core/database.js";
import { type SqliteBackupError, verifySqliteArchive } from "./sqlite.js";

const run = promisify(execFile);

/** D1 exports and imports can run long. Each wrangler process has its own bounded timeout. */
const PROCESS_TIMEOUT_MS = 60 * 60 * 1000;

/** The only value that acknowledges the export impact. Callers must pass it to `dump`. */
export const D1_EXPORT_IMPACT = "blocks-writes-during-export";

export class D1BackupError extends Error {
  readonly code:
    | "acknowledgement-required"
    | "unsupported-url"
    | "tool-failed"
    | "target-not-empty"
    | "archive-invalid";

  constructor(code: D1BackupError["code"], message: string) {
    super(message);
    this.name = "D1BackupError";
    this.code = code;
  }
}

export type D1AdapterOptions = {
  /** Directory that holds wrangler.toml. Local state persists under its .wrangler folder. */
  cwd: string;
  location: "local" | "remote";
  /** Wrangler executable. Defaults to `wrangler` on PATH. */
  wrangler?: string;
};

/**
 * Source is the D1 database name from wrangler.toml. Remote auth comes from the CLOUDFLARE_API_TOKEN
 * environment variable that wrangler reads; no credential is passed as an argument.
 */
const databaseName = (connectionString: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(connectionString)) {
    throw new D1BackupError("unsupported-url", "D1 source must be a database name or ID.");
  }
  return connectionString;
};

const wranglerRun = async (options: D1AdapterOptions, args: string[]): Promise<string> => {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  try {
    const { stdout } = await run(options.wrangler ?? "wrangler", args, {
      cwd: options.cwd,
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
      timeout: PROCESS_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
    return String(stdout);
  } catch (error) {
    const failure = error as { stderr?: unknown; message?: unknown };
    const stderr = typeof failure.stderr === "string" ? failure.stderr : "";
    const message =
      typeof failure.message === "string" ? failure.message.split("\n")[0] : "unknown error";
    const detail = stderr
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(-5)
      .join("\n")
      .split(token ?? "\u0000")
      .join("***");
    throw new D1BackupError(
      "tool-failed",
      `wrangler ${args.slice(0, 2).join(" ")} failed: ${message}${detail ? `\n${detail}` : ""}`,
    );
  }
};

/** Runs a read-only query through wrangler and returns the first row's value for `column`. */
const scalar = async (
  options: D1AdapterOptions,
  name: string,
  sql: string,
  column: string,
): Promise<string> => {
  const stdout = await wranglerRun(options, [
    "d1",
    "execute",
    name,
    `--${options.location}`,
    "--json",
    "--command",
    sql,
  ]);
  const parsed = JSON.parse(stdout) as { results?: Record<string, unknown>[] }[];
  const value = parsed[0]?.results?.[0]?.[column];
  if (value === undefined) {
    throw new D1BackupError("tool-failed", "wrangler returned no result for a D1 query.");
  }
  return String(value);
};

/**
 * Replays an export into a scratch SQLite file. D1 export is SQL text, so this is the only
 * offline check that the file really loads and passes integrity_check.
 */
export const verifyD1Archive = async (file: string): Promise<void> => {
  const replay = `${resolve(file)}.${randomUUID()}.replay`;
  try {
    const client = createClient({ url: `file:${replay}` });
    try {
      await client.executeMultiple(await readFile(file, "utf8"));
    } catch (error) {
      throw new D1BackupError(
        "archive-invalid",
        `D1 export does not replay: ${(error as Error).message}`,
      );
    } finally {
      client.close();
    }
    await verifySqliteArchive(replay).catch((error: SqliteBackupError) => {
      throw new D1BackupError("archive-invalid", error.message);
    });
  } finally {
    await rm(replay, { force: true });
  }
};

const wranglerVersion = async (options: D1AdapterOptions): Promise<string> =>
  (await wranglerRun(options, ["--version"])).trim();

/**
 * Exports with `wrangler d1 export`. Cloudflare documents that exports block other database
 * requests while they run, so the caller must acknowledge that impact. The artifact is provider
 * export SQL, published only after it replays and passes integrity_check.
 */
export const dumpD1 = async (
  options: D1AdapterOptions,
  source: DatabaseSource,
  outputFile: string,
  dumpOptions: D1DumpOptions,
): Promise<DatabaseDumpResult> => {
  // Runtime guard for JavaScript callers; the type already requires the acknowledgement.
  if (dumpOptions.acknowledgeImpact !== D1_EXPORT_IMPACT) {
    throw new D1BackupError(
      "acknowledgement-required",
      `D1 export blocks writes until it finishes. Pass acknowledgeImpact: "${D1_EXPORT_IMPACT}".`,
    );
  }
  const name = databaseName(source.connectionString);
  const temp = `${resolve(outputFile)}.${randomUUID()}.tmp`;
  try {
    dumpOptions.signal?.throwIfAborted();
    await wranglerRun(options, [
      "d1",
      "export",
      name,
      `--${options.location}`,
      "--output",
      temp,
      "--skip-confirmation",
    ]);
    dumpOptions.signal?.throwIfAborted();
    await verifyD1Archive(temp);
    await rename(temp, outputFile);
    return {
      engine: "d1",
      format: "sql-d1-export",
      consistency: "provider-export",
      toolVersion: `wrangler ${await wranglerVersion(options)}`,
      // D1 rejects sqlite_version() ("not authorized to use function"), so no engine version is read.
      serverVersion: "unreported",
    };
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
};

/** True when the database has no user tables. D1 keeps its own `_cf_` tables, which do not count. */
export const isEmptyD1 = async (
  options: D1AdapterOptions,
  target: DatabaseSource,
): Promise<boolean> => {
  const count = await scalar(
    options,
    databaseName(target.connectionString),
    "select count(*) as n from sqlite_schema where type = 'table' " +
      "and name not like 'sqlite_%' and name not like '_cf_%'",
    "n",
  );
  return count === "0";
};

export const restoreD1 = async (
  options: D1AdapterOptions,
  target: DatabaseSource,
  file: string,
  restoreOptions: { signal?: AbortSignal } = {},
): Promise<void> => {
  await verifyD1Archive(file);
  if (!(await isEmptyD1(options, target))) {
    throw new D1BackupError(
      "target-not-empty",
      "D1 target already has user tables. Restore into an empty database.",
    );
  }
  restoreOptions.signal?.throwIfAborted();
  await wranglerRun(options, [
    "d1",
    "execute",
    databaseName(target.connectionString),
    `--${options.location}`,
    "--file",
    resolve(file),
    "--yes",
  ]);
};

export type D1DumpOptions = { signal?: AbortSignal; acknowledgeImpact: typeof D1_EXPORT_IMPACT };

/** Same contract as BackupDatabaseAdapter, except `dump` requires the export-impact acknowledgement. */
export type D1DatabaseAdapter = Omit<BackupDatabaseAdapter, "dump"> & {
  dump(
    source: DatabaseSource,
    outputFile: string,
    options: D1DumpOptions,
  ): Promise<DatabaseDumpResult>;
};

export const d1Adapter = (options: D1AdapterOptions): D1DatabaseAdapter => ({
  engine: "d1",
  consistency: "provider-export",
  dump: (source, outputFile, dumpOptions) => dumpD1(options, source, outputFile, dumpOptions),
  verifyArchive: verifyD1Archive,
  restore: (target, file, restoreOptions) => restoreD1(options, target, file, restoreOptions),
  isEmpty: (target) => isEmptyD1(options, target),
});
