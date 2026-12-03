import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireLease, releaseLease } from "../src/core/coordination.js";
import {
  checkDeletion,
  deleteSnapshot,
  listSnapshots,
  pinSnapshot,
  type SnapshotContext,
  SnapshotError,
  verifySnapshot,
} from "../src/core/snapshots.js";
import { type BackupStorageAdapter, BackupStorageError } from "../src/core/storage.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const NAMESPACE = "delete/prod";
const SIZE = 1_000;

/** Five committed snapshots, one per day. Days 23-25 are the three newest completed snapshots. */
const DAYS = [21, 22, 23, 24, 25];
const idOf = (day: number) => snapshotIdAt(`2026-11-${String(day).padStart(2, "0")}T02:00:00Z`);
const keysOf = (id: string) => [
  `${NAMESPACE}/snapshots/${id}/database.dump`,
  `${NAMESPACE}/snapshots/${id}/manifest.json`,
];

const refusalCode = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
  } catch (error) {
    if (error instanceof SnapshotError) return error.code;
    throw error;
  }
  return "no-error";
};

/** A storage whose deletes fail for the given keys. Everything else is the real filesystem adapter. */
const failingDeletes = (base: BackupStorageAdapter, keys: (key: string) => boolean) => ({
  ...base,
  delete: async (key: string) => {
    if (keys(key)) throw new Error("injected delete failure");
    return base.delete(key);
  },
});

const objectsUnder = async (storage: BackupStorageAdapter, id: string): Promise<string[]> => {
  const keys: string[] = [];
  for await (const object of storage.list(`${NAMESPACE}/snapshots/${id}/`)) keys.push(object.key);
  return keys;
};

describe("deleteSnapshot refusals and lifecycle", () => {
  let dir: string;
  let storage: BackupStorageAdapter;
  let ctx: SnapshotContext;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-delete-"));
    storage = createFilesystemStorage(join(dir, "storage"), NAMESPACE);
    for (const day of DAYS) {
      await writeSyntheticSnapshot(storage, dir, {
        namespace: NAMESPACE,
        id: idOf(day),
        createdAt: `2026-11-${String(day).padStart(2, "0")}T02:00:00.000Z`,
        bytes: SIZE,
      });
    }
    ctx = { storage: { ...storage, namespace: NAMESPACE } };
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("an unknown snapshot is refused as not-found", async () => {
    expect(await refusalCode(deleteSnapshot(ctx, idOf(1)))).toBe("not-found");
    expect(await refusalCode(checkDeletion(ctx, idOf(1)))).toBe("not-found");
  });

  test("a snapshot that is not committed is refused as not-committed", async () => {
    const id = idOf(10);
    const lease = await acquireLease({ storage, namespace: NAMESPACE }, "reserver", 60_000);
    await lease.record({
      type: "reserve",
      snapshotId: id,
      bytes: SIZE,
      reservedUntil: Date.now() + 60_000,
    });
    await releaseLease({ storage, namespace: NAMESPACE }, lease);
    expect(await refusalCode(deleteSnapshot(ctx, id))).toBe("not-committed");
  });

  test("a pinned snapshot is refused unless the library override is passed", async () => {
    await pinSnapshot(ctx, idOf(21));
    expect(await refusalCode(deleteSnapshot(ctx, idOf(21)))).toBe("pinned");
    expect(await refusalCode(checkDeletion(ctx, idOf(21)))).toBe("pinned");
    await deleteSnapshot(ctx, idOf(21), { allowPinned: true });
    expect((await listSnapshots(ctx)).completed.map((r) => r.manifest.snapshotId)).not.toContain(
      idOf(21),
    );
  });

  test("the three newest completed snapshots are never deleted, even with the override", async () => {
    for (const day of [23, 24, 25]) {
      expect(await refusalCode(deleteSnapshot(ctx, idOf(day), { allowPinned: true }))).toBe(
        "retention-floor",
      );
    }
    expect(await refusalCode(checkDeletion(ctx, idOf(25)))).toBe("retention-floor");
  });

  test("an unpinned snapshot outside the floor is deleted and leaves no objects", async () => {
    await deleteSnapshot(ctx, idOf(22));
    expect((await listSnapshots(ctx)).completed.map((r) => r.manifest.snapshotId)).toEqual([
      idOf(25),
      idOf(24),
      idOf(23),
    ]);
    expect(await objectsUnder(storage, idOf(22))).toEqual([]);
  });

  test("a deleted snapshot reads as not-found", async () => {
    expect(await refusalCode(verifySnapshot(ctx, idOf(22)))).toBe("not-found");
  });
});

