import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, test } from "bun:test";
import {
  acquireLease,
  LeaseError,
  type Lease,
  type NamespaceState,
  readState,
  releaseLease,
  SKEW_MARGIN_MS,
} from "../src/core/coordination.js";
import { type BackupStorageAdapter, BackupStorageError } from "../src/core/storage.js";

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
        lease.record({ type: "reserve", snapshotId: "s1", bytes: 1, reservedUntil: 1 }),
      );
      m.forced = { mode: "abandon", commitDelay: 300, respondDelay: 1 };
      const [outcome] = await run(m, [
        lease.record({
          type: "commit",
          snapshotId: "s1",
          manifestSha256: "a".repeat(64),
          bytes: 1,
        }),
      ]);
      const head = await headOf(m);
      expectAgreement(
        "cancel",
        outcome as PromiseSettledResult<unknown>,
        head.snapshots.s1?.status === "committed",
      );
    });
  });

  test("late write after lease takeover cannot change the authoritative state", async () => {
    await explore("late write after takeover", SEEDS, async (m) => {
      const lease = await acquireQuiet(m, "A");
      await quietly(
        m,
        lease.record({ type: "reserve", snapshotId: "s2", bytes: 1, reservedUntil: 1 }),
      );
      m.forced = { mode: "ok", commitDelay: 5000, respondDelay: 5001 };
      const stalled = lease.record({
        type: "commit",
        snapshotId: "s2",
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
        (s) => s.snapshots.s2?.status === "committed",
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
        snapshotId: "old",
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
        (s) => s.snapshots.old !== undefined,
        "B",
      );
    });
  });

  test("lost successful response: the applied write is reported as committed", async () => {
    await explore("lost successful response", SEEDS, async (m) => {
      const lease = await acquireQuiet(m, "A");
      await quietly(
        m,
        lease.record({ type: "reserve", snapshotId: "s4", bytes: 1, reservedUntil: 1 }),
      );
      m.forced = { mode: "lost", commitDelay: 0, respondDelay: 1 };
      const [outcome] = await run(m, [
        lease.record({
          type: "commit",
          snapshotId: "s4",
          manifestSha256: "c".repeat(64),
          bytes: 1,
        }),
      ]);
      const head = await headOf(m);
      expect(head.snapshots.s4?.status).toBe("committed");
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
        lease.record({ type: "reserve", snapshotId: "s6", bytes: 1, reservedUntil: 1 }),
      ]);
      const head = await headOf(m);
      expectAgreement(
        "suspension",
        outcome as PromiseSettledResult<unknown>,
        head.snapshots.s6?.status === "reserved",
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
        lease.record({ type: "reserve", snapshotId: "s7", bytes: 1, reservedUntil: 1 }),
      );
      m.forced = { mode: "ok", commitDelay: 5000, respondDelay: 5001 };
      const stalled = lease.record({
        type: "commit",
        snapshotId: "s7",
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
        (s) => s.snapshots.s7?.status === "committed",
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
          lease.record({ type: "reserve", snapshotId: `s8-${round}`, bytes: 1, reservedUntil: 1 }),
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
        snapshotId: "s9",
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
        head.snapshots.s9?.status === "reserved",
      );
    });
  });
});
