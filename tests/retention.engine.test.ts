import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearRestoreHold, setRetentionPolicy, withLease } from "../src/core/coordination.js";
import type { RetentionPolicy } from "../src/core/retention.js";
import { listSnapshots, pruneSnapshots, reserveAfterCommit } from "../src/core/snapshots.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { requireValue } from "./support/require-value.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

describe("engine retention policy", () => {
  let root: string;
  let work: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pb-retention-engine-"));
    work = join(root, "work");
    await mkdir(work);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const seed = async (
    storage: ReturnType<typeof createFilesystemStorage>,
    namespace: string,
    days: number,
    options: { pinnedDay?: number; retentionPolicy?: RetentionPolicy } = {},
  ) => {
    const start = Date.parse("2026-03-01T12:00:00.000Z");
    const ids: string[] = [];
    for (let day = 0; day < days; day++) {
      const createdAt = new Date(start + day * 86_400_000).toISOString();
      const id = snapshotIdAt(createdAt, String(day + 1).padStart(8, "0"));
      ids.push(id);
      await writeSyntheticSnapshot(storage, work, {
        namespace,
        id,
        createdAt,
        bytes: 100,
        pinned: options.pinnedDay === day,
        retentionPolicy: options.retentionPolicy,
      });
    }
    return ids;
  };

  test("zero retention prunes through the engine but preserves newest three and pins", async () => {
    const namespace = "engine/zero";
    const storage = createFilesystemStorage(join(root, "storage"), namespace);
    const policy = { daily: 0, weekly: 0, monthly: 0 };
    const ids = await seed(storage, namespace, 7, { pinnedDay: 0, retentionPolicy: policy });

    expect((await pruneSnapshots({ storage, retention: policy })).sort()).toEqual(
      [requireValue(ids[1]), requireValue(ids[2]), requireValue(ids[3])].sort(),
    );
    const remaining = new Set(
      (await listSnapshots({ storage })).completed.map((r) => r.manifest.snapshotId),
    );
    expect(remaining).toEqual(new Set(ids.filter((_, index) => ![1, 2, 3].includes(index))));
    for (const id of ids.slice(1, 4)) {
      expect(await storage.stat(`${namespace}/snapshots/${id}/database.dump`)).toBeNull();
    }
  });

  test("restore holds survive configured pruning and are eligible after release", async () => {
    const namespace = "engine/holds";
    const storage = createFilesystemStorage(join(root, "storage"), namespace);
    const policy = { daily: 0, weekly: 0, monthly: 0 };
    const ids = await seed(storage, namespace, 6, { retentionPolicy: policy });
    const token = "a".repeat(32);
    await withLease({ storage, namespace }, "test-hold", 60_000, async (lease) => {
      expect(
        await lease.record({ type: "hold-restore", snapshotId: requireValue(ids[1]), token }),
      ).toBe(true);
    });

    await pruneSnapshots({ storage, retention: policy });
    expect(
      (await listSnapshots({ storage })).completed.map((r) => r.manifest.snapshotId),
    ).toContain(ids[1]);

    expect(await clearRestoreHold({ storage, namespace }, requireValue(ids[1]), token)).toBe(true);
    await pruneSnapshots({ storage, retention: policy });
    expect(
      (await listSnapshots({ storage })).completed.map((r) => r.manifest.snapshotId),
    ).not.toContain(ids[1]);
  });

  test("policy reduction prunes explicitly; expansion does not restore deleted artifacts", async () => {
    const namespace = "engine/change";
    const storage = createFilesystemStorage(join(root, "storage"), namespace);
    const initialPolicy = { daily: 5, weekly: 0, monthly: 0 };
    const ids = await seed(storage, namespace, 9, { retentionPolicy: initialPolicy });

    expect(await listSnapshots({ storage })).toMatchObject({ completed: { length: 9 } });
    expect(await pruneSnapshots({ storage, retention: initialPolicy })).toHaveLength(4);
    expect((await listSnapshots({ storage })).completed).toHaveLength(5);
    const reduced = { daily: 2, weekly: 0, monthly: 0 };
    await setRetentionPolicy({ storage, namespace }, "operator", 60_000, reduced, 1);
    expect(await pruneSnapshots({ storage, retention: reduced })).toHaveLength(2);
    expect((await listSnapshots({ storage })).completed).toHaveLength(3);

    const expanded = { daily: 30, weekly: 0, monthly: 0 };
    await setRetentionPolicy({ storage, namespace }, "operator", 60_000, expanded, 2);
    expect(await pruneSnapshots({ storage, retention: expanded })).toEqual([]);
    expect((await listSnapshots({ storage })).completed).toHaveLength(3);
    for (const id of ids.slice(0, 6)) {
      expect(await storage.stat(`${namespace}/snapshots/${id}/database.dump`)).toBeNull();
    }
  });

  test("pruning and capacity reduction are isolated by storage namespace", async () => {
    const storage = createFilesystemStorage(join(root, "storage"), "engine/a");
    const policy = { daily: 0, weekly: 0, monthly: 0 };
    const a = await seed(storage, "engine/a", 6, { retentionPolicy: policy });
    const b = await seed(storage, "engine/b", 6);
    const contextA = {
      storage: { ...storage, namespace: "engine/a" },
      retention: policy,
    };
    await pruneSnapshots(contextA);
    expect(
      (await listSnapshots({ storage: { ...storage, namespace: "engine/a" } })).completed,
    ).toHaveLength(3);
    expect(
      (await listSnapshots({ storage: { ...storage, namespace: "engine/b" } })).completed,
    ).toHaveLength(6);
    expect(
      await storage.stat(`engine/b/snapshots/${requireValue(b[0])}/database.dump`),
    ).not.toBeNull();
    expect(
      await storage.stat(`engine/a/snapshots/${requireValue(a[5])}/database.dump`),
    ).not.toBeNull();
  });

  test("capacity reduction with a custom policy cannot remove pinned or newest-three snapshots", async () => {
    const namespace = "engine/capacity";
    const storage = createFilesystemStorage(join(root, "storage"), namespace);
    const policy = { daily: 7, weekly: 0, monthly: 0 };
    const ids = await seed(storage, namespace, 8, { pinnedDay: 1, retentionPolicy: policy });
    const context = {
      storage,
      maxBytes: 2_500,
      retention: policy,
    };
    const before = await listSnapshots(context);
    const newest = before.completed.slice(0, 3).map((snapshot) => snapshot.manifest.snapshotId);
    const report = await withLease({ storage, namespace }, "capacity-test", 60_000, (lease) =>
      reserveAfterCommit(context, lease),
    );
    const after = await listSnapshots(context);
    const survivors = new Set(after.completed.map((snapshot) => snapshot.manifest.snapshotId));
    expect(survivors.has(requireValue(ids[1]))).toBe(true);
    for (const id of newest) expect(survivors.has(id)).toBe(true);
    expect(report?.reducedSnapshots.every((id) => !survivors.has(id))).toBe(true);
  });
});
