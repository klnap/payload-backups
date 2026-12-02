import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { getPayload, createLocalReq } from "payload";
import { libpqEnvironment } from "../../src/adapters/database/postgres.ts";
import { BackupStorageError } from "../../src/core/storage.ts";
import { adoptRetentionPolicy } from "../../src/core/coordination.ts";
import {
  listSnapshots,
  pinSnapshot,
  pruneSnapshots,
  restoreSnapshot,
  verifySnapshot,
} from "../../src/core/snapshots.ts";
import { buildTestConfig } from "../../tests/payload/app/config.ts";

const run = promisify(execFile);
const adminUrl = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const publishedModule = process.env.PAYLOAD_BACKUPS_PUBLISHED_020_MODULE;
if (!adminUrl || !publishedModule) {
  throw new Error(
    "Set PAYLOAD_BACKUPS_TEST_POSTGRES_URL and PAYLOAD_BACKUPS_PUBLISHED_020_MODULE.",
  );
}
const published = await import(pathToFileURL(resolve(publishedModule)).href);
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const sourceName = `pb_hist_${suffix}`;
const targetName = `pb_hist_restore_${suffix}`;
const namespace = "published/production";
const root = await mkdtemp(join(tmpdir(), "pb-published-020-restore-"));
const objectRoot = join(root, "objects");
const keyPath = (key) => join(objectRoot, ...key.split("/"));
const etagOf = async (path) =>
  createHash("sha256")
    .update(new Uint8Array(await Bun.file(path).arrayBuffer()))
    .digest("hex");
const infoOf = async (key) => ({
  key,
  size: (await stat(keyPath(key))).size,
  etag: await etagOf(keyPath(key)),
});
// The published plugin and the candidate have separate error constructors. Route contract errors
// to the constructor each engine version recognizes while both exercise this shared test adapter.
const storageErrorFor = (key) =>
  key.startsWith(`${namespace}/`) ? published.BackupStorageError : BackupStorageError;
const storage = {
  name: "historical-verification-filesystem",
  namespace,
  coordinationSafe: true,
  async put(key, source, options) {
    const destination = keyPath(key);
    await mkdir(dirname(destination), { recursive: true });
    if ("ifMatch" in options) {
      const current = await infoOf(key).catch(() => undefined);
      if (current?.etag !== options.ifMatch)
        throw new (storageErrorFor(key))("changed", "ETag changed.");
      const temp = `${destination}.tmp-${randomUUID()}`;
      await copyFile(source, temp);
      await rename(temp, destination);
    } else {
      try {
        await copyFile(source, destination, 1);
      } catch (error) {
        if (error.code === "EEXIST") throw new (storageErrorFor(key))("exists", "Object exists.");
        throw error;
      }
    }
    return infoOf(key);
  },
  async get(key, destination) {
    try {
      await copyFile(keyPath(key), destination);
    } catch (error) {
      if (error.code === "ENOENT")
        throw new (storageErrorFor(key))("not-found", "Object not found.");
      throw error;
    }
    return infoOf(key);
  },
  async stat(key) {
    try {
      return await infoOf(key);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  },
  async *list(prefix) {
    const walk = async function* (directory) {
      for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) yield* walk(path);
        else yield relative(objectRoot, path).split(sep).join("/");
      }
    };
    for await (const key of walk(objectRoot)) if (key.startsWith(prefix)) yield await infoOf(key);
  },
  async delete(key) {
    await rm(keyPath(key), { force: true });
  },
};

const psql = (url, sql) =>
  run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql], {
    env: { ...process.env, ...libpqEnvironment(url) },
  });
const asDatabase = (name) => {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
};
const closePayload = async (payload) => {
  await payload?.db?.pool?.end?.();
  await payload?.destroy?.();
};

let payload;
let sourceCreated = false;
let targetCreated = false;
try {
  await psql(adminUrl, `create database "${sourceName}"`);
  sourceCreated = true;
  const oldPlugin = published.backups({
    storage,
    namespace,
    access: { manage: () => true, download: () => true },
  });
  payload = await getPayload({
    config: buildTestConfig({ connectionString: asDatabase(sourceName), plugins: [oldPlugin] }),
    key: `published-${suffix}`,
  });
  await payload.create({
    collection: "users",
    data: { email: `published-${suffix}@example.test`, password: "test-only-password" },
  });
  const request = await createLocalReq({}, payload);
  const { jobId } = await published.queueBackup(payload, { req: request });
  await payload.jobs.run({ queue: published.BACKUP_JOB_QUEUE, overrideAccess: true });
  const snapshots = await listSnapshots({ storage });
  if (snapshots.completed.length !== 1)
    throw new Error(`expected one historical commit; got ${snapshots.completed.length}`);
  const historical = snapshots.completed[0].manifest.snapshotId;
  await verifySnapshot({ storage }, historical);
  await adoptRetentionPolicy(
    { storage, namespace },
    "historical-verification-migration",
    60 * 60_000,
    { daily: 0, weekly: 0, monthly: 0 },
  );
  const publishedCoordination = await import(
    pathToFileURL(join(dirname(resolve(publishedModule)), "core/coordination.js")).href
  );
  let publishedReaderRefused = false;
  try {
    await publishedCoordination.readState(storage, namespace);
  } catch (error) {
    publishedReaderRefused =
      error instanceof Error && /Malformed coordination state/.test(error.message);
    if (!publishedReaderRefused) throw error;
  }
  if (!publishedReaderRefused) {
    throw new Error("published 0.2.0 unexpectedly accepted the versioned coordination state");
  }
  await pinSnapshot({ storage }, historical);
  await pruneSnapshots({ storage, retention: { daily: 0, weekly: 0, monthly: 0 } });
  if ((await listSnapshots({ storage })).completed.length !== 1)
    throw new Error("candidate prune did not preserve the historical pin");
  if (
    (await listSnapshots({ storage: { ...storage, namespace: "published/other" } })).completed
      .length !== 0
  ) {
    throw new Error("candidate discovered a snapshot from another namespace");
  }

  await closePayload(payload);
  payload = undefined;
  await psql(adminUrl, `create database "${targetName}"`);
  targetCreated = true;
  await restoreSnapshot({ storage }, historical, { connectionString: asDatabase(targetName) });
  const recovered = await psql(
    asDatabase(targetName),
    `select count(*) from users where email = 'published-${suffix}@example.test'`,
  );
  if (recovered.stdout.trim() !== "1")
    throw new Error("restored historical snapshot is missing its test record");
  console.log(
    JSON.stringify({
      package: "@klnap/payload-backups@0.2.0",
      namespace,
      snapshotId: historical,
      jobId,
      integrity: "passed",
      policyAdoption: "passed",
      published020Fence: "passed",
      restore: "passed",
      retentionPin: "passed",
      isolation: "passed",
    }),
  );
} finally {
  await closePayload(payload);
  if (targetCreated)
    await psql(adminUrl, `drop database "${targetName}" with (force)`).catch(() => undefined);
  if (sourceCreated)
    await psql(adminUrl, `drop database "${sourceName}" with (force)`).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
}
