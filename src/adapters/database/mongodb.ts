import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";
import { MongoClient } from "mongodb";
import type {
  BackupDatabaseAdapter,
  DatabaseDumpResult,
  DatabaseSource,
} from "../../core/database.js";

const run = promisify(execFile);

/** Dumps and restores can run long. Each native tool process has its own bounded timeout. */
const PROCESS_TIMEOUT_MS = 60 * 60 * 1000;

/** First four bytes of the decompressed mongodump archive (little-endian 0x8199e26d). */
const ARCHIVE_MAGIC = Buffer.from([0x6d, 0xe2, 0x99, 0x81]);

/** The only value that acknowledges the quiescing requirement. Callers must pass it to `dump`. */
export const MONGO_QUIESCE_IMPACT = "requires-quiesced-writes";

export class MongoBackupError extends Error {
  readonly code:
    | "acknowledgement-required"
    | "unsupported-url"
    | "tool-failed"
    | "target-not-empty"
    | "archive-invalid";

  constructor(code: MongoBackupError["code"], message: string) {
    super(message);
    this.name = "MongoBackupError";
    this.code = code;
  }
}

/** Source database name: the path segment of the URI. A URI without one is refused. */
const parseUri = (connectionString: string): { database: string } => {
  const match = /^mongodb(\+srv)?:\/\/[^/]*\/([^?]+)/.exec(connectionString);
  if (!match?.[2]) {
    throw new MongoBackupError(
      "unsupported-url",
      "MongoDB source must be a mongodb:// or mongodb+srv:// URI that names one database.",
    );
  }
  return { database: decodeURIComponent(match[2]) };
};

const CONFIG_DIR_PREFIX = "payload-backups-mongo-";

/** A tool run lasts at most PROCESS_TIMEOUT_MS, so older config directories were orphaned by a kill. */
const STALE_CONFIG_MS = 2 * PROCESS_TIMEOUT_MS;

/**
 * Removes config directories left by a killed process (SIGKILL skips `finally`). Only directories
 * with this package's prefix, owned by the current uid, and older than STALE_CONFIG_MS are removed.
 */
const sweepStaleConfigDirs = async (): Promise<void> => {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const root = tmpdir();
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    if (!entry.startsWith(CONFIG_DIR_PREFIX)) continue;
    const path = join(root, entry);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory() || info.uid !== uid || Date.now() - info.mtimeMs < STALE_CONFIG_MS) {
      continue;
    }
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
};

/**
 * The URI without its database path. A path would make the tools treat that database as a default
 * and silently restore nothing, so the database is always passed as an explicit flag instead.
 */
const serverUri = (connectionString: string): string =>
  connectionString.replace(/^(mongodb(?:\+srv)?:\/\/[^/]*)\/[^?]*/, "$1/");

/**
 * Runs mongodump or mongorestore. The connection string never appears in argv: it is written to a
 * YAML file that the tool reads with --config (documented for MongoDB Database Tools, which lists uri
 * and password among the sensitive values it accepts there). The file lives in a directory created
 * with mode 0700, the file itself is created with mode 0600, and both are removed in every outcome.
 */
