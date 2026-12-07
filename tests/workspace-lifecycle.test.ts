import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupDatabaseAdapter } from "../src/core/database.js";
import { restoreSnapshot, verifySnapshot } from "../src/core/snapshots.js";
import { sweepAbandonedWorkDirs, withWorkDir } from "../src/core/workspace.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const PREFIX = "payload-backups-work-";
const LONG_AGO = new Date(Date.now() - 48 * 3_600_000);
let root: string;
let previousTmp: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pb-workspace-lifecycle-"));
  previousTmp = process.env.TMPDIR;
  await mkdir(join(root, "tmp"));
  process.env.TMPDIR = join(root, "tmp");
});

afterEach(async () => {
  if (previousTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmp;
  await rm(root, { recursive: true, force: true });
});

const workDirs = async () =>
  (await readdir(process.env.TMPDIR as string)).filter((name) => name.startsWith(PREFIX));

const backdate = async () => {
  for (const name of await workDirs()) {
    await utimes(join(process.env.TMPDIR as string, name), LONG_AGO, LONG_AGO);
  }
};

/** A pid that belonged to a process that has exited. */
const deadPid = () => {
  const child = spawnSync(process.execPath, ["-e", ""]);
  if (child.pid === undefined) throw new Error("spawn failed");
  return child.pid;
};

const noopAdapter: BackupDatabaseAdapter = {
  engine: "postgres",
  consistency: "transaction-snapshot",
  async dump() {
    throw new Error("fixture only");
  },
  async verifyArchive() {},
  async isEmpty() {
    return true;
  },
  async restore() {},
};

const seed = async (namespace: string) => {
  const storage = createFilesystemStorage(join(root, "storage"), namespace);
  const id = snapshotIdAt("2026-01-02T00:00:00Z");
  await writeSyntheticSnapshot(storage, root, {
    namespace,
    id,
    createdAt: "2026-01-02T00:00:00Z",
    bytes: 64,
  });
  return { storage, id };
};

test("an old-looking workspace of an active restore survives another operation's cleanup", async () => {
  const { storage, id } = await seed("workspace/active");
  const entered = Promise.withResolvers<string>();
  const finish = Promise.withResolvers<void>();
  let sizeAfterPause: unknown = "not reached";
  const databaseAdapter: BackupDatabaseAdapter = {
    engine: "postgres",
    consistency: "transaction-snapshot",
    async dump() {
      throw new Error("restore fixture only");
    },
    async verifyArchive() {},
    async isEmpty() {
      return true;
    },
    async restore(_target, file) {
      entered.resolve(file);
      await finish.promise;
      sizeAfterPause = (await stat(file)).size;
    },
  };
  const ctx = { storage, databaseAdapter };

  const restored = restoreSnapshot(ctx, id, { connectionString: "unused" });
  const file = await Promise.race([entered.promise, restored.then(() => "")]);
  await backdate();
  await verifySnapshot(ctx, id);
  finish.resolve();
  await restored;

  expect(file).not.toBe("");
  expect(sizeAfterPause).toBe(64);
  expect(await workDirs()).toEqual([]);
});

test("a workspace owned by a dead process is reclaimed", async () => {
  const { storage, id } = await seed("workspace/abandoned");
  const dead = join(process.env.TMPDIR as string, `${PREFIX}${deadPid()}-abc123`);
  await mkdir(dead, { mode: 0o700 });
  await writeFile(join(dead, "database.dump"), "plaintext");
  await utimes(dead, LONG_AGO, LONG_AGO);

  await verifySnapshot({ storage, databaseAdapter: noopAdapter }, id);

  expect(await workDirs()).toEqual([]);
});

test("a recent dead-owner workspace and an unattributed workspace are kept", async () => {
  const { storage, id } = await seed("workspace/uncertain");
  const tmp = process.env.TMPDIR as string;
  const recent = `${PREFIX}${deadPid()}-recent1`;
  const unattributed = `${PREFIX}legacy`;
  for (const name of [recent, unattributed]) await mkdir(join(tmp, name), { mode: 0o700 });
  await utimes(join(tmp, unattributed), LONG_AGO, LONG_AGO);

  await verifySnapshot({ storage, databaseAdapter: noopAdapter }, id);

  expect((await workDirs()).sort()).toEqual([unattributed, recent].sort());
});

test("workspaces are private, concurrent, and removed after success and failure", async () => {
  const seen: string[] = [];
  const both = Promise.withResolvers<void>();
  const inside = (fail: boolean) =>
    withWorkDir(async (dir) => {
      seen.push(dir);
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
      await writeFile(join(dir, "plaintext.dump"), "secret");
      if (seen.length === 2) both.resolve();
      await both.promise;
      await backdate();
      await sweepAbandonedWorkDirs();
      expect((await stat(join(dir, "plaintext.dump"))).size).toBe(6);
      if (fail) throw new Error("boom");
    });

  const results = await Promise.allSettled([inside(false), inside(true)]);

  expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
  expect(new Set(seen).size).toBe(2);
  expect(await workDirs()).toEqual([]);
});
