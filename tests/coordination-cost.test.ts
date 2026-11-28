import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type NamespaceState, readState } from "../src/core/coordination.js";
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

const countingAdapter = (base: BackupStorageAdapter) => {
  const counts = { get: 0, list: 0, put: 0, stat: 0, delete: 0 };
  const adapter: BackupStorageAdapter = {
    ...base,
    get: (key: string, file: string, options?: { signal?: AbortSignal }) => {
      counts.get++;
      return base.get(key, file, options);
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
  return { adapter, counts };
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
      const storage = createFilesystemStorage(join(dir, `live-${live}`));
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
});
