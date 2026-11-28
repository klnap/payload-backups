import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import {
  acquireLease,
  LeaseError,
  releaseLease,
  SKEW_MARGIN_MS,
} from "../src/core/coordination.js";
import {
  cleanupIncomplete,
  createSnapshot,
  listSnapshots,
  pruneSnapshots,
  type SnapshotContext,
  verifySnapshot,
} from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const suite = ADMIN_URL ? describe : describe.skip;

const psql = (url: string, sql: string) =>
  run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql], {
    env: { ...process.env, ...libpqEnvironment(url) },
  });

/**
 * Storage that lets a rival take the namespace at a chosen write. The rival writes through the
 * unwrapped storage, exactly as a second process would. `stage` is the object-key suffix of the
 * write that triggers the takeover; the triggering write itself then proceeds.
 */
const injectTakeover = (
  base: BackupStorageAdapter,
  ns: string,
  clock: { advance(ms: number): void; now(): Date },
  stage: string,
) => {
  let injected = false;
  const storage: BackupStorageAdapter = {
    name: `takeover-before-${stage}`,
    put: async (key, file, options) => {
      if (key.endsWith(stage) && !injected) {
        injected = true;
        clock.advance(1_000 + SKEW_MARGIN_MS); // TTL 1 s, plus the takeover skew margin
        await acquireLease(
          { storage: base, namespace: ns, now: clock.now },
          "rival-runner",
          60_000,
        );
      }
      return base.put(key, file, options);
    },
    get: base.get,
    stat: base.stat,
    list: base.list,
    delete: base.delete,
  };
  return { storage, wasInjected: () => injected };
};

suite("fencing under injected takeover (real PostgreSQL)", () => {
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

  const stages = ["/manifest.json", "/database.dump"] as const;
  for (const stage of stages) {
    test(`takeover before the write at ${stage} makes the stale runner's backup unpublished`, async () => {
      const base = createFilesystemStorage(join(dir, `fence-${stage.replace(/\W/g, "")}`));
      const ns = "fence/prod";
      let clockMs = Date.parse("2026-11-28T02:00:00Z");
      const clock = {
        now: () => new Date(clockMs),
        advance: (ms: number) => {
          clockMs += ms;
        },
      };
      const { storage, wasInjected } = injectTakeover(base, ns, clock, stage);

      const ctx: SnapshotContext = { storage, namespace: ns, now: clock.now, leaseTtlMs: 1_000 };
      const outcome = await createSnapshot(ctx, { connectionString: source }).then(
        () => "published",
        (error: unknown) => error,
      );
      expect(wasInjected()).toBe(true);
      expect(outcome).toBeInstanceOf(LeaseError);
      expect((outcome as LeaseError).code).toBe("lost");

      // Ledger rule: no commit entry from the stale epoch is valid, so nothing is advertised.
      const listing = await listSnapshots({ storage: base, namespace: ns, now: clock.now });
      expect(listing.completed).toEqual([]);
      // The stale bytes stay counted while their reservation window is open.
      expect(listing.totalBytes).toBeGreaterThan(0);
    });
  }

  test("a published snapshot survives a later stale holder's prune", async () => {
    const base = createFilesystemStorage(join(dir, "publish-then-stale"));
    const ns = "pts/prod";
    let clockMs = Date.parse("2026-11-28T06:00:00Z");
    const clock = {
      now: () => new Date(clockMs),
      advance: (ms: number) => {
        clockMs += ms;
      },
    };
    const ctx: SnapshotContext = {
      storage: base,
      namespace: ns,
      now: clock.now,
      leaseTtlMs: 1_000,
    };
    const manifest = await createSnapshot(ctx, { connectionString: source });

    const stalePrune = await acquireLease(
      { storage: base, namespace: ns, now: clock.now },
      "stale-prune",
      1_000,
    );
    clock.advance(2_000 + SKEW_MARGIN_MS);
    await acquireLease({ storage: base, namespace: ns, now: clock.now }, "rival", 60_000);
    await expect(
      stalePrune.record({ type: "delete", snapshotId: manifest.snapshotId }),
    ).rejects.toMatchObject({
      code: "lost",
    });

    await expect(
      verifySnapshot({ storage: base, namespace: ns, now: clock.now }, manifest.snapshotId),
    ).resolves.toMatchObject({
      snapshotId: manifest.snapshotId,
    });
    await expect(
      pruneSnapshots({ storage: base, namespace: ns, now: clock.now }),
    ).rejects.toMatchObject({ code: "busy" });
    await releaseLease({ storage: base, namespace: ns, now: clock.now }, stalePrune);
  });

  test("an ambiguous upload failure keeps its reservation until the upload window closes", async () => {
    const base = createFilesystemStorage(join(dir, "reserved"));
    const ns = "res/prod";
    let clockMs = Date.parse("2026-11-28T08:00:00Z");
    const clock = {
      now: () => new Date(clockMs),
      advance: (ms: number) => {
        clockMs += ms;
      },
    };
    // Artifact write fails without writing anything (ambiguous from the holder's point of view).
    const failing: BackupStorageAdapter = {
      ...base,
      name: "fail-artifact",
      put: async (key, file, options) => {
        if (key.endsWith("/database.dump")) throw new Error("simulated network failure");
        return base.put(key, file, options);
      },
    };
    const ctx: SnapshotContext = {
      storage: failing,
      namespace: ns,
      now: clock.now,
      leaseTtlMs: 60_000,
      uploadDeadlineMs: 60_000,
      maxBytes: 10_000_000,
    };
    await expect(createSnapshot(ctx, { connectionString: source })).rejects.toThrow(
      "simulated network failure",
    );

    const during = await listSnapshots({ storage: base, namespace: ns, now: clock.now });
    expect(during.completed).toEqual([]);
    expect(during.reservedBytes).toBeGreaterThan(0);
    clock.advance(120_000); // past the upload window: nothing is in flight any more
    const after = await listSnapshots({ storage: base, namespace: ns, now: clock.now });
    expect(after.reservedBytes).toBe(0);
  });
});

