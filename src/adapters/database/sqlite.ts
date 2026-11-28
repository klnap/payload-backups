import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { type Client, createClient } from "@libsql/client";
import type {
  BackupDatabaseAdapter,
  DatabaseDumpResult,
  DatabaseSource,
} from "../../core/database.js";

export class SqliteBackupError extends Error {
  readonly code:
    | "unsupported-url"
    | "source-missing"
    | "target-not-empty"
    | "archive-invalid"
    | "integrity-failed"
    | "engine-failed";

  constructor(code: SqliteBackupError["code"], message: string) {
    super(message);
    this.name = "SqliteBackupError";
    this.code = code;
  }
}

/**
 * Accepts only a local file path. Remote libSQL (libsql://, https://, wss://) has no verified
 * export API in this package, so it is refused instead of being dumped as a local file.
 */
const localPath = (connectionString: string): string => {
  if (/^(libsql|https?|wss?|file):/i.test(connectionString) || /[?#]/.test(connectionString)) {
    throw new SqliteBackupError(
      "unsupported-url",
      "Only a local database file path is supported. Remote libSQL is not.",
    );
  }
  return resolve(connectionString);
};

const open = (path: string): Client => createClient({ url: `file:${path}` });

const withClient = async <T>(path: string, use: (client: Client) => Promise<T>): Promise<T> => {
  const client = open(path);
  try {
    return await use(client);
  } catch (error) {
    if (error instanceof SqliteBackupError) throw error;
    throw new SqliteBackupError("engine-failed", (error as Error).message);
  } finally {
    client.close();
  }
};

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

const sqliteVersion = async (client: Client): Promise<string> => {
  const result = await client.execute("select sqlite_version() as version");
  return String(result.rows[0]?.version);
};

/** Reads the whole file, so a corrupt or truncated artifact fails before it is published. */
const checkIntegrity = async (path: string, code: "integrity-failed" | "archive-invalid") => {
  let values: string[];
  try {
    values = await withClient(path, async (client) =>
      (await client.execute("pragma integrity_check")).rows.map((row) =>
        String(row.integrity_check),
      ),
    );
  } catch (error) {
    throw new SqliteBackupError(code, `SQLite cannot read the file: ${(error as Error).message}`);
  }
  if (values.length !== 1 || values[0] !== "ok") {
    throw new SqliteBackupError(
      code,
      `SQLite integrity_check failed: ${values.slice(0, 3).join("; ")}`,
    );
  }
};

/**
 * Writes one consistent copy with `VACUUM INTO`. The statement reads one snapshot, including WAL
 * content, so concurrent writers do not leak partial transactions into the artifact. It cannot run
 * inside an explicit transaction, so the statement itself is the read boundary.
 */
export const dumpSqlite = async (
  source: DatabaseSource,
  outputFile: string,
  options: { signal?: AbortSignal } = {},
): Promise<DatabaseDumpResult> => {
  const path = localPath(source.connectionString);
  if (!(await exists(path))) {
    throw new SqliteBackupError("source-missing", "Database file does not exist.");
  }
  // Same directory as the output keeps the final rename atomic.
  const temp = `${resolve(outputFile)}.${randomUUID()}.tmp`;
  try {
    options.signal?.throwIfAborted();
    const version = await withClient(path, async (client) => {
      await client.execute({ sql: "vacuum into ?", args: [temp] });
      return sqliteVersion(client);
    });
    options.signal?.throwIfAborted();
    await checkIntegrity(temp, "integrity-failed");
    await rename(temp, outputFile);
    return {
      engine: "sqlite",
      format: "sqlite-file",
      consistency: "engine-snapshot",
      toolVersion: `VACUUM INTO, SQLite ${version}`,
      serverVersion: version,
    };
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
};

export const verifySqliteArchive = async (file: string): Promise<void> => {
  if (!(await exists(file))) {
    throw new SqliteBackupError("archive-invalid", "Archive file does not exist.");
  }
  await checkIntegrity(resolve(file), "archive-invalid");
};

/** True when the file is absent or holds no user tables. */
export const isEmptySqlite = async (target: DatabaseSource): Promise<boolean> => {
  const path = localPath(target.connectionString);
  if (!(await exists(path))) return true;
  return withClient(path, async (client) => {
    const result = await client.execute(
      "select count(*) as n from sqlite_schema where type = 'table' and name not like 'sqlite_%'",
    );
    return Number(result.rows[0]?.n) === 0;
  });
};

/**
 * Copies a verified artifact to a new file. The copy is renamed into place only after integrity
 * passes, so a failed restore never leaves a half-written target.
 */
export const restoreSqlite = async (
  target: DatabaseSource,
  file: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> => {
  await verifySqliteArchive(file);
  if (!(await isEmptySqlite(target))) {
    throw new SqliteBackupError(
      "target-not-empty",
      "Target database already has user tables. Restore into an empty or new file.",
    );
  }
  const path = localPath(target.connectionString);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    options.signal?.throwIfAborted();
    await copyFile(resolve(file), temp, constants.COPYFILE_EXCL);
    await checkIntegrity(temp, "integrity-failed");
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
};

/** Local-file adapter. `libsql` covers only local files; remote URLs are refused. */
export const sqliteAdapter = (engine: "sqlite" | "libsql"): BackupDatabaseAdapter => ({
  engine,
  consistency: "engine-snapshot",
  dump: async (source, outputFile, options) => ({
    ...(await dumpSqlite(source, outputFile, options)),
    engine,
  }),
  verifyArchive: verifySqliteArchive,
  restore: restoreSqlite,
  isEmpty: isEmptySqlite,
});
