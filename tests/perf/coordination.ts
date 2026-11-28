import { readState } from "../../src/core/coordination.js";
import { createSnapshot, pinSnapshot, type SnapshotContext } from "../../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../../src/core/storage.js";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";

// Opt-in coordination benchmark on the filesystem adapter. `build` runs real snapshot write cycles
// (dump, reserve, upload, commit, pin); each write rewrites the whole state, so it is practical only
// up to about 1,000 snapshots. `synth` writes one state version with N committed, pinned snapshots,
// for the 5,000 and 20,000 read measurements. `read` runs readState in a fresh process (cold, then warm).
//   bun tests/perf/coordination.ts build <dir> <sourceUrl> <checkpointCsv>
//   bun tests/perf/coordination.ts synth <dir> <N>
//   bun tests/perf/coordination.ts read <dir>
const [mode, dir, sourceUrl, checkpointCsv] = process.argv.slice(2);
const NAMESPACE = "perf/coord";
/** Wraps a storage adapter and counts the requests it receives. */
const countingStorage = (storage: BackupStorageAdapter) => {
  const counts = { list: 0, get: 0, stat: 0, put: 0, delete: 0 };
  const wrapped: BackupStorageAdapter = {
    ...storage,
    put(key, file, options) {
      counts.put += 1;
      return storage.put(key, file, options);
    },
    get(key, file, options) {
      counts.get += 1;
      return storage.get(key, file, options);
    },
    stat(key) {
      counts.stat += 1;
      return storage.stat(key);
    },
    delete(key) {
      counts.delete += 1;
      return storage.delete(key);
    },
    list(prefix) {
      counts.list += 1;
      return storage.list(prefix);
    },
  };
  return { wrapped, counts };
};

const ctxOf = (root: string): SnapshotContext => ({
  storage: createFilesystemStorage(root),
  namespace: NAMESPACE,
});

const measureState = async (root: string) => {
  const { state } = await readState(createFilesystemStorage(root), NAMESPACE);
  const committed = Object.values(state.snapshots).filter(
    (entry) => entry.status === "committed",
  ).length;
  const stateFile = (
    await Array.fromAsync(createFilesystemStorage(root).list(`${NAMESPACE}/state/`))
  ).sort((a, b) => a.key.localeCompare(b.key));
  return {
    committed,
    stateVersions: stateFile.length,
    latestStateBytes: stateFile.at(-1)?.size ?? 0,
  };
};

if (mode === "synth") {
  // Writes one state version holding N committed, pinned snapshots, with the NamespaceState schema
  // of src/core/coordination.ts. Each write rewrites the whole state, so real cycles to 20,000 are too
  // slow to run here; this measures the read path on the same object shape.
  const count = Number(sourceUrl);
  const snapshots: Record<string, unknown> = {};
  const base = Date.UTC(2026, 0, 1);
  for (let i = 0; i < count; i += 1) {
    const id = `${new Date(base + i * 60_000).toISOString().replace(/[:.]/g, "-").slice(0, 19)}Z_${i.toString(16).padStart(8, "0")}`;
    snapshots[id] = {
      status: "committed",
      createdAt: base + i * 60_000,
      bytes: 24330,
      manifestSha256: i.toString(16).padStart(64, "0"),
      pinned: true,
    };
  }
  const state = { changeId: "synthetic", prevChangeId: "", epoch: 1, lease: undefined, snapshots };
  const file = `${dir}.state.json`;
  await Bun.write(file, `${JSON.stringify(state)}\n`);
  await createFilesystemStorage(dir).put(`${NAMESPACE}/state/000000000001.json`, file, {
    overwrite: false,
  });
  console.log(JSON.stringify({ synthetic: count, stateBytes: Bun.file(file).size }));
} else if (mode === "build") {
  const target = Number(checkpointCsv.split(",").at(-1));
  const checkpoints = new Set(checkpointCsv.split(",").map(Number));
  const ctx = ctxOf(dir);
  for (let i = 1; i <= target; i += 1) {
    const manifest = await createSnapshot(ctx, { connectionString: sourceUrl });
    await pinSnapshot(ctx, manifest.snapshotId);
    if (checkpoints.has(i))
      console.log(JSON.stringify({ checkpoint: i, ...(await measureState(dir)) }));
  }
} else if (mode === "read") {
  const { wrapped, counts } = countingStorage(createFilesystemStorage(dir));
  const cold0 = performance.now();
  await readState(wrapped, NAMESPACE);
  const coldMs = performance.now() - cold0;
  const coldCounts = { ...counts };
  const warm0 = performance.now();
  await readState(wrapped, NAMESPACE);
  const warmMs = performance.now() - warm0;
  console.log(
    JSON.stringify({ coldMs, warmMs, coldRequests: coldCounts, ...(await measureState(dir)) }),
  );
} else {
  throw new Error(`unknown mode "${mode}"`);
}
