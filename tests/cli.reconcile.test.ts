import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, test } from "bun:test";
import {
  acquireLease,
  type LeaseContext,
  readState,
  releaseLease,
} from "../src/core/coordination.js";
import type { BackupManifest } from "../src/core/manifest.js";
import {
  applyReconcile,
  needsOperator,
  type ReconcileCategory,
  type ReconcilePlan,
  planReconcile,
} from "../src/core/reconcile.js";
import { listSnapshots, type SnapshotContext } from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { runDoctor } from "../src/doctor/doctor.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { FileR2Model, createModelRoot, protocolStorage, r2Adapter } from "./r2-support.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const run = promisify(execFile);
const CLI = join(import.meta.dir, "..", "src", "cli", "index.ts");
const NS = "cli/reconcile";
const NOW = Date.now();
const ids = {
  committed: snapshotIdAt("2026-11-20T02:00:00Z"),
  pinned: snapshotIdAt("2026-11-21T02:00:00Z"),
  ambiguous: snapshotIdAt("2026-11-10T02:00:00Z"),
  intervention: snapshotIdAt("2026-11-11T02:00:00Z"),
  reclaimable: snapshotIdAt("2026-11-12T02:00:00Z"),
  aborted: snapshotIdAt("2026-11-13T02:00:00Z"),
  orphan: snapshotIdAt("2026-11-14T02:00:00Z"),
  pending: snapshotIdAt("2026-11-15T02:00:00Z"),
  /** Created now: inside the 24-hour incomplete grace. */
  withinGrace: snapshotIdAt(new Date(NOW).toISOString()),
};
const CATEGORIES: ReconcileCategory[] = [
  "committed",
  "pending",
  "ambiguous",
  "incompleteUploads",
  "aborted",
  "orphans",
  "reclaimable",
  "intervention",
];
const keyOf = (id: string) => `${NS}/snapshots/${id}/database.dump`;
const created: string[] = [];
let seq = 0;

type Result = { code: number; stdout: string; stderr: string };
const settle = (promise: Promise<{ stdout: string; stderr: string }>): Promise<Result> =>
  promise.then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e: { code: number; stdout: string; stderr: string }) => ({
      code: e.code,
      stdout: e.stdout,
      stderr: e.stderr,
    }),
  );

/** Non-interactive by construction: the child's stdin is a pipe, not a terminal. */
const cli = (root: string, args: string[]): Promise<Result> =>
  settle(run(process.execPath, [CLI, ...args, "--storage-dir", root, "--namespace", NS]));

