import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { MongoClient } from "mongodb";
import type {
  BackupDatabaseAdapter,
  DatabaseDumpResult,
  DatabaseSource,
} from "../../core/database.js";

const run = promisify(execFile);

/** Dumps and restores can run long. Each native tool process has its own bounded timeout. */
const PROCESS_TIMEOUT_MS = 60 * 60 * 1000;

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
): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-mongo-"));
  try {
    const configFile = join(dir, "connection.yaml");
    // JSON string literals are valid YAML double-quoted scalars, so the value is escaped safely.
    await writeFile(configFile, `uri: ${JSON.stringify(connectionString)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    const { stdout } = await run(file, ["--config", configFile, ...args], {
      timeout: PROCESS_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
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

/** Reads the archive with mongorestore's dry run. NOT EXECUTED: no mongod or tools were available. */
export const verifyMongoArchive = async (file: string): Promise<void> => {
  try {
    await run("mongorestore", ["--dryRun", `--archive=${resolve(file)}`, "--gzip"], {
      timeout: PROCESS_TIMEOUT_MS,
    });
  } catch {
    throw new MongoBackupError("archive-invalid", "mongorestore cannot read the archive.");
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

/** Restores the archive's namespaces. NOT EXECUTED; see dumpMongo for the topology caveats. */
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
  const { database } = parseUri(target.connectionString);
  await tool(
    "mongorestore",
    [`--archive=${resolve(file)}`, "--gzip", "--db", database],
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
