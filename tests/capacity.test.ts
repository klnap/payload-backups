import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { planAdaptiveReduction, reductionRankOf, reserveBytesFor } from "../src/core/capacity.js";
import { acquireLease, readState, SKEW_MARGIN_MS, withLease } from "../src/core/coordination.js";
import {
  admitReservation,
  listSnapshots,
  pruneSnapshots,
  reserveAfterCommit,
  type SnapshotContext,
} from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const SNAPSHOT_BYTES = 350_000; // 350 kB stands in for 350 MB. All ratios are preserved.

describe("reserve heuristic", () => {
  test("reserve is 150% of the largest of the last seven successful sizes", () => {
    expect(reserveBytesFor([350_000, 350_000])).toBe(525_000);
    expect(reserveBytesFor([350_000, 350_000, 700_000])).toBe(1_050_000);
    // Only the newest seven count: the eighth-newest oversized snapshot is ignored.
    expect(reserveBytesFor([1, 1, 1, 1, 1, 1, 1, 9_000_000])).toBe(2);
    expect(reserveBytesFor([])).toBe(0);
  });

  test("rounds up with integer arithmetic", () => {
    expect(reserveBytesFor([3])).toBe(5);
  });
});

describe("adaptive reduction planning", () => {
  test("removes lowest rank first, oldest first, and stops once the target fits", () => {
    const plan = planAdaptiveReduction({
      budgetBytes: 1_000,
      usedBytes: 900,
      requiredBytes: 300,
      candidates: [
        { id: "d-old", rank: 3, createdAt: 1, storedBytes: 100 },
        { id: "m-new", rank: 1, createdAt: 9, storedBytes: 100 },
        { id: "m-old", rank: 1, createdAt: 2, storedBytes: 100 },
        { id: "w", rank: 2, createdAt: 3, storedBytes: 100 },
      ],
    });
    expect(plan.delete).toEqual(["m-old", "m-new"]);
    expect(plan.projectedUsedBytes).toBe(700);
    expect(plan.satisfied).toBe(true);
  });

  test("reports unsatisfied when every candidate is insufficient", () => {
    const plan = planAdaptiveReduction({
      budgetBytes: 100,
      usedBytes: 500,
      requiredBytes: 50,
      candidates: [{ id: "x", rank: 1, createdAt: 1, storedBytes: 100 }],
    });
    expect(plan.satisfied).toBe(false);
    expect(plan.delete).toEqual(["x"]);
  });

  test("pinned, recent, and unranked snapshots are never reducible", () => {
    expect(reductionRankOf(["monthly"], true)).toBeUndefined();
    expect(reductionRankOf(["recent", "daily"], false)).toBeUndefined();
    expect(reductionRankOf(["pinned"], false)).toBeUndefined();
    expect(reductionRankOf(["monthly"], false)).toBe(1);
    expect(reductionRankOf(["weekly", "monthly"], false)).toBe(2);
    expect(reductionRankOf(["daily", "weekly"], false)).toBe(3);
  });
});