const manifestFor = (
  id: string,
  body: Buffer,
  sha = createHash("sha256").update(body).digest("hex"),
) => {
  const manifest: BackupManifest = {
    formatVersion: 1,
    snapshotId: id,
    namespace: NS,
    createdAt: new Date(Date.parse(`${id.slice(0, 10)}T02:00:00Z`)).toISOString(),
    engine: "postgres",
    serverVersion: "18.6",
    toolVersion: "pg_dump (PostgreSQL) 18.6",
    format: "pg-custom",
    consistency: "transaction-snapshot",
    artifact: { key: keyOf(id), size: body.length, sha256: sha },
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
};

/**
 * One namespace with every category: committed, pinned, verified ambiguous, mismatched landed (intervention),
 * reclaimable, fenced abort, confirmed orphan, orphan within grace. `livePending` keeps the lease held, with one
 * reservation whose upload window is open.
 */
const build = async (options: { livePending?: boolean } = {}) => {
  const dir = await mkdtemp(join(tmpdir(), "pb-reconcile-"));
  created.push(dir);
  const root = join(dir, "storage");
  const storage = createFilesystemStorage(root, NS);
  const put = async (key: string, body: Buffer) => {
    const file = join(dir, `obj-${++seq}`);
    await writeFile(file, body);
    await storage.put(key, file, { overwrite: false });
  };
  await writeSyntheticSnapshot(storage, dir, {
    namespace: NS,
    id: ids.committed,
    createdAt: "2026-11-20T02:00:00.000Z",
    bytes: 1_000,
  });
  await writeSyntheticSnapshot(storage, dir, {
    namespace: NS,
    id: ids.pinned,
    createdAt: "2026-11-21T02:00:00.000Z",
    bytes: 1_000,
    pinned: true,
  });

  const leaseCtx: LeaseContext = { storage, namespace: NS };
  const lease = await acquireLease(leaseCtx, "reconcile-fixture", 600_000);
  const body = Buffer.alloc(700, 3);
  const mismatched = Buffer.alloc(700, 4);
  const past = 1;

  await put(keyOf(ids.ambiguous), body);
  await lease.record({
    type: "reserve",
    snapshotId: ids.ambiguous,
    bytes: 700,
    reservedUntil: past,
    manifest: manifestFor(ids.ambiguous, body),
  });
  await put(keyOf(ids.intervention), mismatched);
  await lease.record({
    type: "reserve",
    snapshotId: ids.intervention,
    bytes: 700,
    reservedUntil: past,
    manifest: manifestFor(ids.intervention, body),
  });
  await lease.record({
    type: "reserve",
    snapshotId: ids.reclaimable,
    bytes: 900,
    reservedUntil: past,
    manifest: manifestFor(ids.reclaimable, body),
  });
  await put(keyOf(ids.aborted), Buffer.alloc(0));
  await put(keyOf(ids.orphan), Buffer.alloc(500, 5));
  await put(keyOf(ids.withinGrace), Buffer.alloc(500, 6));
  if (options.livePending) {
    await lease.record({
      type: "reserve",
      snapshotId: ids.pending,
      bytes: 800,
      reservedUntil: NOW + 3_600_000,
      manifest: manifestFor(ids.pending, body),
    });
  } else {
    await releaseLease(leaseCtx, lease);
  }
  return { dir, root, storage };
};

/** Wraps an adapter and records every mutating call. Reads pass through unchanged. */
const spied = (storage: BackupStorageAdapter) => {
  const mutations: string[] = [];
  const wrapped: BackupStorageAdapter = {
    ...storage,
    put: (key, file, options) => {
      mutations.push(`put ${key}`);
      return storage.put(key, file, options);
    },
    delete: (key) => {
      mutations.push(`delete ${key}`);
      return storage.delete(key);
    },
  };
  return { storage: wrapped, mutations };
};

const ctxOf = (storage: BackupStorageAdapter, maxBytes?: number): SnapshotContext => ({
  storage: { ...storage, namespace: NS },

  maxBytes,
});

const byCategory = (plan: ReconcilePlan) =>
  Object.fromEntries(
    CATEGORIES.map((category) => [
      category,
      plan.items
        .filter((item) => item.category === category)
        .map((item) => item.id)
        .sort(),
    ]),
  ) as Record<ReconcileCategory, string[]>;

/** Every file under the root with its size and mtime. Any write changes the result. */
const treeOf = async (root: string): Promise<string[]> => {
  const rows: string[] = [];
  for (const rel of (await readdir(root, { recursive: true })).sort()) {
    const info = await stat(join(root, rel));
    if (info.isFile()) rows.push(`${rel}:${info.size}:${info.mtimeMs}`);
  }
  return rows;
};

afterAll(async () => {
  for (const dir of created) await rm(dir, { recursive: true, force: true });
});

describe("payload-backups reconcile: classification", () => {
  test("preview names every category with its exact heading, and the JSON plan agrees", async () => {
    const { root } = await build();
    const text = await cli(root, ["reconcile", "--dry-run"]);
    expect(text.code).toBe(0);
    for (const heading of [
      "Committed artifacts: 2",
      "Pending uploads: 0",
      "Ambiguous uploads: 1",
      "Incomplete multipart uploads: not observable on this adapter",
      "Aborted: 1",
      "Confirmed orphan artifacts: 1",
      "Reclaimable reservations: 1",
      "Reservations requiring operator intervention: 1",
      "Orphans within the incomplete grace: 1",
      "Dry run: nothing changed.",
    ]) {
      expect(text.stdout).toContain(heading);
    }
    expect(text.stdout).toContain("fix: 1. Copy the object at");

    const json = await cli(root, ["reconcile", "--dry-run", "--json"]);
    const plan = JSON.parse(json.stdout) as ReconcilePlan;
    expect(plan.uploadsObservable).toBe(false);
    expect(plan.items.find((item) => item.id === ids.reclaimable)?.category).toBe("reclaimable");
  });

  test("a held lease makes a reservation with an open upload window pending, and nothing is applied", async () => {
    const { storage } = await build({ livePending: true });
    const plan = await planReconcile(ctxOf(storage), { verify: true });
    expect(plan.leaseHeld).toBe(true);
    expect(byCategory(plan).pending).toEqual([ids.pending]);
    expect(plan.refusal).toContain("lease");
  });

  test("an empty multipart listing does not make an absent reservation reclaimable", async () => {
    const { storage } = await build();
    const multipartStorage: BackupStorageAdapter = {
      ...storage,
      listUploads: async function* () {},
      abortUploads: async () => true,
    };
    const plan = await planReconcile(ctxOf(multipartStorage), { verify: true });
    const reservation = plan.items.find((item) => item.id === ids.reclaimable);

    expect(reservation?.category).toBe("intervention");
    expect(reservation?.actionable).toBe(false);
    expect(reservation?.detail).toContain("reservation stays charged");
    expect(reservation?.procedure).toContain("Abort the in-progress multipart upload");

    await applyReconcile(ctxOf(multipartStorage), plan);
    const after = await planReconcile(ctxOf(multipartStorage), { verify: true });
    expect(after.items.find((item) => item.id === ids.reclaimable)?.category).toBe("intervention");
    expect(needsOperator(after)).toBe(true);
  });

  test("an interrupted delete is reported separately and finished by apply", async () => {
    const { storage } = await build();
    const { state } = await readState(storage, NS);
    expect(state.snapshots[ids.committed]?.status).toBe("committed");
    const lease = await acquireLease({ storage, namespace: NS }, "delete-fixture", 600_000);
    await lease.record({ type: "delete", snapshotId: ids.committed });
    await releaseLease({ storage, namespace: NS }, lease);
    const plan = await planReconcile(ctxOf(storage), { verify: false });
    expect(plan.interruptedDeletes).toEqual([ids.committed]);
  });
});

describe("payload-backups reconcile: writes", () => {
  test("--dry-run writes nothing: the tree is unchanged and the storage spy sees no mutation", async () => {
    const { root, storage } = await build();
    const before = await treeOf(root);
    const spy = spied(storage);
    await planReconcile(ctxOf(spy.storage), { verify: true });
    expect(spy.mutations).toEqual([]);
    const result = await cli(root, ["reconcile", "--dry-run", "--yes"]);
    expect(result.code).toBe(0);
    expect(await treeOf(root)).toEqual(before);
  });

  test("without a terminal and without --yes the run refuses with exit 2 and names --yes or --dry-run", async () => {
    const { root } = await build();
    const before = await treeOf(root);
    const result = await cli(root, ["reconcile"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--yes");
    expect(result.stderr).toContain("--dry-run");
    expect(await treeOf(root)).toEqual(before);
  });

  test("--yes applies the safe items, skips the refused intervention item, and exits 1 with its procedure", async () => {
    const { root, storage } = await build();
    const result = await cli(root, ["reconcile", "--yes"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Copy the object at");

    const categories = byCategory(await planReconcile(ctxOf(storage), { verify: true }));
    expect(categories.intervention).toEqual([ids.intervention]);
    expect(categories.reclaimable).toEqual([]);
    expect(categories.ambiguous).toEqual([]);
    // The confirmed orphan is gone; the one inside the grace stays.
    expect(categories.orphans).toEqual([ids.withinGrace]);
    expect(categories.committed).toEqual([ids.committed, ids.pinned, ids.ambiguous].sort());
    expect(categories.aborted).toEqual([ids.aborted, ids.reclaimable].sort());
    // The mismatched artifact is still there, still charged, and its reservation is still open.
    expect((await storage.stat(keyOf(ids.intervention)))?.size).toBe(700);
    expect((await readState(storage, NS)).state.snapshots[ids.intervention]?.status).toBe(
      "reserved",
    );
  });

  test("committed and pinned snapshots are never touched by apply", async () => {
    const { storage } = await build();
    const spy = spied(storage);
    await applyReconcile(ctxOf(spy.storage), await planReconcile(ctxOf(storage), { verify: true }));
    expect(spy.mutations.some((m) => m.includes(ids.committed) || m.includes(ids.pinned))).toBe(
      false,
    );
    const { completed } = await listSnapshots(ctxOf(storage));
    expect(completed.map((r) => r.manifest.snapshotId).sort()).toEqual(
      [ids.committed, ids.pinned, ids.ambiguous].sort(),
    );
    expect(completed.find((r) => r.manifest.snapshotId === ids.pinned)?.pinned).toBe(true);
  });

  test("an orphan is removed only after the incomplete grace has passed", async () => {
    const { storage } = await build();
    const plan = await planReconcile(ctxOf(storage), { verify: false });
    expect(plan.items.find((item) => item.id === ids.withinGrace)?.actionable).toBe(false);
    expect(plan.items.find((item) => item.id === ids.orphan)?.actionable).toBe(true);

    await applyReconcile(ctxOf(storage), plan);
    expect(await storage.stat(keyOf(ids.orphan))).toBeNull();
    expect(await storage.stat(keyOf(ids.withinGrace))).not.toBeNull();

    const laterCtx = { ...ctxOf(storage), now: () => new Date(NOW + 25 * 3_600_000) };
    await applyReconcile(laterCtx, await planReconcile(laterCtx, { verify: false }));
    expect(await storage.stat(keyOf(ids.withinGrace))).toBeNull();
  });

  test("capacity exhaustion refuses with exit 2 and deletes nothing", async () => {
    const { root, storage } = await build();
    const measured = await planReconcile(ctxOf(storage), { verify: false });
    const used = measured.occupiedBytes + measured.reservedBytes;
    const before = await treeOf(root);
    const result = await cli(root, ["reconcile", "--yes", "--max-bytes", String(used)]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("headroom");
    expect(result.stderr).toContain("deletes no history");
    expect(await treeOf(root)).toEqual(before);
  });

  test("running reconcile twice gives the same classification, and the second run removes nothing", async () => {
    const { root, storage } = await build();
    const first = await cli(root, ["reconcile", "--yes", "--json"]);
    expect(first.code).toBe(1);
    const afterFirst = await treeOf(root);
    const classifiedFirst = byCategory(await planReconcile(ctxOf(storage), { verify: true }));

    const spy = spied(storage);
    await applyReconcile(ctxOf(spy.storage), await planReconcile(ctxOf(storage), { verify: true }));
    expect(spy.mutations).toEqual([]);

    const second = await cli(root, ["reconcile", "--yes", "--json"]);
    expect(second.code).toBe(1);
    expect(JSON.parse(second.stdout).applied).toBe(false);
    expect(await treeOf(root)).toEqual(afterFirst);
    expect(byCategory(await planReconcile(ctxOf(storage), { verify: true }))).toEqual(
      classifiedFirst,
    );
  });
});

describe("payload-backups doctor: read-only reconcile diagnostics", () => {
  test("doctor counts the unresolved categories, fails on intervention, and writes nothing", async () => {
    const { root, storage } = await build();
    const spy = spied(storage);
    const checks = await runDoctor({
      storageRoot: root,
      storage: { ...spy.storage, namespace: NS },
    });
    const reconcile = checks.find((check) => check.name === "reconcile");
    expect(reconcile?.status).toBe("fail");
    expect(reconcile?.message).toContain("ambiguous 1");
    expect(reconcile?.message).toContain("intervention 1");
    expect(reconcile?.remediation).toContain("payload-backups reconcile --dry-run");
    expect(spy.mutations).toEqual([]);
  });
});

describe("payload-backups reconcile: multipart listing (R2 model)", () => {
  test("an open upload for an orphan key is listed, aborted on apply, and then gone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pb-reconcile-r2-"));
    created.push(dir);
    const root = join(dir, "model");
    await createModelRoot(root);
    const model = new FileR2Model(root);
    const storage = protocolStorage(r2Adapter(model).storage);
    const id = snapshotIdAt("2026-11-14T02:00:00Z");
    await model.createUpload(keyOf(id));

    const plan = await planReconcile(ctxOf(storage), { verify: true });
    expect(plan.uploadsObservable).toBe(true);
    expect(byCategory(plan).incompleteUploads).toEqual([id]);

    await applyReconcile(ctxOf(storage), plan);
    expect(await model.openUploads()).toBe(0);
    expect(
      byCategory(await planReconcile(ctxOf(storage), { verify: true })).incompleteUploads,
    ).toEqual([]);
  });
});
