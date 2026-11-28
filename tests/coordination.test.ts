import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireLease,
  SKEW_MARGIN_MS,
  LeaseError,
  type LedgerEntry,
  readLedger,
  releaseLease,
  replayLedger,
  withLease,
} from "../src/core/coordination.js";
import { listSnapshots, pinSnapshot, pruneSnapshots } from "../src/core/snapshots.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const T0 = Date.parse("2026-11-28T00:00:00Z");

const clockAt = (startMs: number) => {
  let current = startMs;
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
  };
};

describe("coordination ledger", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-ledger-test-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("twelve concurrent acquisitions yield exactly one winner", async () => {
    const storage = createFilesystemStorage(join(dir, "race"));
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

  test("an expired lease is taken over; the stale holder's next record is inert and fails", async () => {
    const storage = createFilesystemStorage(join(dir, "stale"));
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

  test("a superseded holder's release cannot release the newer holder", async () => {
    const storage = createFilesystemStorage(join(dir, "release-stale"));
    const clock = clockAt(T0);
    const ctx = { storage, namespace: "rs/prod", now: clock.now };
    const stale = await acquireLease(ctx, "a", 1_000);
    clock.advance(2_000 + SKEW_MARGIN_MS);
    const fresh = await acquireLease(ctx, "b", 60_000);
    await releaseLease(ctx, stale);
    await fresh.assertHeld();
    // The newer holder's authority survives the stale release, so a further takeover is still blocked.
    await expect(acquireLease(ctx, "c", 60_000)).rejects.toMatchObject({ code: "busy" });
  });

  test("a live lease blocks other owners until it is released", async () => {
    const storage = createFilesystemStorage(join(dir, "live"));
    const clock = clockAt(T0);
    const ctx = { storage, namespace: "live/prod", now: clock.now };
    const first = await acquireLease(ctx, "a", 60_000);
    await expect(acquireLease(ctx, "b", 60_000)).rejects.toMatchObject({ code: "busy" });
    await releaseLease(ctx, first);
    await expect(first.assertHeld()).rejects.toMatchObject({ code: "lost" });
    const next = await acquireLease(ctx, "b", 60_000);
    expect(next.epoch).toBe(first.epoch + 1);
  });

  test("a takeover before expiry is invalid by ledger rules, even if the taker's entry is written", async () => {
    const storage = createFilesystemStorage(join(dir, "early"));
    const clock = clockAt(T0);
    const ctx = { storage, namespace: "early/prod", now: clock.now };
    await acquireLease(ctx, "a", 60_000);
    // Forge a takeover entry from a runner whose clock is behind the holder's expiry.
    const entries = await readLedger(storage, "early/prod");
    const forged: LedgerEntry = {
      index: (entries.at(-1)?.index ?? 0) + 1,
      epoch: 2,
      type: "takeover",
      owner: "forger",
      token: "x",
      acquiredAt: clock.now().getTime(),
      expiresAt: clock.now().getTime() + 60_000,
    };
    const dirForged = await mkdtemp(join(dir, "f-"));
    const file = join(dirForged, "e.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, JSON.stringify(forged));
    await storage.put(`early/prod/ledger/${String(forged.index).padStart(12, "0")}.json`, file, {
      overwrite: false,
    });
    const state = replayLedger(await readLedger(storage, "early/prod"));
    expect(state.valid.has(forged.index)).toBe(false);
    expect(state.current?.owner).toBe("a");
  });

  test("withLease releases after success and after failure", async () => {
    const storage = createFilesystemStorage(join(dir, "release"));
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
    await expect(
      pruneSnapshots({ storage, namespace: ns, retention: { daily: 0 } }),
    ).resolves.toEqual([]);
  });

  test("a stale delete after takeover cannot remove a published snapshot", async () => {
    const storage = createFilesystemStorage(join(dir, "stale-delete"));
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
    const listing = await listSnapshots({ storage, namespace: ns, now: clock.now });
    expect(listing.completed.map((r) => r.manifest.snapshotId)).toEqual([id]);
  });
});

describe("review regressions: expiry, skew, namespaces, pins", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-review-test-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a holder past its own expiry fails closed even when no takeover has happened", async () => {
    const storage = createFilesystemStorage(join(dir, "own-expiry"));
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
    const storage = createFilesystemStorage(join(dir, "skew"));
    const clock = clockAt(T0);
    const ctx = { storage, namespace: "skew/prod", now: clock.now };
    await acquireLease(ctx, "a", 1_000);
    clock.advance(1_000 + SKEW_MARGIN_MS - 1);
    await expect(acquireLease(ctx, "b", 60_000)).rejects.toMatchObject({ code: "busy" });
    clock.advance(1);
    await expect(acquireLease(ctx, "b", 60_000)).resolves.toMatchObject({ epoch: 2 });
  });

  test("a nested namespace's ledger is never read as the parent namespace's ledger", async () => {
    const storage = createFilesystemStorage(join(dir, "nested"));
    const clock = clockAt(T0);
    await acquireLease(
      { storage, namespace: "acme/ledger", now: clock.now },
      "nested-owner",
      60_000,
    );
    await expect(
      acquireLease({ storage, namespace: "acme", now: clock.now }, "parent-owner", 60_000),
    ).resolves.toMatchObject({ epoch: 1 });
  });

  test("an invalid namespace is rejected by the lease protocol itself", async () => {
    const storage = createFilesystemStorage(join(dir, "badns"));
    await expect(acquireLease({ storage, namespace: "../escape" }, "x", 1_000)).rejects.toThrow();
  });

  test("pinning an unknown or deleted snapshot is refused", async () => {
    const storage = createFilesystemStorage(join(dir, "pin-unknown"));
    await expect(
      pinSnapshot({ storage, namespace: "pu/prod" }, snapshotIdAt("2026-03-03T00:00:00Z")),
    ).rejects.toMatchObject({ code: "not-found" });
  });
});