suite("review regressions: upload window and ledger read faults (real PostgreSQL)", () => {
  let dir: string;
  let source: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-review-"));
    const admin = new URL(ADMIN_URL!);
    admin.pathname = "/pb_fence_src";
    source = admin.toString();
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("an artifact transfer that finishes after its window cannot land in storage", async () => {
    const base = createFilesystemStorage(join(dir, "late-upload"));
    const ns = "late/prod";
    const slow: BackupStorageAdapter = {
      ...base,
      name: "slow-artifact",
      put: async (key, file, options) => {
        if (key.endsWith("/database.dump")) {
          await new Promise((resolve) => setTimeout(resolve, 800)); // transfer outlives the 200 ms window
        }
        return base.put(key, file, options);
      },
    };
    const ctx: SnapshotContext = { storage: slow, namespace: ns, uploadDeadlineMs: 200 };
    await expect(createSnapshot(ctx, { connectionString: source })).rejects.toBeDefined();
    const landed = [];
    for await (const object of base.list(`${ns}/snapshots/`)) {
      if (object.key.endsWith("/database.dump")) landed.push(object.key);
    }
    expect(landed).toEqual([]);
  });

  test("a failed read after a successful commit append does not report the commit as failed", async () => {
    const base = createFilesystemStorage(join(dir, "read-fault"));
    const ns = "rf/prod";
    let armed = false;
    let manifestSeen = false;
    let injected = false;
    const flaky: BackupStorageAdapter = {
      name: "flaky-list",
      put: async (key, file, options) => {
        if (key.endsWith("/manifest.json")) manifestSeen = true;
        else if (manifestSeen && key.includes("/ledger/") && !injected) armed = true;
        return base.put(key, file, options);
      },
      get: base.get,
      stat: base.stat,
      delete: base.delete,
      list: (prefix) => {
        if (armed && !injected) {
          injected = true;
          throw new Error("transient read failure");
        }
        return base.list(prefix);
      },
    };
    const ctx: SnapshotContext = { storage: flaky, namespace: ns };
    await expect(createSnapshot(ctx, { connectionString: source })).resolves.toMatchObject({});
    expect(injected).toBe(true);
    expect((await listSnapshots({ storage: base, namespace: ns })).completed).toHaveLength(1);
  });
});

