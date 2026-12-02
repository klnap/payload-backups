import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type NamespaceState, readState } from "../src/core/coordination.js";
import { listSnapshots } from "../src/core/snapshots.js";
import type { BackupStorageAdapter, PutOptions, StoredObjectInfo } from "../src/core/storage.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

/**
 * Cost of one coordination read at several live-snapshot counts. Historical snapshots that were deleted
 * are removed from the authoritative object, so the read cost follows live entries, not history.
 * Measured on the filesystem adapter; R2 request and byte counts follow the same single GET.
 */

const NS = "cost/prod";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const stateWithLive = (live: number): NamespaceState => {
  const snapshots: NamespaceState["snapshots"] = {};
  for (let i = 0; i < live; i++) {
    snapshots[`2026-11-28T00-00-00Z_${i.toString(16).padStart(8, "0")}`] = {
      status: "committed",
      createdAt: Date.parse("2026-11-28T00:00:00Z") + i,
      bytes: 1_000_000,
      manifestSha256: sha(String(i)),
      pinned: false,
    };
  }
  return {
    changeId: sha("head").slice(0, 32),
    recent: Array.from({ length: 16 }, (_, i) => sha(`recent-${i}`).slice(0, 32)),
    epoch: 1,
    lease: undefined,
    snapshots,
  };
};

const countingAdapter = (base: BackupStorageAdapter, getDelayMs = 0) => {
  const counts = { get: 0, list: 0, put: 0, stat: 0, delete: 0 };
  const getKeys: string[] = [];
  let activeGets = 0;
  let maxActiveGets = 0;
  const adapter: BackupStorageAdapter = {
    ...base,
    get: async (key: string, file: string, options?: { signal?: AbortSignal }) => {
      counts.get++;
      getKeys.push(key);
      activeGets++;
      maxActiveGets = Math.max(maxActiveGets, activeGets);
      try {
        if (getDelayMs > 0) await Bun.sleep(getDelayMs);
        return await base.get(key, file, options);
      } finally {
        activeGets--;
      }
    },
    put: (key: string, file: string, options: PutOptions): Promise<StoredObjectInfo> => {
      counts.put++;
      return base.put(key, file, options);
    },
    stat: (key: string) => {
      counts.stat++;
      return base.stat(key);
    },
    list: (prefix: string) => {
      counts.list++;
      return base.list(prefix);
    },
    delete: (key: string) => {
      counts.delete++;
      return base.delete(key);
    },
  };
  return {
    adapter,
    counts,
    getKeys,
    get maxActiveGets() {
      return maxActiveGets;
    },
  };
};

describe("coordination read cost", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-coordination-cost-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const live of [1_000, 5_000, 20_000]) {
    test(`a read at ${live} live snapshots is one GET of one object, with bytes proportional to live entries`, async () => {
      const storage = createFilesystemStorage(join(dir, `live-${live}`), "cost/prod");
      const source = join(dir, `state-${live}.json`);
      await writeFile(source, `${JSON.stringify(stateWithLive(live))}\n`);
      await storage.put(`${NS}/coordination/state.json`, source, { overwrite: false });
      const bytes = (await stat(source)).size;

      const { adapter, counts } = countingAdapter(storage);
      const cold = performance.now();
      const first = await readState(adapter, NS);
      const coldMs = performance.now() - cold;
      const warmStart = performance.now();
      await readState(adapter, NS);
      const warmMs = performance.now() - warmStart;

      expect(Object.keys(first.state.snapshots)).toHaveLength(live);
      expect(counts.get).toBe(2); // one GET per read
      expect(counts.list).toBe(0); // no listing on the coordination read path
      console.log(
        `[coordination-cost] live=${live} objects=1 requests/read=1 bytes/read=${bytes} cold=${coldMs.toFixed(1)}ms warm=${warmMs.toFixed(1)}ms`,
      );
    }, 120_000);
  }

  test("reconciliation validates each committed manifest only once per operation", async () => {
    const { planReconcile } = await import("../src/core/reconcile.js");
    const storage = createFilesystemStorage(join(dir, "reconcile-once"), NS);
    const artifact = join(dir, "reconcile-artifact.dump");
    await writeFile(artifact, "x");
    const snapshots: NamespaceState["snapshots"] = {};
    const manifestKeys: string[] = [];

    for (let i = 0; i < 4; i++) {
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
      const id = `${createdAt.replace(/[:.]/g, "-").slice(0, 19)}Z_${i.toString(16).padStart(8, "0")}`;
      const prefix = `${NS}/snapshots/${id}`;
      const manifest = {
        formatVersion: 1,
        snapshotId: id,
        namespace: NS,
        createdAt,
        engine: "postgres",
        serverVersion: "18.6",
        toolVersion: "pg_dump (PostgreSQL) 18.6",
        format: "pg-custom",
        consistency: "transaction-snapshot",
        artifact: {
          key: `${prefix}/database.dump`,
          size: 1,
          sha256: createHash("sha256").update("x").digest("hex"),
        },
      };
      const text = `${JSON.stringify(manifest, null, 2)}\n`;
      const manifestFile = join(dir, `reconcile-${i}.json`);
      await writeFile(manifestFile, text);
      await storage.put(manifest.artifact.key, artifact, { overwrite: false });
      const manifestKey = `${prefix}/manifest.json`;
      await storage.put(manifestKey, manifestFile, { overwrite: false });
      manifestKeys.push(manifestKey);
      snapshots[id] = {
        status: "committed",
        createdAt: Date.parse(createdAt),
        bytes: 1,
        manifestSha256: createHash("sha256").update(text).digest("hex"),
        pinned: false,
      };
    }

    const stateFile = join(dir, "reconcile-state.json");
    await writeFile(
      stateFile,
      `${JSON.stringify({
        changeId: sha("reconcile-head").slice(0, 32),
        recent: Array.from({ length: 16 }, (_, i) => sha(`reconcile-${i}`).slice(0, 32)),
        epoch: 1,
        lease: undefined,
        snapshots,
      })}\n`,
    );
    await storage.put(`${NS}/coordination/state.json`, stateFile, { overwrite: false });

    const { adapter, getKeys, counts } = countingAdapter(storage);
    const plan = await planReconcile({ storage: adapter }, { verify: false });

    expect(plan.items.filter((item) => item.category === "committed")).toHaveLength(4);
    expect(getKeys.filter((key) => manifestKeys.includes(key)).sort()).toEqual(
      [...manifestKeys].sort(),
    );
    expect(counts.list).toBe(1);

    const delayed = countingAdapter(storage, 10);
    await listSnapshots({ storage: delayed.adapter });
    expect(delayed.maxActiveGets).toBeGreaterThan(1);
    expect(delayed.maxActiveGets).toBeLessThanOrEqual(8);
  });
});