describe("post-commit reduction on real storage", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-capacity-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** 14 daily snapshots in the last two weeks plus 8 older weekly ones: 22 retained by default GFS. */
  const seedTwentyTwo = async (
    storage: ReturnType<typeof createFilesystemStorage>,
    ns: string,
    work: string,
  ) => {
    const weekly = [
      "2026-09-07",
      "2026-09-14",
      "2026-09-21",
      "2026-09-28",
      "2026-10-05",
      "2026-10-12",
      "2026-10-19",
      "2026-10-26",
    ];
    const daily = Array.from(
      { length: 14 },
      (_, i) => `2026-11-${String(15 + i).padStart(2, "0")}`,
    );
    for (const day of [...weekly, ...daily]) {
      const createdAt = `${day}T02:00:00.000Z`;
      await writeSyntheticSnapshot(storage, work, {
        namespace: ns,
        id: snapshotIdFor(day),
        createdAt,
        bytes: SNAPSHOT_BYTES,
      });
    }
  };

  test("seeded 22-snapshot history: retention keeps 19, and a 7.0 MB-scaled budget repairs the reserve by removing the oldest weekly-tier snapshot", async () => {
    const storage = createFilesystemStorage(join(dir, "seeded"), "cap/seeded");
    const work = await mkdtemp(join(dir, "w-"));
    const ns = "cap/seeded";
    await seedTwentyTwo(storage, ns, work);
    const ctx: SnapshotContext = { storage: { ...storage, namespace: ns }, maxBytes: 7_000_000 };

    // createSnapshot runs retention before reserve reduction; mirror that order here.
    const pruned = await pruneSnapshots(ctx);
    expect(pruned.sort()).toEqual(
      ["2026-09-07", "2026-09-14", "2026-09-21"].map((d) => snapshotIdFor(d)).sort(),
    );
    const before = await listSnapshots(ctx);
    expect(before.completed).toHaveLength(19);

    const report = await withLease({ storage, namespace: ns }, "test", 60_000, (lease) =>
      reserveAfterCommit(ctx, lease),
    );
    expect(report?.reserveBytes).toBe(525_000);
    expect(report?.reserveSatisfied).toBe(true);
    expect(report?.reducedSnapshots).toEqual([snapshotIdFor("2026-09-28")]);

    const after = await listSnapshots(ctx);
    expect(after.completed).toHaveLength(18);
    expect(after.totalBytes + 525_000).toBeLessThanOrEqual(7_000_000 + 1_000);
  });

  test("steady daily history: a shortfall is repaired from the lowest rank, never from recent or pinned snapshots", async () => {
    const storage = createFilesystemStorage(join(dir, "steady"), "cap/steady");
    const work = await mkdtemp(join(dir, "w-"));
    const ns = "cap/steady";
    const day = 86_400_000;
    const start = Date.parse("2026-03-01T02:00:00.000Z");
    for (let i = 0; i < 200; i++) {
      const createdAt = new Date(start + i * day).toISOString().replace(/\.\d{3}Z$/, ".000Z");
      await writeSyntheticSnapshot(storage, work, {
        namespace: ns,
        id: snapshotIdAt(createdAt, (i + 1).toString(16).padStart(8, "0")),
        createdAt,
        bytes: SNAPSHOT_BYTES,
        pinned: i === 10,
      });
    }
    const pinnedId = snapshotIdAt(
      new Date(start + 10 * day).toISOString().replace(/\.\d{3}Z$/, ".000Z"),
      "0000000b",
    );
    const withoutBudget: SnapshotContext = { storage: { ...storage, namespace: ns } };
    await pruneSnapshots(withoutBudget);
    const retained = (await listSnapshots(withoutBudget)).completed.length;
    expect(retained).toBeGreaterThan(14);

    const budget = retained * SNAPSHOT_BYTES + 100_000; // 525 kB reserve cannot fit without removal
    const ctx: SnapshotContext = { storage: { ...storage, namespace: ns }, maxBytes: budget };
    const report = await withLease({ storage, namespace: ns }, "test", 60_000, (lease) =>
      reserveAfterCommit(ctx, lease),
    );
    expect(report?.reducedSnapshots.length).toBeGreaterThan(0);
    expect(report?.reducedSnapshots).not.toContain(pinnedId);
    const after = await listSnapshots(ctx);
    const survivors = new Set(after.completed.map((r) => r.manifest.snapshotId));
    expect(survivors.has(pinnedId)).toBe(true);
    // The three newest completed snapshots are always protected.
    const newestThree = (await listSnapshots(withoutBudget)).completed.slice(0, 3);
    for (const record of newestThree) expect(survivors.has(record.manifest.snapshotId)).toBe(true);
    if (report?.reserveSatisfied) {
      expect(after.totalBytes + 525_000).toBeLessThanOrEqual(budget + 1_000);
    }
  });

  test("a reserve that cannot be reached is reported, not forced, and protected history survives", async () => {
    const storage = createFilesystemStorage(join(dir, "tiny"), "cap/tiny");
    const work = await mkdtemp(join(dir, "w-"));
    const ns = "cap/tiny";
    await writeSyntheticSnapshot(storage, work, {
      namespace: ns,
      id: snapshotIdAt("2026-11-26T02:00:00.000Z", "aaaaaaa1"),
      createdAt: "2026-11-26T02:00:00.000Z",
      bytes: SNAPSHOT_BYTES,
    });
    await writeSyntheticSnapshot(storage, work, {
      namespace: ns,
      id: snapshotIdAt("2026-11-27T02:00:00.000Z", "aaaaaaa2"),
      createdAt: "2026-11-27T02:00:00.000Z",
      bytes: SNAPSHOT_BYTES,
    });
    const ctx: SnapshotContext = { storage: { ...storage, namespace: ns }, maxBytes: 600_000 };
    const report = await withLease({ storage, namespace: ns }, "test", 60_000, (lease) =>
      reserveAfterCommit(ctx, lease),
    );
    expect(report?.reserveSatisfied).toBe(false);
    expect(report?.reducedSnapshots).toEqual([]);
    expect((await listSnapshots(ctx)).completed).toHaveLength(2);
  });

  test("randomized invariants: pins, the newest three, and the budget hold across generated histories", async () => {
    let seed = 42;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let run = 0; run < 12; run++) {
      const storage = createFilesystemStorage(join(dir, `prop-${run}`), `prop/run${run}`);
      const work = await mkdtemp(join(dir, "pw-"));
      const ns = `prop/run${run}`;
      const count = 6 + Math.floor(random() * 14);
      const pinnedIds = new Set<string>();
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const day = new Date(Date.UTC(2026, 6, 1) + Math.floor(random() * 150) * 86_400_000);
        const createdAt = day.toISOString().replace(/\.\d{3}Z$/, ".000Z");
        const id = snapshotIdAt(createdAt, `${i.toString(16).padStart(8, "0")}`);
        const pinned = random() < 0.2;
        if (pinned) pinnedIds.add(id);
        ids.push(id);
        await writeSyntheticSnapshot(storage, work, {
          namespace: ns,
          id,
          createdAt,
          bytes: 1_000 + Math.floor(random() * 50_000),
          pinned,
        });
      }
      const listing = await listSnapshots({ storage: { ...storage, namespace: ns } });
      const budget = Math.floor(listing.totalBytes * (0.5 + random() * 0.6));
      const ctx: SnapshotContext = { storage: { ...storage, namespace: ns }, maxBytes: budget };
      const newestThree = listing.completed.slice(0, 3).map((r) => r.manifest.snapshotId);

      const report = await withLease({ storage, namespace: ns }, "test", 60_000, (lease) =>
        reserveAfterCommit(ctx, lease),
      );
      const after = await listSnapshots(ctx);
      const survivors = new Set(after.completed.map((r) => r.manifest.snapshotId));
      for (const id of pinnedIds) expect(survivors.has(id)).toBe(true);
      for (const id of newestThree) expect(survivors.has(id)).toBe(true);
      // Exactly the reported snapshots were removed; every other snapshot's bytes are unchanged.
      const storedBefore = new Map(
        listing.completed.map((r) => [r.manifest.snapshotId, r.storedBytes]),
      );
      const expectedSurvivors = listing.completed
        .map((r) => r.manifest.snapshotId)
        .filter((id) => !(report?.reducedSnapshots ?? []).includes(id));
      expect([...survivors].sort()).toEqual(expectedSurvivors.sort());
      for (const record of after.completed) {
        expect(record.storedBytes).toBe(storedBefore.get(record.manifest.snapshotId) ?? -1);
      }
      if (report?.reserveSatisfied) {
        // Slack covers the lease release marker written after the plan was measured (a few hundred bytes).
        expect(after.totalBytes + report.reserveBytes).toBeLessThanOrEqual(budget + 1_000);
      }
    }
  });
});

