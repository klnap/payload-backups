import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireLease,
  type Lease,
  LeaseError,
  type NamespaceState,
  readState,
  releaseLease,
  SKEW_MARGIN_MS,
} from "../src/core/coordination.js";
import {
  admitReservation,
  cleanupIncomplete,
  listSnapshots,
  reserveSnapshot,
} from "../src/core/snapshots.js";
import { type BackupStorageAdapter, BackupStorageError } from "../src/core/storage.js";
import {
  createModelRoot,
  draftOf,
  FileR2Model,
  ctxOf as fileCtxOf,
  protocolStorage,
  r2Adapter,
  type SdkHooks,
} from "./r2-support.js";

const testSnapshotId = (n: number) =>
  `2026-11-28T00-00-${String(n).padStart(2, "0")}Z_${n.toString(16).padStart(8, "0")}`;

/**
 * Model-based simulator of the documented Cloudflare R2 semantics, used as a `BackupStorageAdapter`.
 * It proves the protocol against that documented model. It does not prove behavior of live R2.
 *
 * Modeled rules (https://developers.cloudflare.com/r2/reference/consistency/ and
 * https://developers.cloudflare.com/r2/api/s3/conditional-operations/):
 * - A conditional PutObject (If-None-Match: * or If-Match) is evaluated atomically against the
 *   committed object at the moment it commits.
 * - A response can be lost after the write committed: the client sees an error.
 * - A request the client abandoned (timeout, cancellation, suspended process) can still commit after
 *   an arbitrary delay. Its condition is then evaluated against the state at that later time.
 * - Reads and listings reflect every commit that happened before they are served.
 *
 * Interleavings come from a seeded scheduler. Every commit, response and read is a virtual-time
 * event; the seed orders events with equal times and draws the faults. One seed is one schedule.
 */

type Mode = "ok" | "lost" | "abandon";
export type Forced = { mode: Mode; commitDelay: number; respondDelay: number };
type Obj = { body: string; etag: string };
type Event = { at: number; order: number; run: () => void };
type Outcome = { ok: true; etag: string } | { ok: false; code: "exists" | "changed" };

const etagOf = (body: string) => `"${createHash("sha256").update(body).digest("hex")}"`;

const mulberry32 = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** One loop turn. Client local file I/O (temp files) completes within the quiet turns before each step. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const QUIET_TURNS = 200;

export class R2Model {
  readonly objects = new Map<string, Obj>();
  /** Every committed object body, in commit order. */
  readonly commits: string[] = [];
  private inFlight = 0;
  /** Virtual-time events processed, summed over the run. Reported as the schedule size. */
  events = 0;
  /** Set to force the fate of the next write only. */
  forced: Forced | undefined;
  readonly clockMs: { value: number };
  /** When true, no fault is drawn: setup phases run on the documented happy path. */
  quiet = false;
  private readonly rng: () => number;
  private now = 0;
  private queue: Event[] = [];

  constructor(
    seed: number,
    public lossRate: number,
    public abandonRate: number,
    startMs = Date.parse("2026-11-28T00:00:00Z"),
  ) {
    this.rng = mulberry32(seed);
    this.clockMs = { value: startMs };
  }

  private schedule(delay: number, run: () => void) {
    this.queue.push({ at: this.now + delay, order: this.rng(), run });
  }

  /** Schedules a callback at a virtual time, used to inject takeovers and clock jumps. */
  later(delay: number, run: () => void) {
    this.schedule(delay, run);
  }

  /** Processes the earliest queued event, if any. Client code runs between events. */
  private step() {
    if (this.queue.length === 0) return;
    let best = 0;
    for (let i = 1; i < this.queue.length; i++) {
      const a = this.queue[i] as Event;
      const b = this.queue[best] as Event;
      if (a.at < b.at || (a.at === b.at && a.order < b.order)) best = i;
    }
    const [next] = this.queue.splice(best, 1) as [Event];
    this.now = next.at;
    this.events++;
    next.run();
  }

  /** Client promises started during a run. The scheduler waits for them, so they are never left hanging. */
  track<T>(promise: Promise<T>): Promise<T> {
    this.inFlight++;
    const release = () => {
      this.inFlight--;
    };
    promise.then(release, release);
    return promise;
  }

