import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, test } from "bun:test";
import { listSnapshots } from "../src/core/snapshots.js";
import { readState } from "../src/core/coordination.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { requireValue } from "./support/require-value.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const run = promisify(execFile);
const cli = join(import.meta.dir, "..", "src", "cli", "index.ts");
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test("CLI rejects malformed retention JSON and unknown policy fields before backup work", async () => {
  const root = await mkdtemp(join(tmpdir(), "pb-cli-retention-"));
  dirs.push(root);
  const baseEnv = {
    ...process.env,
    PAYLOAD_BACKUPS_DATABASE_URL: "postgres://backup:unused@127.0.0.1/unused",
    PAYLOAD_BACKUPS_STORAGE_DIR: join(root, "storage"),
    PAYLOAD_BACKUPS_NAMESPACE: "cli/retention",
  };

  for (const [value, message] of [
    ["{", "valid JSON policy object"],
    ['{"daily":1,"yearly":2}', "Unknown retention option"],
    ['{"weekly":-1}', "finite non-negative safe integer"],
  ]) {
    await expect(
      run(process.execPath, [cli, "create"], {
        env: { ...baseEnv, PAYLOAD_BACKUPS_RETENTION: value },
      }),
    ).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining(message) });
  }
});

test("CLI explicitly adopts a legacy namespace before mutations and reports its policy revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "pb-cli-retention-adopt-"));
  dirs.push(root);
  const namespace = "cli/retention-adopt";
  const storageDir = join(root, "storage");
  const storage = createFilesystemStorage(storageDir, namespace);
  const createdAt = "2026-03-01T12:00:00.000Z";
  const id = snapshotIdAt(createdAt, "00000001");
  await writeSyntheticSnapshot(storage, root, { namespace, id, createdAt, bytes: 32 });
  const head = await readState(storage, namespace);
  const legacy = { ...head.state } as Record<string, unknown>;
  delete legacy.protocolVersion;
  delete legacy.retentionPolicy;
  delete legacy.retentionRevision;
  legacy.changeId = String(legacy.changeId).replace(/^v2-/, "");
  legacy.recent = (legacy.recent as string[]).map((changeId) => changeId.replace(/^v2-/, ""));
  const stateFile = join(root, "legacy-state.json");
  await writeFile(stateFile, `${JSON.stringify(legacy)}\n`);
  await storage.put(`${namespace}/coordination/state.json`, stateFile, {
    ifMatch: requireValue(head.etag),
  });

  const env = {
    ...process.env,
    PAYLOAD_BACKUPS_STORAGE_DIR: storageDir,
    PAYLOAD_BACKUPS_NAMESPACE: namespace,
    PAYLOAD_BACKUPS_RETENTION: JSON.stringify({ daily: 14, weekly: 8, monthly: 6 }),
  };
  const adopted = await run(
    process.execPath,
    [cli, "retention-policy", "adopt", "--yes", "--json"],
    { env },
  );
  expect(JSON.parse(adopted.stdout)).toMatchObject({ revision: 1 });
  const shown = await run(process.execPath, [cli, "retention-policy", "show", "--json"], { env });
  expect(JSON.parse(shown.stdout)).toMatchObject({
    protocolVersion: 2,
    revision: 1,
    policy: { daily: 14, weekly: 8, monthly: 6 },
  });
  expect((await listSnapshots({ storage })).completed).toHaveLength(1);
});

test("CLI pruning applies the configured JSON policy and retains the protected newest three", async () => {
  const root = await mkdtemp(join(tmpdir(), "pb-cli-retention-prune-"));
  dirs.push(root);
  const namespace = "cli/retention-prune";
  const storageDir = join(root, "storage");
  const storage = createFilesystemStorage(storageDir, namespace);
  for (let day = 1; day <= 6; day++) {
    const createdAt = `2026-03-${String(day).padStart(2, "0")}T12:00:00.000Z`;
    await writeSyntheticSnapshot(storage, root, {
      namespace,
      id: snapshotIdAt(createdAt, String(day).padStart(8, "0")),
      createdAt,
      bytes: 32,
    });
  }
  const env = {
    ...process.env,
    PAYLOAD_BACKUPS_STORAGE_DIR: storageDir,
    PAYLOAD_BACKUPS_NAMESPACE: namespace,
    PAYLOAD_BACKUPS_RETENTION: JSON.stringify({ daily: 0, weekly: 0, monthly: 0 }),
  };
  const configured = await run(
    process.execPath,
    [cli, "retention-policy", "set", "--from-revision", "1", "--yes", "--json"],
    { env },
  );
  expect(JSON.parse(configured.stdout)).toMatchObject({ revision: 2 });
  const result = await run(process.execPath, [cli, "prune", "--yes", "--json"], {
    env,
  });
  expect(JSON.parse(result.stdout).deleted).toHaveLength(3);
  expect((await listSnapshots({ storage })).completed).toHaveLength(3);
});
