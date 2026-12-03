import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupDatabaseAdapter } from "../src/core/database.js";
import {
  createSnapshot,
  listSnapshots,
  restoreSnapshot,
  verifySnapshot,
} from "../src/core/snapshots.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

const makeDatabaseAdapter = (options: { rejectArchive?: boolean } = {}) => {
  const data = new Map<string, unknown>([
    ["custom:source", { rows: [{ id: 1, value: "backed up" }] }],
  ]);
  const adapter: BackupDatabaseAdapter = {
    engine: "customdb",
    consistency: "provider-export",
    async dump(source, outputFile) {
      const sourceData = data.get(source.connectionString);
      if (sourceData === undefined) throw new Error("source database is missing");
      await writeFile(outputFile, JSON.stringify(sourceData));
      return {
        engine: "customdb",
        format: "custom-json-v1",
        consistency: "provider-export",
        serverVersion: "1.0",
        toolVersion: "custom-exporter 1.0",
      };
    },
    async verifyArchive(file) {
      if (options.rejectArchive) throw new Error("archive validation failed");
      JSON.parse(await readFile(file, "utf8"));
    },
    async restore(target, file) {
      if (!(await adapter.isEmpty(target))) throw new Error("restore target must be empty");
      data.set(target.connectionString, JSON.parse(await readFile(file, "utf8")));
    },
    async isEmpty(target) {
      const value = data.get(target.connectionString);
      return (
        value === undefined ||
        (typeof value === "object" && value !== null && Object.keys(value).length === 0)
      );
    },
  };
  return { adapter, data };
};

test("custom database adapter owns dump verification, manifest metadata and restore", async () => {
  const work = await mkdtemp(join(tmpdir(), "payload-backups-custom-database-"));
  const { adapter, data } = makeDatabaseAdapter();
  const ctx = {
    storage: createFilesystemStorage(join(work, "storage"), "customdb/test"),
    namespace: "customdb/test",
    databaseAdapter: adapter,
  };

  try {
    const manifest = await createSnapshot(ctx, { connectionString: "custom:source" });
    expect(manifest).toMatchObject({
      engine: "customdb",
      format: "custom-json-v1",
      consistency: "provider-export",
    });
    await expect(verifySnapshot(ctx, manifest.snapshotId)).resolves.toMatchObject({
      engine: "customdb",
      format: "custom-json-v1",
    });

    await restoreSnapshot(ctx, manifest.snapshotId, { connectionString: "custom:empty-target" });
    expect(data.get("custom:empty-target")).toEqual({ rows: [{ id: 1, value: "backed up" }] });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("an invalid database dump is rejected before any snapshot is committed", async () => {
  const work = await mkdtemp(join(tmpdir(), "payload-backups-invalid-database-"));
  const { adapter } = makeDatabaseAdapter({ rejectArchive: true });
  const ctx = {
    storage: createFilesystemStorage(join(work, "storage"), "invaliddb/test"),
    namespace: "invaliddb/test",
    databaseAdapter: adapter,
  };

  try {
    await expect(createSnapshot(ctx, { connectionString: "custom:source" })).rejects.toThrow(
      "archive validation failed",
    );
    await expect(listSnapshots(ctx)).resolves.toMatchObject({ completed: [], incomplete: [] });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("a snapshot cannot be verified with an adapter for another engine", async () => {
  const work = await mkdtemp(join(tmpdir(), "payload-backups-database-mismatch-"));
  const { adapter } = makeDatabaseAdapter();
  const custom = {
    storage: createFilesystemStorage(join(work, "storage"), "mismatch/test"),
    namespace: "mismatch/test",
    databaseAdapter: adapter,
  };

  try {
    const manifest = await createSnapshot(custom, { connectionString: "custom:source" });
    await expect(
      verifySnapshot(
        { storage: { ...custom.storage, namespace: custom.namespace } },
        manifest.snapshotId,
      ),
    ).rejects.toMatchObject({ code: "database-engine-mismatch" });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("restore refuses a non-empty target before reading or applying the archive", async () => {
  const work = await mkdtemp(join(tmpdir(), "payload-backups-nonempty-target-"));
  const { adapter } = makeDatabaseAdapter();
  const restore = adapter.restore;
  let restoreCalled = false;
  const guardedAdapter: BackupDatabaseAdapter = {
    ...adapter,
    async isEmpty(target) {
      return target.connectionString !== "custom:occupied-target";
    },
    async restore(target, file, options) {
      restoreCalled = true;
      await restore(target, file, options);
    },
  };
  const ctx = {
    storage: createFilesystemStorage(join(work, "storage"), "nonempty/test"),
    namespace: "nonempty/test",
    databaseAdapter: guardedAdapter,
  };

  try {
    const manifest = await createSnapshot(ctx, { connectionString: "custom:source" });
    await expect(
      restoreSnapshot(ctx, manifest.snapshotId, { connectionString: "custom:occupied-target" }),
    ).rejects.toMatchObject({ code: "restore-target-not-empty" });
    expect(restoreCalled).toBe(false);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