  /** Processes events until `done` settles, every tracked client call returns, and late commits have run. */
  async settle(done: Promise<unknown>): Promise<void> {
    let finished = false;
    done.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    while (!finished || this.inFlight > 0 || this.queue.length > 0) {
      // Virtual time does not advance while client code performs local file I/O: wait for it first.
      for (let turn = 0; turn < QUIET_TURNS; turn++) await tick();
      this.step();
    }
  }

  private sample(): Forced {
    if (this.forced) {
      const forced = this.forced;
      this.forced = undefined;
      return forced;
    }
    if (this.quiet) return { mode: "ok", commitDelay: 0, respondDelay: 1 };
    const roll = this.rng();
    const mode: Mode =
      roll < this.abandonRate ? "abandon" : roll < this.abandonRate + this.lossRate ? "lost" : "ok";
    const base = Math.floor(this.rng() * 6);
    if (mode === "abandon") {
      return { mode, commitDelay: Math.floor(this.rng() * 400), respondDelay: base };
    }
    return { mode, commitDelay: base, respondDelay: base + 1 + Math.floor(this.rng() * 3) };
  }

  /** A write request. The condition is evaluated when the write commits, never at send time. */
  private write(
    key: string,
    body: string,
    condition: { ifMatch: string } | { create: true },
  ): Promise<Outcome> {
    const fate = this.sample();
    return new Promise<Outcome>((resolve, reject) => {
      let outcome: Outcome | undefined;
      this.schedule(fate.commitDelay, () => {
        const current = this.objects.get(key);
        if ("create" in condition && current) outcome = { ok: false, code: "exists" };
        else if ("ifMatch" in condition && current?.etag !== condition.ifMatch)
          outcome = { ok: false, code: "changed" };
        else {
          const etag = etagOf(body);
          this.objects.set(key, { body, etag });
          this.commits.push(body);
          outcome = { ok: true, etag };
        }
      });
      this.schedule(fate.respondDelay, () => {
        if (fate.mode === "abandon") {
          reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
        } else if (fate.mode === "lost") {
          reject(new Error("socket hang up"));
        } else if (outcome?.ok) {
          resolve(outcome);
        } else {
          reject(
            new BackupStorageError(
              outcome?.code ?? "exists",
              `Storage key "${key}" was refused by its condition.`,
            ),
          );
        }
      });
    });
  }

  private read<T>(fn: () => T): Promise<T> {
    return new Promise<T>((resolve) => {
      this.schedule(Math.floor(this.rng() * 3), () => resolve(fn()));
    });
  }

  /** Adapter with the R2 capability surface: etag on get, If-Match and If-None-Match on put. */
  adapter(): BackupStorageAdapter {
    const model = this;
    return {
      name: "cloudflare-r2",
      coordinationSafe: true,
      async put(key, sourceFile, options) {
        const body = await readFile(sourceFile, "utf8");
        const condition = "ifMatch" in options ? { ifMatch: options.ifMatch } : { create: true };
        const result = await model.write(key, body, condition as { create: true });
        if (result.ok) return { key, size: Buffer.byteLength(body), etag: result.etag };
        throw new BackupStorageError(result.code, `Storage key "${key}" refused.`);
      },
      async get(key, destinationFile) {
        const found = await model.read(() => model.objects.get(key));
        if (!found)
          throw new BackupStorageError("not-found", `Storage key "${key}" does not exist.`);
        await writeFile(destinationFile, found.body);
        return { key, size: Buffer.byteLength(found.body), etag: found.etag };
      },
      async stat(key) {
        const found = await model.read(() => model.objects.get(key));
        return found ? { key, size: Buffer.byteLength(found.body) } : null;
      },
      async *list(prefix) {
        const keys = await model.read(() =>
          [...model.objects]
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, size: Buffer.byteLength(value.body) })),
        );
        yield* keys;
      },
      async delete(key) {
        await model.read(() => model.objects.delete(key));
      },
    };
  }
}

const TTL = 60_000;
const NS = "r2/prod";
const ctxOf = (m: R2Model) => ({
  storage: m.adapter(),
  namespace: NS,
  now: () => new Date(m.clockMs.value),
});

/** Runs client operations while the model processes events, then drains late commits. */
const run = async <T>(m: R2Model, ops: Promise<T>[]) => {
  const all = Promise.allSettled(ops);
  const settling = m.settle(all);
  const results = await all;
  await settling;
  return results;
};