const snapshotIdFor = (day: string) =>
  snapshotIdAt(`${day}T02:00:00.000Z`, day.replaceAll("-", ""));

/**
 * Adversarial budget case. Holder A reserves, starts an upload, and stalls past its upload deadline
 * and its lease. The adapter ignores the abort signal, so A's bytes land after B's admission.
 *
 * Bound proven by the protocol: an upload cannot start after `reservedUntil` (guard), and a compliant
 * adapter cannot land after the signal aborts at `reservedUntil`. A late landing is therefore bounded
 * by one artifact, and it is uncharged only after `reservedUntil + SKEW_MARGIN_MS`. So the physical
 * total can exceed `maxBytes` by at most the late artifact's size, and never by more.
 */
describe("adversarial budget: stalled upload lands after takeover and reservation expiry", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-adversarial-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("A cannot publish or delete; landed bytes are counted by B; the overage is at most A's late artifact", async () => {
    const base = createFilesystemStorage(join(dir, "adversarial"), "adv/prod");
    const ns = "adv/prod";
    const work = await mkdtemp(join(dir, "w-"));
    const start = Date.parse("2026-11-28T14:00:00Z");
    let current = start;
    const now = () => new Date(current);
    const BUDGET = 1_000_000;
    const MANIFEST_RESERVE = 64 * 1024;
    const UPLOAD_DEADLINE = 60_000;
    const A_ARTIFACT = 500_000;
    const B_ARTIFACT = 600_000;
    const idA = snapshotIdAt("2026-11-28T14:00:00Z", "0000000a");
    const idB = snapshotIdAt("2026-11-28T14:00:00Z", "0000000b");
    const ctx = { storage: base, namespace: ns, maxBytes: BUDGET, now };

    // Holder A: admitted reservation, then the artifact transfer starts and stalls behind a gate.
    const leaseA = await acquireLease({ storage: base, namespace: ns, now }, "holder-a", 1_000);
    const reservedUntilA = start + UPLOAD_DEADLINE;
    const bytesA = A_ARTIFACT + MANIFEST_RESERVE;
    await leaseA.record(
      { type: "reserve", snapshotId: idA, bytes: bytesA, reservedUntil: reservedUntilA },
      admitReservation(ctx, bytesA),
    );
    const artifactA = join(work, "a.dump");
    await writeFile(artifactA, Buffer.alloc(A_ARTIFACT, 1));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Non-compliant adapter: the transfer ignores its signal and lands once the gate opens.
    const ignoringSignal: BackupStorageAdapter = {
      ...base,
      name: "signal-ignoring",
      put: async (key, file, options) => {
        await gate;
        return base.put(key, file, { overwrite: false, signal: options.signal });
      },
    };
    const transferA = ignoringSignal.put(`${ns}/snapshots/${idA}/database.dump`, artifactA, {
      overwrite: false,
    });

    // A stalls past its upload deadline and its lease. B takes over, but A's reservation stays charged until it is
    // resolved, not until its deadline: A's transfer may still land. B's admission is therefore refused.
    current = start + 120_000;
    expect(current).toBeGreaterThanOrEqual(reservedUntilA + SKEW_MARGIN_MS);
    const leaseB = await acquireLease({ storage: base, namespace: ns, now }, "holder-b", 60_000);
    const bytesB = B_ARTIFACT + MANIFEST_RESERVE;
    await expect(
      leaseB.record(
        {
          type: "reserve",
          snapshotId: idB,
          bytes: bytesB,
          reservedUntil: current + UPLOAD_DEADLINE,
        },
        admitReservation(ctx, bytesB),
      ),
    ).rejects.toMatchObject({ code: "capacity-exceeded" });
    expect((await listSnapshots({ storage: { ...base, namespace: ns }, now })).reservedBytes).toBe(
      bytesA,
    );

    // A's bytes land now, after A's reservation passed its deadline.
    release();
    await transferA;
    await expect(leaseA.assertHeld()).rejects.toMatchObject({ code: "lost" });
    await expect(
      leaseA.record({
        type: "commit",
        snapshotId: idA,
        manifestSha256: "b".repeat(64),
        bytes: A_ARTIFACT,
      }),
    ).rejects.toMatchObject({ code: "lost" });
    await expect(leaseA.record({ type: "delete", snapshotId: idB })).rejects.toMatchObject({
      code: "lost",
    });
    expect((await listSnapshots({ storage: { ...base, namespace: ns }, now })).completed).toEqual(
      [],
    );

    // Landed bytes plus A's remaining charge stay within the budget; B's next admission still refuses.
    const landed = await listSnapshots({ storage: { ...base, namespace: ns }, now });
    expect(landed.totalBytes).toBe(bytesA);
    expect(landed.totalBytes).toBeLessThanOrEqual(BUDGET);
    const { state } = await readState(base, ns);
    await expect(admitReservation(ctx, bytesB)(state)).rejects.toMatchObject({
      code: "capacity-exceeded",
    });

    // Physical total after the landing, against the budget. Overage is bounded by A's artifact.
    let physical = 0;
    for await (const object of base.list(`${ns}/snapshots/`)) physical += object.size;
    expect(physical).toBe(A_ARTIFACT);
    const overage = Math.max(0, physical - BUDGET);
    expect(overage).toBe(0);
    expect(overage).toBeLessThanOrEqual(A_ARTIFACT);
  });
});
