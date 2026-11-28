import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import { acquireLease, LeaseError, releaseLease } from "../src/core/coordination.js";
import {
  createSnapshot,
  listSnapshots,
  type SnapshotContext,
  verifySnapshot,
} from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const suite = ADMIN_URL ? describe : describe.skip;

const psql = (url: string, sql: string) =>
  run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql], {
    env: { ...process.env, ...libpqEnvironment(url) },
  });

suite("fencing under injected lease loss (real PostgreSQL)", () => {
  let dir: string;
  let source: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-fence-"));
    const admin = new URL(ADMIN_URL!);
    admin.pathname = "/pb_fence_src";
    source = admin.toString();
    await psql(ADMIN_URL!, 'drop database if exists "pb_fence_src" with (force)');
    await psql(ADMIN_URL!, 'create database "pb_fence_src"');
    await psql(
      source,
      "create table t (id serial primary key, v text); insert into t (v) values ('x');",
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a runner whose lease expires and is taken over before its commit publishes no snapshot", async () => {
    const root = join(dir, "fence-storage");
    const base = createFilesystemStorage(root);
    const ns = "fence/prod";
    let clockMs = Date.parse("2026-11-28T02:00:00Z");
    const now = () => new Date(clockMs);

    // A rival takes over exactly when the stale runner uploads its manifest, after its lease check.
    let injected = false;
    const storage: BackupStorageAdapter = {
      name: "fault-injected-filesystem",
      put: async (key, file, options) => {
        if (key.endsWith("/manifest.json") && !injected) {
          injected = true;
          clockMs += 5_000; // the stale lease (TTL 1 s) is now expired
          await acquireLease({ storage: base, namespace: ns, now }, "rival-runner", 60_000);
        }
        return base.put(key, file, options);
      },
      get: base.get,
      stat: base.stat,
      list: base.list,
      delete: base.delete,
    };

    const ctx: SnapshotContext = { storage, namespace: ns, now, leaseTtlMs: 1_000 };
    const outcome = await createSnapshot(ctx, { connectionString: source }).then(
      () => "committed",
      (error: unknown) => error,
    );
    expect(injected).toBe(true);
    expect(outcome).toBeInstanceOf(LeaseError);
    expect((outcome as LeaseError).code).toBe("lost");

    // Nothing is advertised: the artifact and manifest may exist, but there is no commit marker.
    const listing = await listSnapshots({ storage: base, namespace: ns });
    expect(listing.completed).toEqual([]);
    expect(listing.incomplete.length).toBeLessThanOrEqual(1);
  });

  test("releasing a superseded lease never releases the newer holder", async () => {
    const storage = createFilesystemStorage(join(dir, "after-takeover"));
    const ns = "after/prod";
    let clockMs = Date.parse("2026-11-28T03:00:00Z");
    const now = () => new Date(clockMs);
    const stale = await acquireLease({ storage, namespace: ns, now }, "stale", 1_000);
    clockMs += 5_000;
    const fresh = await acquireLease({ storage, namespace: ns, now }, "fresh", 60_000);
    await expect(stale.assertHeld()).rejects.toMatchObject({ code: "lost" });
    await releaseLease({ storage, namespace: ns, now }, stale);
    await fresh.assertHeld();
    await releaseLease({ storage, namespace: ns, now }, fresh);
  });
});

suite("documented fencing window (check-then-write)", () => {
  test("takeover between the final lease check and the commit write lets a stale runner publish a valid snapshot", async () => {
    const dirRoot = await mkdtemp(join(tmpdir(), "pb-window-"));
    try {
      const base = createFilesystemStorage(join(dirRoot, "storage"));
      const ns = "window/prod";
      let clockMs = Date.parse("2026-11-28T04:00:00Z");
      const now = () => new Date(clockMs);
      let injected = false;
      const storage: BackupStorageAdapter = {
        name: "window-injected",
        put: async (key, file, options) => {
          if (key.endsWith("/commit.json") && !injected) {
            injected = true;
            clockMs += 5_000;
            await acquireLease({ storage: base, namespace: ns, now }, "rival", 60_000);
          }
          return base.put(key, file, options);
        },
        get: base.get,
        stat: base.stat,
        list: base.list,
        delete: base.delete,
      };
      const source = (() => {
        const u = new URL(ADMIN_URL!);
        u.pathname = "/pb_fence_src";
        return u.toString();
      })();
      const manifest = await createSnapshot(
        { storage, namespace: ns, now, leaseTtlMs: 1_000 },
        { connectionString: source },
      );
      expect(injected).toBe(true);
      // Known limitation: the stale runner's commit went through. The snapshot is still internally valid,
      // because the artifact, manifest, and commit hash agree. What is violated is the ownership invariant.
      const verified = await verifySnapshot({ storage: base, namespace: ns }, manifest.snapshotId);
      expect(verified.snapshotId).toBe(manifest.snapshotId);
    } finally {
      await rm(dirRoot, { recursive: true, force: true });
    }
  });
});