/** A setup step on the documented happy path. Faults are drawn again afterwards. */
const quietly = async <T>(m: R2Model, op: Promise<T>): Promise<T> => {
  m.quiet = true;
  const [result] = await run(m, [op]);
  m.quiet = false;
  if (result?.status === "rejected") throw result.reason;
  return (result as PromiseFulfilledResult<T>).value;
};

const headOf = async (m: R2Model): Promise<NamespaceState> => {
  const [result] = await run(m, [readState(m.adapter(), NS)]);
  if (result?.status !== "fulfilled") throw new Error(`read failed: ${String(result?.status)}`);
  return result.value.state;
};

/**
 * Outcome agreement: a reported success must be in the authoritative state, a reported `lost` must not,
 * and `unknown` may be either. A raw storage error is never a valid outcome of a coordination call.
 */
const expectAgreement = (
  label: string,
  result: PromiseSettledResult<unknown>,
  applied: boolean,
) => {
  if (result.status === "fulfilled") {
    if (!applied) throw new Error(`${label}: reported success, state does not show it`);
    return;
  }
  const error = result.reason;
  if (error instanceof LeaseError && error.code === "unknown") return;
  if (error instanceof LeaseError && error.code === "lost") {
    if (applied) throw new Error(`${label}: reported lost, state shows the change applied`);
    return;
  }
  throw new Error(`${label}: raw error instead of a coordination outcome: ${String(error)}`);
};

/**
 * Fencing, checked on the commit log. The first commit of a change must precede the successor's first
 * state: a superseded holder's change cannot land after the takeover. Before the takeover it is legal, and
 * it is then part of the authoritative state. The outcome must agree with the log.
 */
const expectFenced = (
  m: R2Model,
  label: string,
  result: PromiseSettledResult<unknown>,
  changed: (state: NamespaceState) => boolean,
  successorPrefix: string,
) => {
  const states = m.commits.map((body) => JSON.parse(body) as NamespaceState);
  const applied = states.findIndex(changed);
  const takeover = states.findIndex((s) => s.lease?.owner.startsWith(successorPrefix) === true);
  if (applied !== -1 && takeover !== -1 && applied > takeover) {
    throw new Error(`${label}: a superseded holder's change was committed after the takeover`);
  }
  expectAgreement(label, result, applied !== -1);
};

type Scenario = (m: R2Model) => Promise<void>;

/** Runs one scenario over seeds. Each seed is one schedule with its own faults and interleaving. */
const explore = async (name: string, seeds: number, scenario: Scenario) => {
  let events = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const m = new R2Model(seed, seed % 2 === 0 ? 0.15 : 0, seed % 3 === 0 ? 0.1 : 0);
    try {
      await scenario(m);
    } catch (error) {
      throw new Error(`${name}, seed ${seed}: ${(error as Error).message}`);
    }
    events += m.events;
  }
  console.log(`[r2-model] ${name}: ${seeds} schedules, ${events} events`);
};

const SEEDS = 300;
const acquireQuiet = (m: R2Model, owner: string) => quietly(m, acquireLease(ctxOf(m), owner, TTL));

