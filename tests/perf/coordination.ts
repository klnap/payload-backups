import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readState, withLease } from "../../src/core/coordination.js";
import { planReconcile } from "../../src/core/reconcile.js";
import {
  createSnapshot,
  listSnapshots,
  pinSnapshot,
  planPrune,
  reserveAfterCommit,
  type SnapshotContext,
} from "../../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../../src/core/storage.js";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";

// Opt-in coordination benchmark on the filesystem adapter. `build` runs real snapshot write cycles
// (dump, reserve, upload, commit, pin); each write rewrites the whole state, so it is practical only
// up to about 1,000 snapshots. `synth` writes one valid current-protocol state with N committed
// snapshots for large read measurements. `read` measures the one-object read. `profile` creates a
// valid synthetic history with on-disk manifests and measures listing, prune planning, and a CAS pin.
//   bun tests/perf/coordination.ts build <dir> <sourceUrl> <checkpointCsv>
//   bun tests/perf/coordination.ts synth <dir> <N>
//   bun tests/perf/coordination.ts read <dir>
//   bun tests/perf/coordination.ts profile <dir> <N>
const [mode, dir, sourceUrl, checkpointCsv] = process.argv.slice(2);
const NAMESPACE = "perf/coord";
const simulatedGetDelayMs = Number(process.env.PERF_STORAGE_GET_DELAY_MS ?? "0");
if (
  !Number.isSafeInteger(simulatedGetDelayMs) ||
  simulatedGetDelayMs < 0 ||
  simulatedGetDelayMs > 1_000
)
  throw new Error("PERF_STORAGE_GET_DELAY_MS must be an integer from 0 to 1000");
