import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireLease,
  LeaseError,
  readState,
  releaseLease,
  setRetentionPolicy,
  SKEW_MARGIN_MS,
  withLease,
} from "../src/core/coordination.js";
import {
  cleanupIncomplete,
  listSnapshots,
  pinSnapshot,
  pruneSnapshots,
} from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const T0 = Date.parse("2026-11-28T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const clockAt = (startMs: number) => {
  let current = startMs;
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
  };
};

const stateVersions = async (storage: BackupStorageAdapter, ns: string): Promise<string[]> => {
  const keys: string[] = [];
  for await (const object of storage.list(`${ns}/coordination/`)) keys.push(object.key);
  return keys.sort();
};

describe("coordination state", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-coordination-test-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("twelve concurrent acquisitions yield exactly one winner", async () => {
    const storage = createFilesystemStorage(join(dir, "race"), "race/prod");
    const ctx = { storage, namespace: "race/prod", now: clockAt(T0).now };
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) => acquireLease(ctx, `runner-${i}`, 60_000)),
    );
    const winners = results.filter((r) => r.status === "fulfilled");
    const losers = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers.every((r) => r.reason instanceof LeaseError && r.reason.code === "busy")).toBe(
      true,
    );
  });

  test("twelve concurrent creators of the same state version: exactly one create succeeds", async () => {
    const storage = createFilesystemStorage(join(dir, "create-race"), "race/prod");
    const work = await mkdtemp(join(dir, "cr-"));
    const files = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const file = join(work, `${i}.json`);
        await writeFile(file, `{"writer":${i}}\n`);
        return file;
      }),
    );
    const key = "create-race/prod/state/000000000001.json";
    const results = await Promise.allSettled(
      files.map((file) => storage.put(key, file, { overwrite: false })),
    );
    const winners = results.filter((r) => r.status === "fulfilled");
    const losers = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(11);
    expect(losers.every((r) => (r.reason as { code?: string }).code === "exists")).toBe(true);
  });

  test("an expired lease is taken over; the stale holder's next record is refused", async () => {
    const storage = createFilesystemStorage(join(dir, "stale"), "stale/prod");
    const clock = clockAt(T0);
    const ctx = { storage, namespace: "stale/prod", now: clock.now };
    const stale = await acquireLease(ctx, "runner-a", 1_000);
    clock.advance(2_000 + SKEW_MARGIN_MS);
    const fresh = await acquireLease(ctx, "runner-b", 60_000);

    expect(fresh.epoch).toBe(stale.epoch + 1);
    await expect(stale.assertHeld()).rejects.toMatchObject({ code: "lost" });
    await expect(
      stale.record({ type: "pin", snapshotId: snapshotIdAt("2026-01-01T00:00:00Z"), pinned: true }),
    ).rejects.toMatchObject({
      code: "lost",
    });
    await fresh.assertHeld();
  });

  test("a writer that read version V and then loses the create to a rival cannot publish", async () => {
    const base = createFilesystemStorage(join(dir, "stale-writer"), "sw/prod");
    const ns = "sw/prod";
    const clock = clockAt(T0);
    const ctx = { storage: base, namespace: ns, now: clock.now };
    let armed = false;
    let raced = false;
    // The rival takes the namespace between the holder's read and the holder's create of version V+1.
    const racing: BackupStorageAdapter = {
      ...base,
      put: async (key, file, options) => {
        if (armed && !raced && key.includes("/coordination/")) {
          raced = true;
          clock.advance(1_000 + SKEW_MARGIN_MS);
          await acquireLease(ctx, "rival", 60_000);
        }
        return base.put(key, file, options);
      },
    };
    const holder = await acquireLease({ ...ctx, storage: racing }, "holder", 1_000);
    armed = true;
    const id = snapshotIdAt("2026-03-03T00:00:00Z");
    await expect(
      holder.record({
        type: "reserve",
        snapshotId: id,
        bytes: 10,
        reservedUntil: clock.now().getTime() + 1,
      }),
    ).rejects.toMatchObject({ code: "lost" });
    expect(raced).toBe(true);
    const { state } = await readState(base, ns);
    expect(state.epoch).toBe(2);
    expect(state.snapshots[id]).toBeUndefined();
  });

  test("a live lease blocks other owners until it is released", async () => {
    const storage = createFilesystemStorage(join(dir, "live"), "live/prod");
    const clock = clockAt(T0);
    const ctx = { storage, namespace: "live/prod", now: clock.now };
    const first = await acquireLease(ctx, "a", 60_000);
    await expect(acquireLease(ctx, "b", 60_000)).rejects.toMatchObject({ code: "busy" });
    await releaseLease(ctx, first);
    await expect(first.assertHeld()).rejects.toMatchObject({ code: "lost" });
    const next = await acquireLease(ctx, "b", 60_000);
    expect(next.epoch).toBe(first.epoch + 1);
  });

  test("withLease releases after success and after failure", async () => {
    const storage = createFilesystemStorage(join(dir, "release"), "release/prod");
    const ctx = { storage, namespace: "release/prod", now: clockAt(T0).now };
    await withLease(ctx, "a", 60_000, async () => "ok");
    await expect(
      withLease(ctx, "b", 60_000, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(withLease(ctx, "c", 60_000, async () => "again")).resolves.toBe("again");
  });

  test("a concurrent prune is refused while another runner holds the namespace", async () => {
    const storage = createFilesystemStorage(join(dir, "prune"), "prune/prod");
    const ns = "prune/prod";
    const work = await mkdtemp(join(dir, "prune-work-"));
    await writeSyntheticSnapshot(storage, work, {
      namespace: ns,
      id: snapshotIdAt("2026-01-01T00:00:00Z"),
      createdAt: "2026-01-01T00:00:00.000Z",
      bytes: 10,
    });
    const holder = await acquireLease({ storage, namespace: ns }, "backup-runner", 60_000);
    await expect(
      pruneSnapshots({ storage: { ...storage, namespace: ns }, retention: { daily: 0 } }),
    ).rejects.toMatchObject({
      code: "busy",
    });
    await holder.assertHeld();
    await releaseLease({ storage, namespace: ns }, holder);
    await expect(
      pruneSnapshots({ storage: { ...storage, namespace: ns }, retention: { daily: 0 } }),
    ).rejects.toMatchObject({ code: "retention-policy-conflict" });
    const policy = { daily: 0, weekly: 8, monthly: 6 };
    await setRetentionPolicy({ storage, namespace: ns }, "operator", 60_000, policy, 1);
    await expect(
      pruneSnapshots({ storage: { ...storage, namespace: ns }, retention: policy }),
    ).resolves.toEqual([]);
  });

  test("a stale delete after takeover cannot remove a published snapshot", async () => {
    const storage = createFilesystemStorage(join(dir, "stale-delete"), "sd/prod");
    const ns = "sd/prod";
    const work = await mkdtemp(join(dir, "sd-work-"));
    const id = snapshotIdAt("2026-02-01T00:00:00Z");
    await writeSyntheticSnapshot(storage, work, {
      namespace: ns,
      id,
      createdAt: "2026-02-01T00:00:00.000Z",
      bytes: 20,
    });
    const clock = clockAt(T0);
    const ctx = { storage, namespace: ns, now: clock.now };
    const stale = await acquireLease(ctx, "prune-runner", 1_000);
    clock.advance(2_000 + SKEW_MARGIN_MS);
    await acquireLease(ctx, "rival", 60_000);
    await expect(stale.record({ type: "delete", snapshotId: id })).rejects.toMatchObject({
      code: "lost",
    });
    const listing = await listSnapshots({ storage: { ...storage, namespace: ns }, now: clock.now });
    expect(listing.completed.map((r) => r.manifest.snapshotId)).toEqual([id]);
  });

  test("an ambiguous create that was applied is confirmed as committed; a second writer does not apply it again", async () => {
    const base = createFilesystemStorage(join(dir, "ambiguous"), "amb/prod");
    const ns = "amb/prod";
    const clock = clockAt(T0);
    const ctx = { storage: base, namespace: ns, now: clock.now };
    const id = snapshotIdAt("2026-04-04T00:00:00Z");
    let armed = false;
    let lost = false;
    // The create reaches storage and is applied, but the response is lost.
    const lossy: BackupStorageAdapter = {
      ...base,
      put: async (key, file, options) => {
        const applied = await base.put(key, file, options);
        if (armed && !lost && key.includes("/coordination/")) {
          lost = true;
          throw new Error("response lost after the create was applied");
        }
        return applied;
      },
    };
    const holder = await acquireLease({ ...ctx, storage: lossy }, "holder", 60_000);
    armed = true;
    await holder.record({
      type: "reserve",
      snapshotId: id,
      bytes: 1,
      reservedUntil: T0 + 3_600_000,
    });
    await holder.record({
      type: "commit",
      snapshotId: id,
      manifestSha256: "a".repeat(64),
      bytes: 1,
    });
    expect(lost).toBe(true);
    const before = await readState(base, ns);
    expect(before.state.snapshots[id]).toMatchObject({ status: "committed", bytes: 1 });

    // A second writer repeats the commit: it must not create another version.
    await holder.record({
      type: "commit",
      snapshotId: id,
      manifestSha256: "a".repeat(64),
      bytes: 1,
    });
    expect((await readState(base, ns)).state.changeId).toBe(before.state.changeId);
  });

  test("an ambiguous write whose outcome cannot be read raises unknown", async () => {
    const base = createFilesystemStorage(join(dir, "ambiguous-unknown"), "amu/prod");
    const ns = "amu/prod";
    const clock = clockAt(T0);
    let armed = false;
    let broken = false;
    const lossy: BackupStorageAdapter = {
      ...base,
      put: async (key, file, options) => {
        const applied = await base.put(key, file, options);
        if (armed && !broken && key.includes("/coordination/")) {
          broken = true;
          throw new Error("response lost");
        }
        return applied;
      },
      get: async (key, file, options) => {
        if (broken) throw new Error("state unreadable");
        return base.get(key, file, options);
      },
    };
    const holder = await acquireLease(
      { storage: lossy, namespace: ns, now: clock.now },
      "h",
      60_000,
    );
    armed = true;
    const error = await holder
      .record({
        type: "reserve",
        snapshotId: snapshotIdAt("2026-05-05T00:00:00Z"),
        bytes: 1,
        reservedUntil: T0,
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(LeaseError);
    expect((error as LeaseError).code).toBe("unknown");
  });

  test("a holder that crashes after uploading artifacts keeps its landed bytes charged until an operator clears them", async () => {
    const storage = createFilesystemStorage(join(dir, "crash"), "crash/prod");
    const ns = "crash/prod";
    const clock = clockAt(T0);
    const ctx = { storage, namespace: ns, now: clock.now };
    const id = snapshotIdAt("2026-06-06T00:00:00Z");
    const work = await mkdtemp(join(dir, "crash-work-"));
    const artifact = join(work, "database.dump");
    await writeFile(artifact, Buffer.alloc(100, 1));
    const crashed = await acquireLease(ctx, "crashing", 60_000);
    await crashed.record({
      type: "reserve",
      snapshotId: id,
      bytes: 100,
      reservedUntil: T0 + 60_000,
    });
    await storage.put(`${ns}/snapshots/${id}/database.dump`, artifact, { overwrite: false });
    // The holder stops here: no commit, no release, and no manifest to verify the artifact against.

    clock.advance(60_000 + SKEW_MARGIN_MS);
    const during = await listSnapshots(ctx);
    expect(during.completed).toEqual([]);
    expect(during.totalBytes).toBe(100);
    expect(await cleanupIncomplete(ctx)).toEqual([]);
    expect((await readState(storage, ns)).state.snapshots[id]?.status).toBe("reserved");

    clock.advance(DAY);
    expect(await cleanupIncomplete(ctx)).toEqual([]);
    expect((await listSnapshots(ctx)).totalBytes).toBe(100);
  });

  test("after 50 writes the state is one object that is never deleted, and reads return the latest", async () => {
    const storage = createFilesystemStorage(join(dir, "prune-versions"), "pv/prod");
    const ns = "pv/prod";
    const work = await mkdtemp(join(dir, "pv-work-"));
    const id = snapshotIdAt("2026-07-07T00:00:00Z");
    await writeSyntheticSnapshot(storage, work, {
      namespace: ns,
      id,
      createdAt: "2026-07-07T00:00:00.000Z",
      bytes: 10,
    });
    const lease = await acquireLease({ storage, namespace: ns }, "writer", 60_000);
    for (let i = 0; i < 50; i++) {
      await lease.record({ type: "pin", snapshotId: id, pinned: i % 2 === 0 });
    }
    expect(await stateVersions(storage, ns)).toEqual([`${ns}/coordination/state.json`]);
    const latest = await readState(storage, ns);
    expect(latest.state.recent).toHaveLength(16); // 50 writes; history is capped, the object is not
    expect(latest.state.snapshots[id]).toMatchObject({ status: "committed", pinned: false });
    await releaseLease({ storage, namespace: ns }, lease);
  });

  test("pinning an unknown or deleted snapshot is refused", async () => {
    const storage = createFilesystemStorage(join(dir, "pin-unknown"), "pin-unknown/prod");
    await expect(
      pinSnapshot(
        { storage: { ...storage, namespace: "pin-unknown/prod" } },
        snapshotIdAt("2026-03-03T00:00:00Z"),
      ),
    ).rejects.toMatchObject({ code: "not-found" });
  });
});

describe("review regressions: expiry, skew, namespaces", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-review-test-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a holder past its own expiry fails closed even when no takeover has happened", async () => {
    const storage = createFilesystemStorage(join(dir, "own-expiry"), "oe/prod");
    const clock = clockAt(T0);
    const ctx = { storage, namespace: "oe/prod", now: clock.now };
    const lease = await acquireLease(ctx, "a", 1_000);
    await lease.assertHeld();
    clock.advance(1_001);
    await expect(lease.assertHeld()).rejects.toMatchObject({ code: "lost" });
    await expect(
      lease.record({ type: "pin", snapshotId: snapshotIdAt("2026-01-01T00:00:00Z"), pinned: true }),
    ).rejects.toMatchObject({ code: "lost" });
  });

  test("a takeover inside the skew margin is refused; after the margin it succeeds", async () => {
    const storage = createFilesystemStorage(join(dir, "skew"), "skew/prod");
    const clock = clockAt(T0);
    const ctx = { storage, namespace: "skew/prod", now: clock.now };
    await acquireLease(ctx, "a", 1_000);
    clock.advance(1_000 + SKEW_MARGIN_MS - 1);
    await expect(acquireLease(ctx, "b", 60_000)).rejects.toMatchObject({ code: "busy" });
    clock.advance(1);
    await expect(acquireLease(ctx, "b", 60_000)).resolves.toMatchObject({ epoch: 2 });
  });

  test("a nested namespace's state is never read as the parent namespace's state", async () => {
    const storage = createFilesystemStorage(join(dir, "nested"), "acme/state");
    const clock = clockAt(T0);
    await acquireLease(
      { storage, namespace: "acme/state", now: clock.now },
      "nested-owner",
      60_000,
    );
    await expect(
      acquireLease({ storage, namespace: "acme", now: clock.now }, "parent-owner", 60_000),
    ).resolves.toMatchObject({ epoch: 1 });
  });

  test("an invalid namespace is rejected by the lease protocol itself", async () => {
    const storage = createFilesystemStorage(join(dir, "badns"), "badns/test");
    await expect(acquireLease({ storage, namespace: "../escape" }, "x", 1_000)).rejects.toThrow();
  });
});
