import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupDatabaseAdapter } from "../src/core/database.js";
import { createSnapshot, restoreSnapshot, verifySnapshot } from "../src/core/snapshots.js";
import { pidNamespace, sweepAbandonedWorkDirs, withWorkDir } from "../src/core/workspace.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { generateIdentity } from "./support/age-keys.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";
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

/** A work directory name as the package would give it, for an owner in `namespace`. */
const workName = async (pid: number, tag: string, namespace?: string) =>
  `${PREFIX}${namespace ?? (await pidNamespace())}-${pid}-${tag}`;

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
  const dead = join(process.env.TMPDIR as string, await workName(deadPid(), "abc123"));
  await mkdir(dead, { mode: 0o700 });
  await writeFile(join(dead, "database.dump"), "plaintext");
  await utimes(dead, LONG_AGO, LONG_AGO);

  await verifySnapshot({ storage, databaseAdapter: noopAdapter }, id);

  expect(await workDirs()).toEqual([]);
});

test("a recent dead-owner workspace and an unattributed workspace are kept", async () => {
  const { storage, id } = await seed("workspace/uncertain");
  const tmp = process.env.TMPDIR as string;
  const recent = await workName(deadPid(), "recent1");
  const unattributed = `${PREFIX}legacy`;
  const oldNamePid = `${PREFIX}${deadPid()}-pidonly`;
  // Old, dead pid, but recorded in another PID namespace: the pid check proves nothing there.
  const foreign = await workName(deadPid(), "foreign", "1");
  // Old, but pid 1 exists (EPERM or success, never ESRCH): inspection cannot prove it gone.
  const uninspectable = await workName(1, "pidone");
  const old = [unattributed, oldNamePid, foreign, uninspectable];
  for (const name of [recent, ...old]) await mkdir(join(tmp, name), { mode: 0o700 });
  for (const name of old) await utimes(join(tmp, name), LONG_AGO, LONG_AGO);

  await verifySnapshot({ storage, databaseAdapter: noopAdapter }, id);

  expect((await workDirs()).sort()).toEqual([recent, ...old].sort());
});

test("independent live processes keep their workspaces; a killed one's is reclaimed", async () => {
  const { storage, id } = await seed("workspace/processes");
  const spawnOwner = async () => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "support/workspace-child.ts")],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
        env: process.env,
      },
    );
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    return { child, dir: new TextDecoder().decode(value).trim() };
  };
  const live = await spawnOwner();
  const doomed = await spawnOwner();
  try {
    expect(live.dir).not.toBe(doomed.dir);
    doomed.child.kill("SIGKILL");
    await doomed.child.exited;
    await backdate();

    await verifySnapshot({ storage, databaseAdapter: noopAdapter }, id);

    expect((await stat(join(live.dir, "database.dump"))).size).toBe(9);
    await expect(stat(doomed.dir)).rejects.toMatchObject({ code: "ENOENT" });

    live.child.stdin.write("done\n");
    await live.child.stdin.end();
    expect(await live.child.exited).toBe(0);
    expect(await workDirs()).toEqual([]);
  } finally {
    live.child.kill("SIGKILL");
    doomed.child.kill("SIGKILL");
  }
});

test("a failed or successful backup removes its workspace", async () => {
  const storage = createFilesystemStorage(join(root, "storage"), "workspace/create");
  const dumped: string[] = [];
  let fail = true;
  const databaseAdapter: BackupDatabaseAdapter = {
    ...noopAdapter,
    async dump(_source, file) {
      dumped.push(file);
      await writeFile(file, "plaintext dump");
      if (fail) throw new Error("dump failed");
      return {
        engine: "postgres",
        format: "pg-custom",
        consistency: "transaction-snapshot",
        toolVersion: "synthetic",
        serverVersion: "synthetic",
      };
    },
  };
  const ctx = { storage, databaseAdapter };

  await expect(createSnapshot(ctx, { connectionString: "unused" })).rejects.toThrow("dump failed");
  expect(await workDirs()).toEqual([]);
  fail = false;
  await createSnapshot(ctx, { connectionString: "unused" });

  expect(dumped).toHaveLength(2);
  expect(await workDirs()).toEqual([]);
});

const encrypted = suiteWith(missingPrerequisites(["age", "age-keygen"]));
encrypted("encrypted backup workflow", () => {
  test("a backup and restore leave no plaintext workspace behind", async () => {
    const { identity, recipient } = await generateIdentity(root, "workspace");
    const storage = createFilesystemStorage(join(root, "storage"), "workspace/encrypted");
    let restored = "";
    const databaseAdapter: BackupDatabaseAdapter = {
      ...noopAdapter,
      async dump(_source, file) {
        await writeFile(file, "plaintext dump");
        return {
          engine: "postgres",
          format: "pg-custom",
          consistency: "transaction-snapshot",
          toolVersion: "synthetic",
          serverVersion: "synthetic",
        };
      },
      async restore(_target, file) {
        restored = await readFile(file, "utf8");
      },
    };
    const ctx = { storage, databaseAdapter, encryption: { recipients: [recipient] } };

    const { snapshotId } = await createSnapshot(ctx, { connectionString: "unused" });
    expect(await workDirs()).toEqual([]);
    await restoreSnapshot(ctx, snapshotId, { connectionString: "unused" }, { identity });

    expect(restored).toBe("plaintext dump");
    expect(await workDirs()).toEqual([]);
  });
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