describe("R2 model: coordination protocol against documented conditional-write semantics", () => {
  test("late write after client cancellation: confirmed by read-back, never reported lost while it can still land", async () => {
    await explore("late write after cancellation", SEEDS, async (m) => {
      const lease = await acquireQuiet(m, "A");
      await quietly(
        m,
        lease.record({
          type: "reserve",
          snapshotId: testSnapshotId(1),
          bytes: 1,
          reservedUntil: 1,
        }),
      );
      m.forced = { mode: "abandon", commitDelay: 300, respondDelay: 1 };
      const [outcome] = await run(m, [
        lease.record({
          type: "commit",
          snapshotId: testSnapshotId(1),
          manifestSha256: "a".repeat(64),
          bytes: 1,
        }),
      ]);
      const head = await headOf(m);
      expectAgreement(
        "cancel",
        outcome as PromiseSettledResult<unknown>,
        head.snapshots[testSnapshotId(1)]?.status === "committed",
      );
    });
  });

  test("late write after lease takeover cannot change the authoritative state", async () => {
    await explore("late write after takeover", SEEDS, async (m) => {
      const lease = await acquireQuiet(m, "A");
      await quietly(
        m,
        lease.record({
          type: "reserve",
          snapshotId: testSnapshotId(2),
          bytes: 1,
          reservedUntil: 1,
        }),
      );
      m.forced = { mode: "ok", commitDelay: 5000, respondDelay: 5001 };
      const stalled = lease.record({
        type: "commit",
        snapshotId: testSnapshotId(2),
        manifestSha256: "b".repeat(64),
        bytes: 1,
      });
      const takeover: Promise<Lease>[] = [];
      m.later(100, () => {
        m.clockMs.value += TTL + SKEW_MARGIN_MS;
        takeover.push(m.track(acquireLease(ctxOf(m), "B", TTL)));
      });
      const [outcome] = await run(m, [stalled]);
      const head = await headOf(m);
      expect((await takeover[0]) as Lease).toMatchObject({ owner: "B" });
      expect(head.lease?.owner).toBe("B");
      expectFenced(
        m,
        "takeover",
        outcome as PromiseSettledResult<unknown>,
        (s) => s.snapshots[testSnapshotId(2)]?.status === "committed",
        "B",
      );
    });
  });

  test("resurrection: a stalled write whose slot was overwritten many times cannot land as current", async () => {
    await explore("resurrection of an overwritten state", SEEDS, async (m) => {
      const lease = await acquireQuiet(m, "A");
      m.forced = { mode: "ok", commitDelay: 2000, respondDelay: 2001 };
      const stalled = lease.record({
        type: "reserve",
        snapshotId: testSnapshotId(10),
        bytes: 1,
        reservedUntil: 1,
      });
      m.later(50, () => {
        m.clockMs.value += TTL + SKEW_MARGIN_MS;
        for (let i = 0; i < 12; i++)
          void m.track(acquireLease(ctxOf(m), `B${i}`, TTL)).catch(() => undefined);
      });
      const [outcome] = await run(m, [stalled]);
      const head = await headOf(m);
      expectFenced(
        m,
        "resurrection",
        outcome as PromiseSettledResult<unknown>,
        (s) => s.snapshots[testSnapshotId(10)] !== undefined,
        "B",
      );
    });
  });

  test("lost successful response: the applied write is reported as committed", async () => {
    await explore("lost successful response", SEEDS, async (m) => {
      const lease = await acquireQuiet(m, "A");
      await quietly(
        m,
        lease.record({
          type: "reserve",
          snapshotId: testSnapshotId(4),
          bytes: 1,
          reservedUntil: 1,
        }),
      );
      m.forced = { mode: "lost", commitDelay: 0, respondDelay: 1 };
      const [outcome] = await run(m, [
        lease.record({
          type: "commit",
          snapshotId: testSnapshotId(4),
          manifestSha256: "c".repeat(64),
          bytes: 1,
        }),
      ]);
      const head = await headOf(m);
      expect(head.snapshots[testSnapshotId(4)]?.status).toBe("committed");
      expectAgreement("lost response", outcome as PromiseSettledResult<unknown>, true);
    });
  });

  test("concurrent CAS: six acquisitions of one namespace yield at most one winner", async () => {
    await explore("concurrent CAS", SEEDS, async (m) => {
      const results = await run(
        m,
        Array.from({ length: 6 }, (_, i) => acquireLease(ctxOf(m), `runner-${i}`, TTL)),
      );
      const winners = results.filter((r) => r.status === "fulfilled");
      expect(winners.length).toBeLessThanOrEqual(1);
      const head = await headOf(m);
      if (winners.length === 1) {
        expect(head.lease?.owner).toBe((winners[0] as PromiseFulfilledResult<Lease>).value.owner);
      }
    });
  });

  test("process suspension between read and conditional write: the write lands once, in order", async () => {
    await explore("suspension between read and write", SEEDS, async (m) => {
      const lease = await acquireQuiet(m, "A");
      m.forced = { mode: "ok", commitDelay: 4000, respondDelay: 4001 };
      const [outcome] = await run(m, [
        lease.record({
          type: "reserve",
          snapshotId: testSnapshotId(6),
          bytes: 1,
          reservedUntil: 1,
        }),
      ]);
      const head = await headOf(m);
      expectAgreement(
        "suspension",
        outcome as PromiseSettledResult<unknown>,
        head.snapshots[testSnapshotId(6)]?.status === "reserved",
      );
    });
  });

  test("clock adjusted backwards then forwards: fencing holds and the stale holder is refused", async () => {
    await explore("clock adjustment", SEEDS, async (m) => {
      const lease = await acquireQuiet(m, "A");
      const start = m.clockMs.value;
      m.clockMs.value -= 3_600_000;
      await quietly(
        m,
        lease.record({
          type: "reserve",
          snapshotId: testSnapshotId(7),
          bytes: 1,
          reservedUntil: 1,
        }),
      );
      m.forced = { mode: "ok", commitDelay: 5000, respondDelay: 5001 };
      const stalled = lease.record({
        type: "commit",
        snapshotId: testSnapshotId(7),
        manifestSha256: "d".repeat(64),
        bytes: 1,
      });
      const takeover: Promise<Lease>[] = [];
      m.later(100, () => {
        m.clockMs.value = start + TTL + SKEW_MARGIN_MS + 1;
        takeover.push(m.track(acquireLease(ctxOf(m), "B", TTL)));
      });
      const [outcome] = await run(m, [stalled]);
      const head = await headOf(m);
      expect((await takeover[0]) as Lease).toMatchObject({ owner: "B" });
      expect(head.lease?.owner).toBe("B");
      expectFenced(
        m,
        "clock",
        outcome as PromiseSettledResult<unknown>,
        (s) => s.snapshots[testSnapshotId(7)]?.status === "committed",
        "B",
      );
    });
  });

  test("ABA and version reuse: every committed state body is distinct, so no stale ETag can match", async () => {
    await explore("ABA", SEEDS, async (m) => {
      for (let round = 0; round < 3; round++) {
        const lease = await acquireQuiet(m, `A${round}`);
        await quietly(
          m,
          lease.record({
            type: "reserve",
            snapshotId: testSnapshotId(20 + round),
            bytes: 1,
            reservedUntil: 1,
          }),
        );
        await quietly(m, releaseLease(ctxOf(m), lease));
      }
      expect(new Set(m.commits).size).toBe(m.commits.length);
    });
  });

  test("restart after an interrupted write: a new process takes over and the old outcome agrees with the state", async () => {
    await explore("restart after interruption", SEEDS, async (m) => {
      const lease = await acquireQuiet(m, "A");
      m.forced = { mode: "abandon", commitDelay: 800, respondDelay: 2 };
      const interrupted = lease.record({
        type: "reserve",
        snapshotId: testSnapshotId(9),
        bytes: 1,
        reservedUntil: 1,
      });
      m.later(50, () => {
        m.clockMs.value += TTL + SKEW_MARGIN_MS;
        void m.track(acquireLease(ctxOf(m), "restarted", TTL)).catch(() => undefined);
      });
      const [outcome] = await run(m, [interrupted]);
      const head = await headOf(m);
      expectAgreement(
        "restart",
        outcome as PromiseSettledResult<unknown>,
        head.snapshots[testSnapshotId(9)]?.status === "reserved",
      );
    });
  });
});

