import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import { acquireLease } from "../src/core/coordination.js";
import {
  cleanupIncomplete,
  createSnapshot,
  listSnapshots,
  planCleanup,
  type SnapshotContext,
} from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

/**
 * Gap 1: cleanup must run in production. A backup reclaims orphans from crashed runs before it
 * reserves space, and cleanup never touches an open reservation or a committed snapshot.
 */
const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const T0 = Date.parse("2026-11-28T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

const clockAt = (startMs: number) => {
  let current = startMs;
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
  };
};

/** Simulates a holder that uploaded an artifact and then crashed: the lease and reservation stay open. */
const crashedUpload = async (
  storage: BackupStorageAdapter,
  ctx: SnapshotContext,
  id: string,
  reservedUntil: number,
  work: string,
) => {
  const artifact = join(work, `${id}.dump`);
  await writeFile(artifact, Buffer.alloc(100, 1));
  const crashed = await acquireLease(
    { storage: ctx.storage, namespace: ctx.storage.namespace, now: ctx.now },
    "crashing",
    60_000,
  );
  await crashed.record({ type: "reserve", snapshotId: id, bytes: 100, reservedUntil });
  await storage.put(`${ctx.storage.namespace}/snapshots/${id}/database.dump`, artifact, {
    overwrite: false,
  });
};

describe("cleanup runs under the lease and never removes live or committed data", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-gap-cleanup-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  suiteWith(missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]))(
    "orphan removal (real PostgreSQL)",
    () => {
      test("an unverifiable orphan from a crashed run stays charged until an operator resolves it", async () => {
        const adminUrl = ADMIN_URL ?? "";
        const u = new URL(adminUrl);
        u.pathname = "/h_gap_cleanup_src";
        const source = u.toString();
        const admin = (sql: string) =>
          run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, adminUrl], {
            env: { ...process.env, ...libpqEnvironment(adminUrl) },
          });
        await admin('drop database if exists "h_gap_cleanup_src" with (force)');
        await admin('create database "h_gap_cleanup_src"');
        await run("psql", ["-tAX", "-c", "create table t (id int)", source], {
          env: { ...process.env, ...libpqEnvironment(source) },
        });

        const storage = createFilesystemStorage(join(dir, "orphan"), "gap/cleanup-orphan");
        const ns = "gap/cleanup-orphan";
        const clock = clockAt(T0);
        const ctx = { storage, namespace: ns, now: clock.now };
        const orphan = snapshotIdAt("2026-11-28T00:00:00Z", "0badc0de");
        await crashedUpload(storage, ctx, orphan, T0 + HOUR, dir);
        clock.advance(DAY + HOUR);

        const before = await listSnapshots(ctx);
        expect(before.totalBytes).toBe(100);
        // The artifact has a reservation record and no manifest, so it cannot be verified and must not be
        // removed: cleanup never deletes an object with a state entry. It stays charged (internal/engineering/coordination.md).
        expect((await planCleanup(ctx)).remove).toEqual([]);

        const manifest = await createSnapshot(ctx, { connectionString: source });

        const after = await listSnapshots(ctx);
        expect(after.incomplete.map((item) => item.id)).toContain(orphan);
        expect(after.completed.map((item) => item.manifest.snapshotId)).toEqual([
          manifest.snapshotId,
        ]);
        expect(after.totalBytes).toBe(
          100 + after.completed.reduce((sum, item) => sum + item.storedBytes, 0),
        );
      });
    },
  );

  test("an open reservation younger than its deadline plus margin is never removed", async () => {
    const storage = createFilesystemStorage(join(dir, "open"), "gap/cleanup-open");
    const ns = "gap/cleanup-open";
    const clock = clockAt(T0);
    const ctx = { storage, namespace: ns, now: clock.now };
    const id = snapshotIdAt("2026-11-28T00:00:00Z", "00000002");
    // The object is older than the grace period, but its reservation runs two days past now.
    await crashedUpload(storage, ctx, id, T0 + 2 * DAY, dir);
    clock.advance(DAY + HOUR);

    expect(await planCleanup(ctx)).toEqual({ abort: [], remove: [] });
    expect(await cleanupIncomplete(ctx)).toEqual([]);
    expect((await listSnapshots(ctx)).incomplete.map((item) => item.id)).toEqual([id]);
  });

  test("a committed snapshot is never removed by cleanup", async () => {
    const storage = createFilesystemStorage(join(dir, "committed"), "gap/cleanup-committed");
    const ns = "gap/cleanup-committed";
    const clock = clockAt(T0);
    const ctx = { storage, namespace: ns, now: clock.now };
    const id = snapshotIdAt("2026-11-28T00:00:00Z", "00000003");
    await writeSyntheticSnapshot(storage, dir, {
      namespace: ns,
      id,
      createdAt: "2026-11-28T00:00:00.000Z",
      bytes: 100,
    });
    clock.advance(2 * DAY);

    expect(await planCleanup(ctx)).toEqual({ abort: [], remove: [] });
    expect(await cleanupIncomplete(ctx)).toEqual([]);
    expect((await listSnapshots(ctx)).completed.map((item) => item.manifest.snapshotId)).toEqual([
      id,
    ]);
  });
});