describe("deleteSnapshot partial failure, resume, and capacity", () => {
  let dir: string;
  let storage: BackupStorageAdapter;
  let ctx: SnapshotContext;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-delete-partial-"));
    storage = createFilesystemStorage(join(dir, "storage"), NAMESPACE);
    for (const day of DAYS) {
      await writeSyntheticSnapshot(storage, dir, {
        namespace: NAMESPACE,
        id: idOf(day),
        createdAt: `2026-11-${String(day).padStart(2, "0")}T02:00:00.000Z`,
        bytes: SIZE,
      });
    }
    ctx = { storage: { ...storage, namespace: NAMESPACE } };
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a failing second delete is reported with the id and leftover keys, and the snapshot is not listed", async () => {
    const [artifact, manifest] = keysOf(idOf(21));
    const failing = { ...ctx, storage: failingDeletes(storage, (key) => key === manifest) };
    let caught: unknown;
    try {
      await deleteSnapshot(failing, idOf(21));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SnapshotError);
    expect((caught as SnapshotError).code).toBe("delete-incomplete");
    expect((caught as SnapshotError).message).toContain(idOf(21));
    expect((caught as SnapshotError).message).toContain(manifest!);
    expect((caught as SnapshotError).message).not.toContain(artifact!);

    const listing = await listSnapshots(ctx);
    expect(listing.completed.map((r) => r.manifest.snapshotId)).not.toContain(idOf(21));
    expect(listing.incomplete.map((i) => i.id)).toContain(idOf(21));
  });

  test("deleting again after the failure finishes the removal", async () => {
    await deleteSnapshot(ctx, idOf(21));
    expect(await objectsUnder(storage, idOf(21))).toEqual([]);
    expect((await listSnapshots(ctx)).incomplete.map((i) => i.id)).not.toContain(idOf(21));
  });

  test("a read that finds its snapshot deleted underneath reports not-found, not a storage error", async () => {
    const [artifact] = keysOf(idOf(24));
    const racing = {
      ...ctx,
      storage: {
        ...storage,
        get: async (key: string, file: string) => {
          if (key === artifact) throw new BackupStorageError("not-found", "gone");
          return storage.get(key, file);
        },
      },
    };
    expect(await refusalCode(verifySnapshot(racing, idOf(24)))).toBe("not-found");
  });

  test("while a delete is pending, the budget total is unchanged; it drops by the removed bytes on completion", async () => {
    const before = (await listSnapshots(ctx)).totalBytes;
    const removed = (await objectsUnder(storage, idOf(22))).length;
    expect(removed).toBe(2);
    const bytes = await physicalBytes(storage, idOf(22));

    const blocked = { ...ctx, storage: failingDeletes(storage, () => true) };
    await expect(deleteSnapshot(blocked, idOf(22))).rejects.toBeInstanceOf(SnapshotError);
    expect((await listSnapshots(ctx)).totalBytes).toBe(before);

    await deleteSnapshot(ctx, idOf(22));
    expect((await listSnapshots(ctx)).totalBytes).toBe(before - bytes);
  });
});

test("equal-timestamp snapshots use the same deterministic newest-three order as retention", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pb-delete-tied-time-"));
  try {
    const namespace = "delete/tied-time";
    const storage = createFilesystemStorage(join(dir, "storage"), namespace);
    const createdAt = "2026-12-01T12:00:00.000Z";
    const ids = ["00000001", "00000002", "00000003", "00000004"].map((suffix) =>
      snapshotIdAt(createdAt, suffix),
    );
    for (const id of [...ids].reverse()) {
      await writeSyntheticSnapshot(storage, dir, {
        namespace,
        id,
        createdAt,
        bytes: SIZE,
      });
    }

    const ctx = { storage };
    expect(
      (await listSnapshots(ctx)).completed.map((record) => record.manifest.snapshotId),
    ).toEqual(ids);
    await expect(checkDeletion(ctx, ids[0])).rejects.toMatchObject({ code: "retention-floor" });
    const expectedKeys = [
      `${namespace}/snapshots/${ids[0]}/database.dump`,
      `${namespace}/snapshots/${ids[0]}/manifest.json`,
    ];
    const keys: string[] = [];
    for await (const object of storage.list(`${namespace}/snapshots/${ids[0]}/`))
      keys.push(object.key);
    expect(keys.sort()).toEqual(expectedKeys.sort());
    await expect(deleteSnapshot(ctx, ids[0])).rejects.toMatchObject({ code: "retention-floor" });
    const afterDeleteAttempt: string[] = [];
    for await (const object of storage.list(`${namespace}/snapshots/${ids[0]}/`)) {
      afterDeleteAttempt.push(object.key);
    }
    expect(afterDeleteAttempt.sort()).toEqual(expectedKeys.sort());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const physicalBytes = async (storage: BackupStorageAdapter, id: string): Promise<number> => {
  let total = 0;
  for await (const object of storage.list(`${NAMESPACE}/snapshots/${id}/`)) total += object.size;
  return total;
};