const tool = async (
  file: "mongodump" | "mongorestore",
  args: string[],
  connectionString: string,
): Promise<{ stdout: string; stderr: string }> => {
  await sweepStaleConfigDirs();
  const dir = await mkdtemp(join(tmpdir(), CONFIG_DIR_PREFIX));
  try {
    const configFile = join(dir, "connection.yaml");
    // JSON string literals are valid YAML double-quoted scalars, so the value is escaped safely.
    await writeFile(configFile, `uri: ${JSON.stringify(serverUri(connectionString))}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    const { stdout, stderr } = await run(file, ["--config", configFile, ...args], {
      timeout: PROCESS_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout: String(stdout), stderr: String(stderr) };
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
      .split(connectionString)
      .join("***");
    throw new MongoBackupError(
      "tool-failed",
      `${file} failed: ${message.split(connectionString).join("***")}${detail ? `\n${detail}` : ""}`,
    );
  } finally {
    // Removal must not replace the tool error. If it fails, the config still holds the URI, so retry once.
    await rm(dir, { recursive: true, force: true }).catch(() =>
      rm(dir, { recursive: true, force: true }).catch(() => undefined),
    );
  }
};

const withClient = async <T>(
  connectionString: string,
  use: (client: MongoClient) => Promise<T>,
): Promise<T> => {
  const client = new MongoClient(connectionString, { serverSelectionTimeoutMS: 10_000 });
  try {
    await client.connect();
    return await use(client);
  } catch (error) {
    if (error instanceof MongoBackupError) throw error;
    throw new MongoBackupError("tool-failed", "MongoDB connection or query failed.");
  } finally {
    await client.close();
  }
};

/**
 * Dumps one database with `mongodump --archive --gzip`. Topology limits, stated for operators:
 * - standalone, replica set, sharded: a single-database dump reads collections one after another,
 *   so writes during the dump can split related documents. It is not point-in-time on any topology.
 * - `mongodump --oplog` would give a replica-set point-in-time view, but it dumps the whole
 *   deployment and cannot be combined with one database. This adapter never widens the scope.
 * So the artifact is `maintenance-window` and requires the caller to quiesce writers.
 */
export const dumpMongo = async (
  source: DatabaseSource,
  outputFile: string,
  options: { signal?: AbortSignal; acknowledgeImpact: typeof MONGO_QUIESCE_IMPACT },
): Promise<DatabaseDumpResult> => {
  if (options.acknowledgeImpact !== MONGO_QUIESCE_IMPACT) {
    throw new MongoBackupError(
      "acknowledgement-required",
      `A single-database MongoDB dump is not point-in-time. Pass acknowledgeImpact: "${MONGO_QUIESCE_IMPACT}" after writers are quiesced.`,
    );
  }
  const { database } = parseUri(source.connectionString);
  const temp = `${resolve(outputFile)}.${randomUUID()}.tmp`;
  try {
    options.signal?.throwIfAborted();
    await tool(
      "mongodump",
      ["--db", database, `--archive=${temp}`, "--gzip"],
      source.connectionString,
    );
    options.signal?.throwIfAborted();
    await verifyMongoArchive(temp);
    await assertOnlySourceDatabase(temp, source.connectionString, database);
    const toolVersion = (await run("mongodump", ["--version"], { timeout: 10_000 })).stdout;
    const serverVersion = await withClient(source.connectionString, async (client) =>
      String((await client.db("admin").command({ buildInfo: 1 })).version),
    );
    await rename(temp, outputFile);
    return {
      engine: "mongodb",
      format: "mongodump-archive-gzip",
      consistency: "maintenance-window",
      toolVersion: String(toolVersion).trim().split("\n")[0] ?? "unknown",
      serverVersion,
    };
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
};

/**
 * Offline check: the whole file must gunzip without error and start with the archive magic. A
 * truncated or foreign file fails here. `mongorestore --dryRun` needs a server, so the namespace
 * checks below run separately, with the connection string.
 */
export const verifyMongoArchive = async (file: string): Promise<void> => {
  let magic: Buffer | undefined;
  try {
    await pipeline(createReadStream(resolve(file)), createGunzip(), async (source) => {
      for await (const chunk of source) {
        magic ??= Buffer.from(chunk as Buffer).subarray(0, 4);
      }
    });
  } catch {
    throw new MongoBackupError("archive-invalid", "MongoDB archive is not a readable gzip stream.");
  }
  if (!magic?.equals(ARCHIVE_MAGIC)) {
    throw new MongoBackupError("archive-invalid", "File is not a mongodump archive.");
  }
};

/**
 * Lists the source databases named by the archive. `mongorestore --dryRun --verbose` prints one
 * `archive prelude <db>.<collection>` line per namespace and writes nothing.
 */
const archiveDatabases = async (file: string, connectionString: string): Promise<Set<string>> => {
  const { stderr } = await tool(
    "mongorestore",
    ["--dryRun", "--verbose", `--archive=${resolve(file)}`, "--gzip"],
    connectionString,
  );
  const databases = new Set<string>();
  for (const match of stderr.matchAll(/archive prelude ([^\s.]+)\./g)) {
    databases.add(match[1] ?? "");
  }
  return databases;
};

/** The dump must contain only the database named in the URI, never another one on the server. */
const assertOnlySourceDatabase = async (
  file: string,
  connectionString: string,
  database: string,
): Promise<void> => {
  const databases = await archiveDatabases(file, connectionString);
  if ([...databases].some((name) => name !== database)) {
    throw new MongoBackupError(
      "archive-invalid",
      "mongodump archive contains a database other than the source database.",
    );
  }
};

/** True when the database has no collections other than `system.*`. */
export const isEmptyMongo = async (target: DatabaseSource): Promise<boolean> => {
  const { database } = parseUri(target.connectionString);
  return withClient(target.connectionString, async (client) => {
    const collections = await client.db(database).listCollections({}, { nameOnly: true }).toArray();
    return collections.every((collection) => collection.name.startsWith("system."));
  });
};

/**
 * Restores the archive's single source database into the target database named by the target URI.
 * Restoring into a non-empty target is refused, which also refuses the source database itself while
 * it still holds data. `--db` alone does not remap namespaces, so `--nsFrom`/`--nsTo` rename them.
 */
export const restoreMongo = async (
  target: DatabaseSource,
  file: string,
  options: { signal?: AbortSignal } = {},
): Promise<void> => {
  await verifyMongoArchive(file);
  if (!(await isEmptyMongo(target))) {
    throw new MongoBackupError(
      "target-not-empty",
      "MongoDB target database already has collections. Restore into an empty database.",
    );
  }
  options.signal?.throwIfAborted();
  const databases = await archiveDatabases(file, target.connectionString);
  if (databases.size > 1) {
    throw new MongoBackupError("archive-invalid", "MongoDB archive names more than one database.");
  }
  const [source] = [...databases];
  if (!source) return;
  const { database } = parseUri(target.connectionString);
  await tool(
    "mongorestore",
    [`--archive=${resolve(file)}`, "--gzip", `--nsFrom=${source}.*`, `--nsTo=${database}.*`],
    target.connectionString,
  );
};

/**
 * Dumps are `maintenance-window`. The adapter never claims point-in-time, and `dump` requires the
 * quiesce acknowledgement.
 */
export type MongoDumpOptions = {
  signal?: AbortSignal;
  acknowledgeImpact: typeof MONGO_QUIESCE_IMPACT;
};

export type MongoDatabaseAdapter = Omit<BackupDatabaseAdapter, "dump" | "consistency"> & {
  readonly consistency: "maintenance-window";
  dump(
    source: DatabaseSource,
    outputFile: string,
    options: MongoDumpOptions,
  ): Promise<DatabaseDumpResult>;
};

export const mongoAdapter = (): MongoDatabaseAdapter => ({
  engine: "mongodb",
  consistency: "maintenance-window",
  dump: dumpMongo,
  verifyArchive: verifyMongoArchive,
  restore: restoreMongo,
  isEmpty: isEmptyMongo,
});
