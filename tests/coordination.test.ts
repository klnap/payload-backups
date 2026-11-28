import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireLease, LeaseError, releaseLease, withLease } from "../src/core/coordination.js";
import { pruneSnapshots } from "../src/core/snapshots.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

describe("namespace lease", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-lease-test-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const clockAt = (startMs: number) => {
    let current = startMs;
    return {
      now: () => new Date(current),
      advance: (ms: number) => {
        current += ms;
      },
    };
  };

  test("concurrent acquisition yields exactly one winner", async () => {
    const storage = createFilesystemStorage(join(dir, "race"));
    const ctx = { storage, namespace: "race/prod" };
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

  test("an expired lease is taken over, and the stale holder fails its fencing check", async () => {
    const storage = createFilesystemStorage(join(dir, "stale"));
    const clock = clockAt(Date.parse("2026-11-28T00:00:00Z"));
    const ctx = { storage, namespace: "stale/prod", now: clock.now };

    const stale = await acquireLease(ctx, "runner-a", 1_000);
    clock.advance(2_000); // runner-a stalls past its TTL, e.g. a paused process
    const fresh = await acquireLease(ctx, "runner-b", 60_000);

    expect(fresh.epoch).toBe(stale.epoch + 1);
    await expect(stale.assertHeld()).rejects.toMatchObject({ code: "lost" });
    await fresh.assertHeld();
    await releaseLease(ctx, stale); // superseded lease must not release the new one
    await expect(fresh.assertHeld()).resolves.toBeUndefined();
  });

  test("a live lease blocks other owners until it expires or is released", async () => {
    const storage = createFilesystemStorage(join(dir, "live"));
    const clock = clockAt(Date.parse("2026-11-28T00:00:00Z"));
    const ctx = { storage, namespace: "live/prod", now: clock.now };
    const first = await acquireLease(ctx, "a", 60_000);
    await expect(acquireLease(ctx, "b", 60_000)).rejects.toMatchObject({ code: "busy" });
    await releaseLease(ctx, first);
    await expect(first.assertHeld()).rejects.toMatchObject({ code: "lost" });
    const next = await acquireLease(ctx, "b", 60_000);
    expect(next.epoch).toBe(first.epoch + 1);
  });

  test("withLease releases after success and after failure", async () => {
    const storage = createFilesystemStorage(join(dir, "release"));
    const ctx = { storage, namespace: "release/prod" };
    await withLease(ctx, "a", 60_000, async () => "ok");
    await expect(
      withLease(ctx, "b", 60_000, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(withLease(ctx, "c", 60_000, async () => "again")).resolves.toBe("again");
  });

  test("a concurrent prune is refused while another runner holds the namespace", async () => {
    const storage = createFilesystemStorage(join(dir, "prune"));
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
      pruneSnapshots({ storage, namespace: ns, retention: { daily: 0 } }),
    ).rejects.toMatchObject({
      code: "busy",
    });
    await holder.assertHeld();
    await releaseLease({ storage, namespace: ns }, holder);
    // With the lease free, the same prune runs. Only the single snapshot exists, so nothing is removed.
    await expect(
      pruneSnapshots({ storage, namespace: ns, retention: { daily: 0 } }),
    ).resolves.toEqual([]);
  });
});