/** A reservation's artifact key and bytes, as createSnapshot would reserve them. */
const LATE_ID = "2026-11-28T00-00-00Z_0000000a";
const LATE_KEY = `${NS}/snapshots/${LATE_ID}/database.dump`;
const LATE_BODY = `artifact-${"z".repeat(1000)}`;
const LATE_RESERVE = Buffer.byteLength(LATE_BODY) + 64 * 1024;
const LATE_LANDING_MS = 5_000;

/**
 * Starts a reservation, then an artifact upload that the client abandons but the model still lands after
 * `LATE_LANDING_MS`. Returns the lease, the context, and the upload promise that settles at abandonment.
 */
const reserveWithAbandonedUpload = async (m: R2Model, dir: string) => {
  const ctx = { ...ctxOf(m), maxBytes: LATE_RESERVE };
  const lease = await acquireQuiet(m, "A");
  await quietly(
    m,
    lease.record(
      {
        type: "reserve",
        snapshotId: LATE_ID,
        bytes: LATE_RESERVE,
        reservedUntil: m.clockMs.value + TTL,
      },
      admitReservation(ctx, LATE_RESERVE),
    ),
  );
  const file = join(dir, "artifact.dump");
  await writeFile(file, LATE_BODY);
  m.forced = { mode: "abandon", commitDelay: LATE_LANDING_MS, respondDelay: 1 };
  const upload = m
    .track(m.adapter().put(LATE_KEY, file, { overwrite: false }))
    .catch((e: unknown) => e);
  return { ctx, lease, upload };
};

