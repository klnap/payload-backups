import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { acquireLease, readState, releaseLease } from "../src/core/coordination.js";
import {
  admitReservation,
  cleanupIncomplete,
  commitSnapshot,
  listSnapshots,
  reserveSnapshot,
} from "../src/core/snapshots.js";
import {
  CHILD_BODY,
  createModelRoot,
  ctxOf,
  draftOf,
  FileR2Model,
  NS,
  protocolStorage,
  publish,
  r2Adapter,
} from "./r2-support.js";

/**
 * Refusals that must surface as errors or as unchanged state, never as success. Each test runs against the R2
 * model with the real adapter, in this process.
 */

const STATE_KEY = `${NS}/coordination/state.json`;
const SNAPSHOTS = `${NS}/snapshots/`;
const ID_A = "2026-11-28T00-00-01Z_0000000a";
const ID_B = "2026-11-28T00-00-02Z_0000000b";
/** Well past the 24-hour orphan grace period of ID_A. */
const LATER = () => new Date("2026-11-29T01:00:00Z");

const fixture = async () => {
  const dir = await mkdtemp(join(tmpdir(), "coord-refusal-"));
  const root = join(dir, "model");
  await createModelRoot(root);
  const model = new FileR2Model(root);
  return { dir, model, storage: protocolStorage(r2Adapter(model).storage) };
};

const keysUnder = async (model: FileR2Model, prefix: string) =>
  (await model.listObjects(prefix)).map((object) => object.key).sort();