/** Wraps a storage adapter and counts the requests it receives. */
const countingStorage = (storage: BackupStorageAdapter) => {
  const counts = { list: 0, get: 0, maxConcurrentGets: 0, stat: 0, put: 0, delete: 0 };
  let activeGets = 0;
  const wrapped: BackupStorageAdapter = {
    ...storage,
    put(key, file, options) {
      counts.put += 1;
      return storage.put(key, file, options);
    },
    async get(key, file, options) {
      counts.get += 1;
      activeGets += 1;
      counts.maxConcurrentGets = Math.max(counts.maxConcurrentGets, activeGets);
      try {
        if (simulatedGetDelayMs > 0) await Bun.sleep(simulatedGetDelayMs);
        return await storage.get(key, file, options);
      } finally {
        activeGets -= 1;
      }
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
  storage: createFilesystemStorage(root, NAMESPACE),
});

const measureState = async (root: string) => {
  const { state } = await readState(createFilesystemStorage(root, NAMESPACE), NAMESPACE);
  const committed = Object.values(state.snapshots).filter(
    (entry) => entry.status === "committed",
  ).length;
  const stateObject = await createFilesystemStorage(root, NAMESPACE).stat(
    `${NAMESPACE}/coordination/state.json`,
  );
  return {
    committed,
    stateObjects: stateObject ? 1 : 0,
    stateBytes: stateObject?.size ?? 0,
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
  const state = {
    changeId: "a".repeat(32),
    recent: Array.from({ length: 16 }, (_, i) => (i + 1).toString(16).padStart(32, "0")),
    epoch: 1,
    lease: undefined,
    snapshots,
  };
  const file = `${dir}.state.json`;
  await Bun.write(file, `${JSON.stringify(state)}\n`);
  await createFilesystemStorage(dir, NAMESPACE).put(`${NAMESPACE}/coordination/state.json`, file, {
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
  const { wrapped, counts } = countingStorage(createFilesystemStorage(dir, NAMESPACE));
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
} else if (mode === "profile") {
  const count = Number(sourceUrl);
  if (!Number.isSafeInteger(count) || count < 10 || count > 5_000)
    throw new Error("profile count must be an integer from 10 to 5000");
  const storage = createFilesystemStorage(dir, NAMESPACE);
  const snapshots: Record<string, unknown> = {};
  const base = Date.UTC(2020, 0, 1);
  const manifestDir = join(dir, ".profile-manifests");
  await mkdir(manifestDir, { recursive: true });
  const artifactsDir = join(dir, ".profile-artifacts");
  await mkdir(artifactsDir, { recursive: true });
  const artifactFile = join(artifactsDir, "artifact.dump");
  await writeFile(artifactFile, Buffer.alloc(1024, 7));
  const artifactSha256 = createHash("sha256").update(Buffer.alloc(1024, 7)).digest("hex");
  const manifestRows: Array<{ id: string; path: string }> = [];
  const epochIds = Array.from({ length: 16 }, (_, i) => (i + 1).toString(16).padStart(32, "0"));
  for (let i = 0; i < count; i++) {
    const createdAt = new Date(base + i * 60_000).toISOString();
    const id = `${createdAt.replace(/[:.]/g, "-").slice(0, 19)}Z_${i.toString(16).padStart(8, "0")}`;
    const prefix = `${NAMESPACE}/snapshots/${id}`;
    const manifest = {
      formatVersion: 1,
      snapshotId: id,
      namespace: NAMESPACE,
      createdAt,
      engine: "postgres",
      serverVersion: "18.6",
      toolVersion: "pg_dump (PostgreSQL) 18.6",
      format: "pg-custom",
      consistency: "transaction-snapshot",
      artifact: { key: `${prefix}/database.dump`, size: 1024, sha256: artifactSha256 },
    };
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestPath = join(manifestDir, `${i}.json`);
    await writeFile(manifestPath, text);
    await storage.put(`${prefix}/database.dump`, artifactFile, { overwrite: false });
    await storage.put(`${prefix}/manifest.json`, manifestPath, { overwrite: false });
    snapshots[id] = {
      status: "committed",
      createdAt: Date.parse(createdAt),
      bytes: 1024,
      manifestSha256: createHash("sha256").update(text).digest("hex"),
      pinned: i % 20 === 0,
    };
    manifestRows.push({ id, path: manifestPath });
  }
  const reservationId = "2026-12-01T00-00-00Z_ffffabcd";
  snapshots[reservationId] = {
    status: "reserved",
    createdAt: Date.now(),
    bytes: 2_097_152,
    reservedUntil: Date.now() + 60 * 60 * 1000,
    pinned: false,
  };
  const state = {
    changeId: createHash("sha256").update("profile-head").digest("hex").slice(0, 32),
    recent: epochIds,
    epoch: 1,
    lease: undefined,
    snapshots,
  };
  const statePath = join(dir, ".profile-state.json");
  await writeFile(statePath, `${JSON.stringify(state)}\n`);
  await storage.put(`${NAMESPACE}/coordination/state.json`, statePath, { overwrite: false });

  const measure = async (
    label: string,
    operation: (wrapped: BackupStorageAdapter) => Promise<unknown>,
  ) => {
    const { wrapped, counts } = countingStorage(createFilesystemStorage(dir, NAMESPACE));
    const started = performance.now();
    const beforeCpu = process.cpuUsage();
    const beforeRss = process.memoryUsage().rss;
    let peakRss = beforeRss;
    const sampler = setInterval(() => {
      peakRss = Math.max(peakRss, process.memoryUsage().rss);
    }, 10);
    let value: unknown;
    try {
      value = await operation(wrapped);
    } finally {
      clearInterval(sampler);
    }
    const elapsedMs = performance.now() - started;
    const cpu = process.cpuUsage(beforeCpu);
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
    return {
      label,
      elapsedMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      rssPeakBytes: peakRss,
      requests: counts,
      result: value,
    };
  };
  const listing = await measure("listSnapshots", async (wrapped) => {
    return (await listSnapshots({ storage: wrapped })).completed.length;
  });
  const pruning = await measure("planPrune", async (wrapped) => {
    return (await planPrune({ storage: wrapped })).delete.length;
  });
  const capacity = await measure("capacityPlan", async (wrapped) => {
    return withLease(
      { storage: wrapped, namespace: NAMESPACE },
      "profile-capacity",
      60_000,
      async (lease) =>
        (await reserveAfterCommit({ storage: wrapped, maxBytes: 10_000_000_000 }, lease))
          ?.reserveSatisfied,
    );
  });
  const reconciliation = await measure("planReconcile", async (wrapped) => {
    const plan = await planReconcile({ storage: wrapped }, { verify: false });
    return { items: plan.items.length, refusal: plan.refusal };
  });
  const pin = await measure("pinSnapshot", async (wrapped) => {
    await pinSnapshot({ storage: wrapped }, manifestRows.at(-1)!.id);
    return true;
  });
  console.log(
    JSON.stringify({
      count,
      stateBytes: (await measureState(dir)).stateBytes,
      listing,
      pruning,
      capacity,
      reconciliation,
      pin,
    }),
  );
} else {
  throw new Error(`unknown mode "${mode}"`);
}
