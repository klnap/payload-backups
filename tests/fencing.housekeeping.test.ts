import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import { createSnapshot, listSnapshots, type SnapshotContext } from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { runBackup } from "../src/plugin/operations.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

/**
 * Post-commit housekeeping: a retention failure after the commit must not fail the backup. The new snapshot stays
 * committed and listed, and the run is reported as completed with the warning.
 */
const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const DAY = 24 * 60 * 60 * 1000;

/** Twenty daily snapshots: retention keeps the newest fourteen days and some weeks, so a prune has work to do. */
const seedDailyHistory = async (storage: BackupStorageAdapter, ns: string, work: string) => {
  for (let days = 1; days <= 20; days++) {
    const createdAt = new Date(Date.now() - days * DAY).toISOString();
    await writeSyntheticSnapshot(storage, work, {
      namespace: ns,
      id: snapshotIdAt(createdAt),
      createdAt,
      bytes: 100,
    });
  }
};

suiteWith(missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]))(
  "post-commit housekeeping failures are warnings (real PostgreSQL)",
  () => {
    let dir: string;
    let source: string;

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), "pb-housekeeping-"));
      const adminUrl = ADMIN_URL ?? "";
      const u = new URL(adminUrl);
      u.pathname = "/h_housekeeping_src";
      source = u.toString();
      const admin = (sql: string) =>
        run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, adminUrl], {
          env: { ...process.env, ...libpqEnvironment(adminUrl) },
        });
      await admin('drop database if exists "h_housekeeping_src" with (force)');
      await admin('create database "h_housekeeping_src"');
      await run("psql", ["-tAX", "-c", "create table t (id int)", source], {
        env: { ...process.env, ...libpqEnvironment(source) },
      });
    });

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    // Every delete fails, so retention cannot remove anything. Everything else behaves normally.
    const deleteFails = (storage: BackupStorageAdapter): BackupStorageAdapter => ({
      ...storage,
      name: "delete-fails",
      delete: async () => {
        throw new Error("simulated delete failure");
      },
    });

    test("a retention failure after the commit keeps the snapshot listed and reports a warning", async () => {
      const ns = "housekeeping/library";
      const storage = createFilesystemStorage(join(dir, "library"), "housekeeping/library");
      await seedDailyHistory(storage, ns, dir);
      const warnings: string[] = [];
      const ctx: SnapshotContext = {
        storage: { ...deleteFails(storage), namespace: ns },

        onWarning: (message) => warnings.push(message),
      };

      const manifest = await createSnapshot(ctx, { connectionString: source });

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("retention failed");
      const listed = await listSnapshots({ storage: { ...storage, namespace: ns } });
      expect(listed.completed.map((item) => item.manifest.snapshotId)).toContain(
        manifest.snapshotId,
      );
    });

    test("a run with a retention failure after the commit is reported as completed with the warning", async () => {
      const ns = "housekeeping/run";
      const storage = createFilesystemStorage(join(dir, "run"), "housekeeping/run");
      await seedDailyHistory(storage, ns, dir);
      const payload = { db: { poolOptions: { connectionString: source } } } as never;

      const result = await runBackup(payload, {
        storage: deleteFails(storage),
        namespace: ns,
        occurrenceKey: "schedule:2026-11-28T12:00:00.000Z",
      } as never);

      expect(result.status).toBe("completed");
      if (result.status !== "completed") throw new Error("the run must complete");
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("retention failed");
      const listed = await listSnapshots({ storage: { ...storage, namespace: ns } });
      expect(listed.completed.map((item) => item.manifest.snapshotId)).toContain(result.snapshotId);
    });
  },
);