describe("R2 model: late artifact upload and the budget", () => {
  test("late artifact lands after its reservation expired: the bytes stay counted and the budget refuses more", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r2-late-"));
    try {
      await explore("late artifact landed after expiry", SEEDS, async (m) => {
        const { ctx, upload } = await reserveWithAbandonedUpload(m, dir);
        await run(m, [upload]);
        expect(m.objects.get(LATE_KEY)?.body).toBe(LATE_BODY);

        m.clockMs.value += TTL + SKEW_MARGIN_MS + 1;
        const listing = await quietly(m, listSnapshots(ctx));
        expect(listing.totalBytes).toBe(LATE_RESERVE);
        expect(listing.completed).toEqual([]);

        // A new holder cannot admit any bytes into a budget that the landed artifact already fills.
        const next = await acquireQuiet(m, "B");
        const refused = await quietly(
          m,
          next.record(
            {
              type: "reserve",
              snapshotId: "2026-11-28T00-00-00Z_0000000b",
              bytes: 1,
              reservedUntil: 0,
            },
            admitReservation(ctx, 1),
          ),
        ).catch((error: unknown) => error);
        expect(refused).toMatchObject({ code: "capacity-exceeded" });
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("late artifact in flight when cleanup runs: an abort happens only after a fence, and a late artifact is never published", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r2-late-"));
    const outcomes = { fenced: 0, landed: 0 };
    try {
      await explore("late artifact fenced or landed", SEEDS, async (m) => {
        const { ctx, upload } = await reserveWithAbandonedUpload(m, dir);
        // Heartbeat: keeps virtual time moving while cleanup does client I/O, so the late commit cannot be
        // processed before cleanup's fence. Stops when cleanup returns.
        let running = true;
        const beat = (): void => {
          if (running) m.later(1, beat);
        };
        m.later(1, beat);
        let cleanupError: unknown;
        await run(m, [
          (async () => {
            await upload;
            m.clockMs.value += TTL + SKEW_MARGIN_MS + 1;
            m.quiet = true;
            try {
              await cleanupIncomplete(ctx);
            } catch (error) {
              cleanupError = error;
            } finally {
              m.quiet = false;
              running = false;
            }
          })(),
        ]);
        expect(cleanupError).toBeUndefined();
        const head = await headOf(m);
        const listing = await quietly(m, listSnapshots(ctx));
        // Without multipart uploads, a fence resolves absence. A landed artifact without its manifest stays charged.
        const landed = (m.objects.get(LATE_KEY)?.body ?? "") === LATE_BODY;
        if (landed) outcomes.landed++;
        else outcomes.fenced++;
        if (landed) expect(head.snapshots[LATE_ID]?.status).toBe("reserved");
        else expect(head.snapshots[LATE_ID]).toBeUndefined();
        expect(m.commits.includes(LATE_BODY)).toBe(landed);
        expect(listing.totalBytes).toBe(landed ? LATE_RESERVE : 0);
      });
      console.log(`[r2-model] fence outcomes: ${JSON.stringify(outcomes)}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("R2 model: ambiguous write and the 16-entry history", () => {
  const noop = (): void => undefined;
  /**
   * One write whose client error arrives only after `changes` more records by another holder. Its acquisition is one more change. The request
   * was sent, so it may still commit; its outcome must come from the history, never from absence.
   */
  const ambiguousAfter = (changes: number) => async (m: R2Model) => {
    const base = m.adapter();
    let armed = false;
    let gated = false;
    let issue: () => void = () => undefined;
    const issued = new Promise<void>((resolve) => {
      issue = resolve;
    });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gatedAdapter: BackupStorageAdapter = {
      ...base,
      put: (key, file, options) => {
        if (!armed || gated) return base.put(key, file, options);
        gated = true;
        issue();
        const attempt = base.put(key, file, options).catch(() => undefined);
        return attempt
          .then(() => gate)
          .then(() => {
            throw new Error("client connection dropped");
          });
      },
    };
    const lease = await quietly(
      m,
      acquireLease(
        { storage: gatedAdapter, namespace: NS, now: () => new Date(m.clockMs.value) },
        "A",
        TTL,
      ),
    );
    armed = true;
    // The ambiguous write commits at 3000 ms, after the other holder's changes; the other holder runs fault-free.
    m.forced = { mode: "ok", commitDelay: 3000, respondDelay: 3001 };
    m.quiet = true;
    const pending = lease
      .record({ type: "reserve", snapshotId: testSnapshotId(11), bytes: 1, reservedUntil: 1 })
      .then(noop);
    // Heartbeat, as in the fence test: the other holder's changes finish before the write's own commit (3000 ms).
    let running = true;
    const beat = (): void => {
      if (running) m.later(1, beat);
    };
    m.later(1, beat);
    let holderError: unknown;
    const holderB = (async () => {
      try {
        await Promise.race([issued, pending.then(noop, noop)]);
        m.clockMs.value += TTL + SKEW_MARGIN_MS;
        const next = await acquireLease(ctxOf(m), "B", TTL);
        for (let i = 0; i < changes; i++) {
          await next.record({
            type: "reserve",
            snapshotId: testSnapshotId(30 + i),
            bytes: 1,
            reservedUntil: 1,
          });
        }
      } catch (error) {
        holderError = error;
      } finally {
        running = false;
        release();
      }
    })();
    const [outcome] = await run(m, [pending, holderB]);
    expect(String(holderError)).toBe("undefined");
    const head = await headOf(m);
    return {
      outcome: outcome as PromiseSettledResult<unknown>,
      applied: head.snapshots[testSnapshotId(11)] !== undefined,
    };
  };

  test("the base within the 16-entry history resolves from the history: applied or not applied", async () => {
    const counts = { applied: 0, notApplied: 0 };
    await explore("history within window", SEEDS, async (m) => {
      const { outcome, applied } = await ambiguousAfter(15)(m);
      const result =
        outcome.status === "fulfilled"
          ? "success"
          : ((outcome as PromiseRejectedResult).reason as LeaseError).code;
      expect(result).toBe(applied ? "success" : "lost");
      if (applied) {
        counts.applied++;
      } else {
        counts.notApplied++;
        expect((outcome as PromiseRejectedResult).reason).toMatchObject({ code: "lost" });
      }
    });
    console.log(`[r2-model] history within window outcomes: ${JSON.stringify(counts)}`);
  });

  test("the base past the 16-entry history resolves to unknown, never to not applied", async () => {
    await explore("history overflow", SEEDS, async (m) => {
      const { outcome } = await ambiguousAfter(16)(m);
      expect(outcome.status).toBe("rejected");
      expect((outcome as PromiseRejectedResult).reason).toMatchObject({ code: "unknown" });
    });
  });
});

describe("R2 model: multipart completion, cancellation and takeover (file model, real adapter)", () => {
  const ID = "2026-11-28T00-00-01Z_0000000a";
  const artifact = `${NS}/snapshots/${ID}/database.dump`;
  const body = "x".repeat(2_000);

  /** A gate the test opens. A request that waits on it is held before the service applies it. */
  const gate = () => {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  };

  const setup = async (beforeApply: SdkHooks["beforeApply"]) => {
    const dir = await mkdtemp(join(tmpdir(), "r2-mp-"));
    const root = join(dir, "model");
    await createModelRoot(root);
    const model = new FileR2Model(root);
    const storage = protocolStorage(r2Adapter(model, { beforeApply }).storage);
    return { dir, model, storage };
  };

  test("a completion the client cancelled but the service applies later is adopted by the protocol, never reported lost", async () => {
    const held = gate();
    const reached = gate();
    const { dir, model, storage } = await setup((op) => {
      if (op !== "CompleteMultipartUploadCommand") return undefined;
      reached.open();
      return held.promise;
    });
    try {
      const ctx = fileCtxOf(storage);
      const lease = await acquireLease({ storage, namespace: NS }, "runner-a", 60_000);
      const draft = await draftOf(dir, ID, body, Date.now() + 60_000);
      await reserveSnapshot(ctx, lease, draft);
      const controller = new AbortController();
      const put = storage
        .put(artifact, draft.artifactFile, { overwrite: false, signal: controller.signal })
        .catch((error: unknown) => error);
      await reached.promise;
      controller.abort();
      expect(await put).not.toBeInstanceOf(BackupStorageError);

      // The service keeps processing the completion and commits after the client gave up.
      held.open();
      await releaseLease({ storage, namespace: NS }, lease);
      await Bun.sleep(20);
      expect((await model.headObject(artifact))?.size).toBe(body.length);

      // Recovery verifies the landed object against the manifest and commits it.
      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect((await readState(storage, NS)).state.snapshots[ID]?.status).toBe("committed");
      expect((await listSnapshots(ctx)).completed.map((r) => r.manifest.snapshotId)).toEqual([ID]);
      expect((await listSnapshots(ctx)).reservedBytes).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("abort before the completion is applied: the completion is refused and the key keeps only its fence", async () => {
    const held = gate();
    const reached = gate();
    const { dir, model, storage } = await setup((op) => {
      if (op !== "CompleteMultipartUploadCommand") return undefined;
      reached.open();
      return held.promise;
    });
    try {
      const ctx = fileCtxOf(storage);
      const lease = await acquireLease({ storage, namespace: NS }, "runner-a", 60_000);
      const draft = await draftOf(dir, ID, body, Date.now() + 60_000);
      await reserveSnapshot(ctx, lease, draft);
      const put = storage
        .put(artifact, draft.artifactFile, { overwrite: false })
        .catch((error: unknown) => error);
      await reached.promise;
      await releaseLease({ storage, namespace: NS }, lease);

      // A recovering holder fences the key and aborts the upload. The reservation stays open and charged.
      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect(await model.openUploads()).toBe(0);
      expect((await readState(storage, NS)).state.snapshots[ID]?.status).toBe("reserved");
      expect((await listSnapshots(ctx)).reservedBytes).toBeGreaterThan(0);

      held.open();
      expect(await put).toBeInstanceOf(BackupStorageError);
      expect((await model.headObject(artifact))?.size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a create applied after the takeover's empty listing keeps its reservation charged", async () => {
    const held = gate();
    const reached = gate();
    const { dir, model, storage } = await setup((op) => {
      if (op !== "CreateMultipartUploadCommand") return undefined;
      reached.open();
      return held.promise;
    });
    try {
      const ctx = fileCtxOf(storage);
      const lease = await acquireLease({ storage, namespace: NS }, "runner-a", 60_000);
      const draft = await draftOf(dir, ID, body, Date.now() + 60_000);
      await reserveSnapshot(ctx, lease, draft);
      const controller = new AbortController();
      const put = storage
        .put(artifact, draft.artifactFile, { overwrite: false, signal: controller.signal })
        .catch((error: unknown) => error);
      await reached.promise;
      controller.abort();
      await releaseLease({ storage, namespace: NS }, lease);

      // The takeover fences the key and lists no upload, because the create has not been applied yet.
      const later = fileCtxOf(storage, () => new Date(Date.now() + 2 * 60 * 60 * 1000));
      const charged = (await listSnapshots(ctx)).reservedBytes;
      expect(charged).toBeGreaterThan(0);
      expect(await cleanupIncomplete(later)).toEqual([]);
      expect(await model.openUploads()).toBe(0);
      expect((await listSnapshots(later)).reservedBytes).toBe(charged);

      // The held create now applies. Its upload is open, and the reservation must still be charged.
      held.open();
      await put;
      expect(await model.openUploads()).toBe(1);
      expect(await cleanupIncomplete(later)).toEqual([]);
      expect(await model.openUploads()).toBe(0);
      expect((await listSnapshots(later)).reservedBytes).toBe(charged);
      expect((await model.headObject(artifact))?.size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lease takeover during an upload: the superseded holder's next part is refused and nothing is published", async () => {
    const held = gate();
    const reached = gate();
    const { dir, model, storage } = await setup((op, n) => {
      if (op !== "UploadPartCommand" || n !== 2) return undefined;
      reached.open();
      return held.promise;
    });
    try {
      const stale = await acquireLease({ storage, namespace: NS }, "runner-a", 1_000);
      const draft = await draftOf(dir, ID, body, Date.now() + 60_000);
      await reserveSnapshot(fileCtxOf(storage), stale, draft);
      const put = storage
        .put(artifact, draft.artifactFile, { overwrite: false })
        .catch((error: unknown) => error);
      await reached.promise;

      const later = fileCtxOf(storage, () => new Date(Date.now() + 2 * 60 * 60 * 1000));
      expect(await cleanupIncomplete(later)).toEqual([]);
      expect(await model.openUploads()).toBe(0);

      // The held part now fails: its upload is gone. A failure before completion is never sent is definitive.
      held.open();
      expect(await put).toBeInstanceOf(Error);
      await expect(stale.assertHeld()).rejects.toMatchObject({ code: "lost" });
      expect((await model.headObject(artifact))?.size).toBe(0);
      // The part landed after the listing was taken: the reservation stays charged.
      const listing = await listSnapshots(later);
      expect(listing.reservedBytes).toBeGreaterThan(0);
      expect(listing.totalBytes).toBe(listing.reservedBytes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
