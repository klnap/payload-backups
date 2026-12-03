import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { withLease } from "../src/core/coordination.js";
import type { BackupDatabaseAdapter } from "../src/core/database.js";
import { deleteSnapshot, restoreSnapshot } from "../src/core/snapshots.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const run = promisify(execFile);

test("a prune process and explicit deletion preserve the artifact until restore finishes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pb-restore-coordination-"));
  const root = join(dir, "storage");
  const storage = createFilesystemStorage(root, "restore/coordination");
  const namespace = "restore/coordination";
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const databaseAdapter: BackupDatabaseAdapter = {
    engine: "postgres",
    consistency: "transaction-snapshot",
    async dump() {
      throw new Error("This fixture only restores snapshots.");
    },
    async verifyArchive() {},
    async isEmpty() {
      return true;
    },
    async restore() {
      entered.resolve();
      await finish.promise;
    },
  };
  const ctx = { storage, databaseAdapter };
  const first = snapshotIdAt("2026-01-02T00:00:00Z");
  const artifact = `${namespace}/snapshots/${first}/database.dump`;
  const cli = (...args: string[]) =>
    run(process.execPath, [
      join(import.meta.dir, "../src/cli/index.ts"),
      ...args,
      "--json",
      "--storage-dir",
      root,
      "--namespace",
      namespace,
    ]);

  try {
    for (const hour of [0, 1, 2, 3]) {
      const createdAt = `2026-01-02T0${hour}:00:00Z`;
      await writeSyntheticSnapshot(storage, dir, {
        namespace,
        id: snapshotIdAt(createdAt),
        createdAt,
        bytes: 42,
      });
    }

    const restored = restoreSnapshot(ctx, first, { connectionString: "unused" });
    try {
      await Promise.race([entered.promise, restored]);
      await cli("prune", "--yes");
      expect(await storage.stat(artifact)).not.toBeNull();
      await expect(deleteSnapshot(ctx, first, { allowPinned: true })).rejects.toMatchObject({
        code: "restore-in-progress",
      });
      await withLease(
        { storage: ctx.storage, namespace: ctx.storage.namespace },
        "another-backup",
        60_000,
        async (lease) => {
          expect(
            await lease.record({ type: "reserve", snapshotId: first, bytes: 42, reservedUntil: 0 }),
          ).toBe(false);
        },
      );
    } finally {
      finish.resolve();
      await restored;
    }
    const snapshotModule = new URL("../src/core/snapshots.ts", import.meta.url).href;
    const storageModule = new URL("../src/storage/filesystem.ts", import.meta.url).href;
    const crash = `
      import { restoreSnapshot } from ${JSON.stringify(snapshotModule)};
      import { createFilesystemStorage } from ${JSON.stringify(storageModule)};
      await restoreSnapshot({
        storage: createFilesystemStorage(${JSON.stringify(root)}, ${JSON.stringify(namespace)}),
        namespace: ${JSON.stringify(namespace)},
        databaseAdapter: {
          engine: "postgres",
          async verifyArchive() {},
          async isEmpty() { return true; },
          async restore() { process.kill(process.pid, "SIGKILL"); },
        },
      }, ${JSON.stringify(first)}, { connectionString: "unused" });
    `;
    await expect(run(process.execPath, ["--eval", crash])).rejects.toMatchObject({
      signal: "SIGKILL",
    });
    await cli("prune", "--yes");
    expect(await storage.stat(artifact)).not.toBeNull();
    const { stdout } = await cli("list");
    const token = JSON.parse(stdout).snapshots.find(
      ({ id }: { id: string }) => id === first,
    )?.restoreHold;
    expect(token).toMatch(/^[a-f0-9]{32}$/);
    await expect(cli("release-restore-hold", first, "0".repeat(32), "--yes")).rejects.toMatchObject(
      {
        code: 2,
      },
    );
    await cli("release-restore-hold", first, token, "--yes");
    await cli("prune", "--yes");
    expect(await storage.stat(artifact)).toBeNull();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