suite("round 2 regressions: ambiguous uploads and budget windows (real PostgreSQL)", () => {
  let dir: string;
  let source: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-r2-"));
    const admin = new URL(ADMIN_URL!);
    admin.pathname = "/pb_r2_src";
    source = admin.toString();
    await psql(ADMIN_URL!, 'drop database if exists "pb_r2_src" with (force)');
    await psql(ADMIN_URL!, 'create database "pb_r2_src"');
    await psql(
      source,
      "create table t (id serial primary key, v text); insert into t (v) values ('y');",
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const mutable = (startMs: number) => {
    let t = startMs;
    return {
      now: () => new Date(t),
      advance: (ms: number) => {
        t += ms;
      },
    };
  };

  const landedArtifacts = async (storage: BackupStorageAdapter, ns: string) => {
    const keys: { key: string; size: number }[] = [];
    for await (const object of storage.list(`${ns}/snapshots/`)) {
      if (object.key.endsWith("/database.dump")) keys.push({ key: object.key, size: object.size });
    }
    return keys;
  };

  test("an unknown outcome after the commit append is confirmed in the ledger, not retried blindly", async () => {
    const base = createFilesystemStorage(join(dir, "unknown-commit"));
    const ns = "uc/prod";
    let manifestSeen = false;
    let armed = false;
    let failures = 0;
    const flaky: BackupStorageAdapter = {
      name: "three-failed-reads",
      put: async (key, file, options) => {
        if (key.endsWith("/manifest.json")) manifestSeen = true;
        else if (manifestSeen && key.includes("/ledger/") && !armed) armed = true;
        return base.put(key, file, options);
      },
      get: base.get,
      stat: base.stat,
      delete: base.delete,
      list: (prefix) => {
        if (armed && failures < 3) {
          failures += 1;
          throw new Error("transient read failure");
        }
        return base.list(prefix);
      },
    };
    await expect(
      createSnapshot({ storage: flaky, namespace: ns }, { connectionString: source }),
    ).resolves.toBeDefined();
    expect(failures).toBe(3); // record exhausted its retries; confirmation then read the ledger
    expect((await listSnapshots({ storage: base, namespace: ns })).completed).toHaveLength(1);
  });

  test("a reservation is charged until the same instant cleanup may abort it", async () => {
    const base = createFilesystemStorage(join(dir, "window"));
    const ns = "win/prod";
    const clock = mutable(Date.parse("2026-11-28T10:00:00Z"));
    const ambiguous: BackupStorageAdapter = {
      ...base,
      name: "fail-artifact",
      put: async (key, file, options) => {
        if (key.endsWith("/database.dump")) throw new Error("timeout");
        return base.put(key, file, options);
      },
    };
    const ctx = {
      storage: ambiguous,
      namespace: ns,
      now: clock.now,
      uploadDeadlineMs: 60_000,
      leaseTtlMs: 60_000_000,
    };
    await expect(createSnapshot(ctx, { connectionString: source })).rejects.toBeDefined();
    const SKEW = 60_000;
    clock.advance(60_000 + SKEW - 1);
    expect(
      (await listSnapshots({ storage: base, namespace: ns, now: clock.now })).reservedBytes,
    ).toBeGreaterThan(0);
    clock.advance(1);
    expect(
      (await listSnapshots({ storage: base, namespace: ns, now: clock.now })).reservedBytes,
    ).toBe(0);
  });

  test("cleanup never deletes an orphan under an open reservation, even when it is older than 24 hours", async () => {
    const base = createFilesystemStorage(join(dir, "open-window"));
    const ns = "ow/prod";
    const clock = mutable(Date.parse("2026-11-28T12:00:00Z"));
    const landThenFail: BackupStorageAdapter = {
      ...base,
      name: "land-then-timeout",
      put: async (key, file, options) => {
        if (key.endsWith("/database.dump")) {
          await base.put(key, file, options); // bytes land
          throw new Error("timeout after landing"); // holder never learns the outcome
        }
        return base.put(key, file, options);
      },
    };
    const twoDays = 48 * 60 * 60 * 1000;
    const ctx = {
      storage: landThenFail,
      namespace: ns,
      now: clock.now,
      uploadDeadlineMs: twoDays,
      leaseTtlMs: 365 * 24 * 60 * 60 * 1000,
    };
    await expect(createSnapshot(ctx, { connectionString: source })).rejects.toBeDefined();
    expect((await landedArtifacts(base, ns)).length).toBe(1);

    clock.advance(25 * 60 * 60 * 1000);
    const cleaner = { storage: base, namespace: ns, now: clock.now, leaseTtlMs: 60_000 };
    expect(await cleanupIncomplete(cleaner)).toEqual([]);
    expect((await landedArtifacts(base, ns)).length).toBe(1);

    clock.advance(twoDays); // window and margin closed
    expect(await cleanupIncomplete(cleaner)).toHaveLength(1);
    expect(await landedArtifacts(base, ns)).toEqual([]);
  });

  test("the adversarial case: an ambiguous upload lands after takeover and reservation expiry", async () => {
    const base = createFilesystemStorage(join(dir, "adversarial"));
    const ns = "adv/prod";
    const clock = mutable(Date.parse("2026-11-28T14:00:00Z"));
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let artifactPending = false;
    // Non-compliant adapter: it ignores `signal`, so the transfer completes after the window.
    const lateAdapter: BackupStorageAdapter = {
      ...base,
      name: "signal-ignoring",
      put: async (key, file) => {
        if (key.endsWith("/database.dump")) {
          artifactPending = true;
          await gate;
          return base.put(key, file, { overwrite: false });
        }
        return base.put(key, file, { overwrite: false });
      },
    };
    const holderCtx = {
      storage: lateAdapter,
      namespace: ns,
      now: clock.now,
      uploadDeadlineMs: 60_000,
      leaseTtlMs: 1_000,
    };
    const holder = createSnapshot(holderCtx, { connectionString: source }).then(
      () => "published",
      (error: unknown) => error,
    );

    // Wait until the reservation is recorded and the artifact transfer is in flight.
    for (let i = 0; i < 400 && !artifactPending; i++) await new Promise((r) => setTimeout(r, 25));
    expect(artifactPending).toBe(true);
    const inFlight = await listSnapshots({ storage: base, namespace: ns, now: clock.now });
    expect(inFlight.reservedBytes).toBeGreaterThan(0);

    // Takeover after lease expiry plus margin; the reservation window has closed.
    clock.advance(1_000 + 60_000 + 60_000 + 1);
    const rival = await acquireLease(
      { storage: base, namespace: ns, now: clock.now },
      "rival",
      60_000_000,
    );
    expect(rival.epoch).toBe(2);
    await releaseLease({ storage: base, namespace: ns, now: clock.now }, rival);
    expect(
      await cleanupIncomplete({ storage: base, namespace: ns, now: clock.now, leaseTtlMs: 60_000 }),
    ).toEqual([]);

    release(); // the ambiguous transfer now lands
    const outcome = await holder;
    expect(outcome).toBeInstanceOf(LeaseError);
    expect((outcome as LeaseError).code).toBe("lost");

    // Stale holder published nothing. Its bytes are physical, hence charged, and nothing is advertised.
    const after = await listSnapshots({ storage: base, namespace: ns, now: clock.now });
    expect(after.completed).toEqual([]);
    const landed = await landedArtifacts(base, ns);
    expect(landed).toHaveLength(1);
    expect(after.totalBytes).toBe(landed[0]!.size);
    expect(after.reservedBytes).toBe(0);
    await releaseLease({ storage: base, namespace: ns, now: clock.now }, rival);
  });

  test("a child namespace's snapshot objects are not charged to the parent budget", async () => {
    const base = createFilesystemStorage(join(dir, "nested-bytes"));
    const work = await mkdtemp(join(dir, "nb-"));
    await writeSyntheticSnapshot(base, work, {
      namespace: "par/snapshots",
      id: snapshotIdAt("2026-05-05T00:00:00Z", "0000000c"),
      createdAt: "2026-05-05T00:00:00.000Z",
      bytes: 4_000,
    });
    const parent = await listSnapshots({ storage: base, namespace: "par" });
    expect(parent.totalBytes).toBe(0);
    expect(
      (await listSnapshots({ storage: base, namespace: "par/snapshots" })).completed,
    ).toHaveLength(1);
  });
});