describe("missing coordination state", () => {
  test("F1: a missing state object with committed snapshots refuses cleanup and removes nothing", async () => {
    const { dir, model, storage } = await fixture();
    try {
      await publish(storage, dir, ID_A, CHILD_BODY);
      const stored = await keysUnder(model, SNAPSHOTS);
      expect(stored).toHaveLength(2);
      await model.deleteObject(STATE_KEY);

      await expect(cleanupIncomplete(ctxOf(storage, LATER))).rejects.toMatchObject({
        code: "missing-state",
      });
      await expect(readState(storage, NS)).rejects.toMatchObject({ code: "missing-state" });
      expect(await keysUnder(model, SNAPSHOTS)).toEqual(stored);
      expect(await model.getObject(STATE_KEY)).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("bootstrap with nested namespaces", () => {
  test("a nested namespace named snapshots does not make the parent's absent state look lost", async () => {
    const { dir, storage } = await fixture();
    try {
      // The child's state object sits under the parent's `snapshots/` prefix, but it is not a snapshot object.
      await acquireLease({ storage, namespace: `${NS}/snapshots` }, "child", 60_000);
      expect((await readState(storage, NS)).state.snapshots).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("malformed coordination state", () => {
  /** Holds a lease, then replaces one snapshot entry with a malformed one, as a damaged object would. */
  const withMalformedEntry = async (entry: Record<string, unknown>) => {
    const { dir, model, storage } = await fixture();
    const lease = await acquireLease({ storage, namespace: NS }, "runner-a", 60_000);
    const state = JSON.parse((await model.getObject(STATE_KEY))?.toString() ?? "{}");
    state.snapshots[ID_A] = entry;
    await model.putObject(STATE_KEY, Buffer.from(`${JSON.stringify(state)}\n`));
    return { dir, model, storage, lease };
  };

  test.each([
    [
      "a committed entry without bytes",
      { status: "committed", createdAt: 1, pinned: false, manifestSha256: "0".repeat(64) },
    ],
    [
      "a reserved entry without bytes",
      { status: "reserved", createdAt: 1, reservedUntil: 2, pinned: false },
    ],
  ])(
    "F3: a reserve of 50 under a 100 budget is refused when the state holds %s",
    async (_, entry) => {
      const { dir, model, storage, lease } = await withMalformedEntry(entry);
      try {
        const before = await model.getObject(STATE_KEY);
        const guard = admitReservation({ ...ctxOf(storage), maxBytes: 100 }, 50);
        await expect(
          lease.record(
            { type: "reserve", snapshotId: ID_B, bytes: 50, reservedUntil: Date.now() + 60_000 },
            guard,
          ),
        ).rejects.toThrow("Malformed coordination state.");
        expect(await model.getObject(STATE_KEY)).toEqual(before);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("F3: a deleting entry with an invalid snapshot ID is rejected before cleanup", async () => {
    const { dir, model, storage } = await fixture();
    try {
      await acquireLease({ storage, namespace: NS }, "runner-a", 60_000);
      const state = JSON.parse((await model.getObject(STATE_KEY))?.toString() ?? "{}");
      state.snapshots["../other"] = {
        status: "deleting",
        createdAt: 1,
        bytes: 1,
        pinned: false,
      };
      await model.putObject(STATE_KEY, Buffer.from(`${JSON.stringify(state)}\n`));
      const protectedObject = Buffer.from("must survive");
      await model.putObject(`${NS}/other/database.dump`, protectedObject);

      await expect(cleanupIncomplete(ctxOf(storage, LATER))).rejects.toThrow(
        "Malformed coordination state.",
      );
      expect(await model.getObject(`${NS}/other/database.dump`)).toEqual(protectedObject);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F3: invalid in-memory reservation values are rejected before persistence", async () => {
    const { dir, model, storage } = await fixture();
    try {
      const lease = await acquireLease({ storage, namespace: NS }, "runner-a", 60_000);
      const before = await model.getObject(STATE_KEY);
      await expect(
        lease.record({
          type: "reserve",
          snapshotId: ID_A,
          bytes: Number.NaN,
          reservedUntil: Date.now() + 60_000,
        }),
      ).rejects.toThrow("Malformed coordination state.");
      expect(await model.getObject(STATE_KEY)).toEqual(before);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F3: persisted lease flags must be boolean", async () => {
    const { dir, model, storage } = await fixture();
    try {
      await acquireLease({ storage, namespace: NS }, "runner-a", 60_000);
      const state = JSON.parse((await model.getObject(STATE_KEY))?.toString() ?? "{}");
      state.lease.released = "false";
      await model.putObject(STATE_KEY, Buffer.from(`${JSON.stringify(state)}\n`));

      await expect(readState(storage, NS)).rejects.toThrow("Malformed coordination state.");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("refused commits and resolutions", () => {
  test("F4: a commit the state refuses is an error, and record reports that nothing was written", async () => {
    const { dir, storage } = await fixture();
    try {
      const ctx = ctxOf(storage);
      const lease = await acquireLease({ storage, namespace: NS }, "runner-a", 60_000);
      const draft = await draftOf(dir, ID_A, CHILD_BODY, Date.now() + 60_000);
      await reserveSnapshot(ctx, lease, draft);
      expect(await lease.record({ type: "abort", snapshotId: ID_A })).toBe(true);

      // The reservation is gone, so the commit is refused by the state and must not report success.
      expect(await lease.record({ type: "abort", snapshotId: ID_A })).toBe(false);
      await expect(commitSnapshot(lease, draft)).rejects.toMatchObject({ code: "not-committed" });
      expect((await readState(storage, NS)).state.snapshots[ID_A]).toBeUndefined();
      await releaseLease({ storage, namespace: NS }, lease);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F5: an adapter that lists uploads but cannot abort them keeps the charge and reports it", async () => {
    const { dir, storage } = await fixture();
    try {
      const abortless = { ...storage, abortUploads: undefined };
      const lease = await acquireLease({ storage: abortless, namespace: NS }, "runner-a", 60_000);
      await reserveSnapshot(
        ctxOf(abortless),
        lease,
        await draftOf(dir, ID_A, CHILD_BODY, Date.now() + 60_000),
      );
      await releaseLease({ storage: abortless, namespace: NS }, lease);

      const warnings: string[] = [];
      const ctx = {
        ...ctxOf(abortless, LATER),
        onWarning: (message: string) => warnings.push(message),
      };
      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect((await listSnapshots(ctx)).reservedBytes).toBeGreaterThan(0);
      expect(warnings.join("\n")).toContain("could not be aborted");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("F6: a storage failure on one reservation is reported and does not stop the others", async () => {
    const { dir, model, storage } = await fixture();
    try {
      const lease = await acquireLease({ storage, namespace: NS }, "runner-a", 60_000);
      await reserveSnapshot(
        ctxOf(storage),
        lease,
        await draftOf(dir, ID_A, CHILD_BODY, Date.now() + 60_000),
      );
      await reserveSnapshot(
        ctxOf(storage),
        lease,
        await draftOf(dir, ID_B, CHILD_BODY, Date.now() + 60_000),
      );
      await releaseLease({ storage, namespace: NS }, lease);

      const flaky = {
        ...storage,
        stat: async (key: string) => {
          if (key.includes(ID_A)) throw new Error("injected stat failure");
          return storage.stat(key);
        },
      };
      const warnings: string[] = [];
      const ctx = {
        ...ctxOf(flaky, LATER),
        onWarning: (message: string) => warnings.push(message),
      };
      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect(warnings.some((m) => m.includes(ID_A) && m.includes("injected stat failure"))).toBe(
        true,
      );
      // The other reservation was still resolved: its key is fenced.
      expect((await model.headObject(`${NS}/snapshots/${ID_B}/database.dump`))?.size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
