import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import {
  acquireLease,
  adoptRetentionPolicy,
  getRetentionPolicy,
  readState,
  releaseLease,
  setRetentionPolicy,
  SKEW_MARGIN_MS,
  LeaseError,
} from "../src/core/coordination.js";
import { runBackupOccurrence } from "../src/core/occurrence.js";
import { createSnapshot, listSnapshots, pruneSnapshots } from "../src/core/snapshots.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { requireValue } from "./support/require-value.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const makeStorage = async (namespace: string) => {
  const root = await mkdtemp(join(tmpdir(), "pb-retention-coordination-"));
  roots.push(root);
  return { root, storage: createFilesystemStorage(join(root, "objects"), namespace) };
};

const seed = async (
  storage: ReturnType<typeof createFilesystemStorage>,
  root: string,
  namespace: string,
) => {
  const ids: string[] = [];
  for (let day = 1; day <= 5; day++) {
    const createdAt = `2026-03-0${day}T12:00:00.000Z`;
    const id = snapshotIdAt(createdAt, String(day).padStart(8, "0"));
    ids.push(id);
    await writeSyntheticSnapshot(storage, root, {
      namespace,
      id,
      createdAt,
      bytes: 48,
      pinned: day === 1,
    });
  }
  return ids;
};

const rewriteAsPublished020State = async (
  storage: ReturnType<typeof createFilesystemStorage>,
  namespace: string,
  options: { expiredLease?: boolean } = {},
) => {
  const head = await readState(storage, namespace);
  const legacy = { ...head.state } as Record<string, unknown>;
  delete legacy.protocolVersion;
  delete legacy.retentionPolicy;
  delete legacy.retentionRevision;
  legacy.changeId = String(legacy.changeId).replace(/^v2-/, "");
  legacy.recent = (legacy.recent as string[]).map((id) => id.replace(/^v2-/, ""));
  if (options.expiredLease) {
    const now = Date.now();
    legacy.lease = {
      owner: "interrupted-adoption",
      token: "a".repeat(32),
      acquiredAt: now - SKEW_MARGIN_MS - 2_000,
      expiresAt: now - SKEW_MARGIN_MS - 1_000,
      released: false,
    };
  }
  const file = join(requireValue(roots.at(-1)), "legacy-state.json");
  await writeFile(file, `${JSON.stringify(legacy)}\n`);
  await storage.put(`${namespace}/coordination/state.json`, file, {
    ifMatch: requireValue(head.etag),
  });
};

test("first policy adoption on a new namespace writes valid coordination state", async () => {
  const namespace = "policy/new-adoption";
  const { storage } = await makeStorage(namespace);
  const selected = { daily: 0, weekly: 0, monthly: 0 };

  await expect(
    adoptRetentionPolicy({ storage, namespace }, "operator", 60_000, selected),
  ).resolves.toEqual({ policy: selected, revision: 1 });
  await expect(getRetentionPolicy({ storage, namespace })).resolves.toMatchObject({
    policy: selected,
    revision: 1,
    protocolVersion: 2,
  });
  await expect(pruneSnapshots({ storage, retention: selected })).resolves.toBeDefined();
});

test("legacy 0.2.0 state requires deliberate adoption; adoption fences old readers and preserves snapshots", async () => {
  const namespace = "policy/migrate";
  const { root, storage } = await makeStorage(namespace);
  const ids = await seed(storage, root, namespace);
  await rewriteAsPublished020State(storage, namespace, { expiredLease: true });

  await expect(
    pruneSnapshots({ storage, retention: { daily: 0, weekly: 0, monthly: 0 } }),
  ).rejects.toMatchObject({ code: "migration-required" });
  expect((await listSnapshots({ storage })).completed).toHaveLength(5);

  const selected = { daily: 0, weekly: 0, monthly: 0 };
  await expect(
    adoptRetentionPolicy({ storage, namespace }, "operator", 60_000, selected),
  ).resolves.toEqual({ policy: selected, revision: 1 });
  const state = (await readState(storage, namespace)).state;
  expect(state).toMatchObject({
    protocolVersion: 2,
    retentionPolicy: selected,
    retentionRevision: 1,
  });
  // Published 0.2.0's parser accepts only 32 lowercase hex characters for changeId.
  expect(state.changeId).toMatch(/^v2-[a-f0-9]{32}$/);
  expect(/^[a-f0-9]{32}$/.test(state.changeId)).toBe(false);

  expect(await pruneSnapshots({ storage, retention: selected })).toEqual([requireValue(ids[1])]);
  expect(
    (await listSnapshots({ storage })).completed.map((record) => record.manifest.snapshotId).sort(),
  ).toEqual(ids.filter((_, index) => index !== 1).sort());
});

test("v2 state missing either policy field is malformed and cannot be re-adopted", async () => {
  for (const [index, remove] of [
    [0, ["retentionPolicy"]],
    [1, ["retentionRevision"]],
    [2, ["retentionPolicy", "retentionRevision"]],
  ] as const) {
    const namespace = `policy/corrupt-${index}`;
    const { root, storage } = await makeStorage(namespace);
    const lease = await acquireLease({ storage, namespace }, "initialize", 60_000);
    await releaseLease({ storage, namespace }, lease);
    const head = await readState(storage, namespace);
    const malformed = { ...head.state } as Record<string, unknown>;
    for (const field of remove) delete malformed[field];
    const file = join(root, "malformed-state.json");
    await writeFile(file, JSON.stringify(malformed));
    const key = `${namespace}/coordination/state.json`;
    await storage.put(key, file, { ifMatch: requireValue(head.etag) });
    const corruptedEtag = (await storage.stat(key))?.etag;

    await expect(getRetentionPolicy({ storage, namespace })).rejects.toThrow(
      "Malformed coordination state",
    );
    await expect(
      adoptRetentionPolicy({ storage, namespace }, "operator", 60_000, {
        daily: 0,
        weekly: 0,
        monthly: 0,
      }),
    ).rejects.toThrow("Malformed coordination state");
    expect((await storage.stat(key))?.etag).toBe(corruptedEtag);
  }
});

test("a mismatched runner cannot prune; policy changes require the revision an operator inspected", async () => {
  const namespace = "policy/conflict";
  const { root, storage } = await makeStorage(namespace);
  const long = { daily: 14, weekly: 8, monthly: 24 };
  const ids: string[] = [];
  for (let day = 1; day <= 5; day++) {
    const createdAt = `2026-04-0${day}T12:00:00.000Z`;
    const id = snapshotIdAt(createdAt, String(day).padStart(8, "0"));
    ids.push(id);
    await writeSyntheticSnapshot(storage, root, {
      namespace,
      id,
      createdAt,
      bytes: 48,
      pinned: day === 1,
      retentionPolicy: long,
    });
  }
  const shorter = { daily: 0, weekly: 0, monthly: 0 };
  await expect(pruneSnapshots({ storage, retention: shorter })).rejects.toMatchObject({
    code: "retention-policy-conflict",
  });
  await expect(
    createSnapshot(
      { storage, retention: shorter },
      {
        connectionString: "postgres://backup@127.0.0.1/unused",
      },
    ),
  ).rejects.toMatchObject({ code: "retention-policy-conflict" });
  expect((await listSnapshots({ storage })).completed).toHaveLength(5);
  for (const id of ids)
    expect(await storage.stat(`${namespace}/snapshots/${id}/database.dump`)).not.toBeNull();

  await setRetentionPolicy({ storage, namespace }, "operator", 60_000, shorter, 1);
  await expect(
    setRetentionPolicy({ storage, namespace }, "operator", 60_000, long, 1),
  ).rejects.toMatchObject({ code: "retention-policy-revision" });
  expect(await getRetentionPolicy({ storage, namespace })).toMatchObject({
    protocolVersion: 2,
    policy: shorter,
    revision: 2,
  });
  await expect(pruneSnapshots({ storage, retention: shorter })).resolves.toHaveLength(1);
  const remaining = (await listSnapshots({ storage })).completed.map(
    (record) => record.manifest.snapshotId,
  );
  expect(remaining).toContain(ids[0]); // pinned
  expect(remaining).toContain(ids[2]);
  expect(remaining).toContain(ids[3]);
  expect(remaining).toContain(ids[4]); // newest-three floor
});

test("concurrent first writers cannot establish conflicting policies", async () => {
  const namespace = "policy/initialize";
  const { storage } = await makeStorage(namespace);
  const a = { daily: 14, weekly: 8, monthly: 6 };
  const b = { daily: 7, weekly: 4, monthly: 3 };
  let firstMissingReads = 0;
  let releaseReads!: () => void;
  const bothReadMissing = new Promise<void>((resolve) => {
    releaseReads = resolve;
  });
  const coordinatedStorage = {
    ...storage,
    async get(key: string, destination: string, options?: { signal?: AbortSignal }) {
      try {
        return await storage.get(key, destination, options);
      } catch (error) {
        if (key === `${namespace}/coordination/state.json` && firstMissingReads < 2) {
          firstMissingReads++;
          if (firstMissingReads === 2) releaseReads();
          await bothReadMissing;
        }
        throw error;
      }
    },
  };
  const attempts = await Promise.allSettled([
    acquireLease({ storage: coordinatedStorage, namespace }, "runner-a", 60_000, {
      retentionPolicy: a,
    }),
    acquireLease({ storage: coordinatedStorage, namespace }, "runner-b", 60_000, {
      retentionPolicy: b,
    }),
  ]);
  const winner = attempts.find((result) => result.status === "fulfilled");
  const loser = attempts.find((result) => result.status === "rejected");
  expect(winner?.status).toBe("fulfilled");
  expect(loser?.status).toBe("rejected");
  const winningLease = winner?.status === "fulfilled" ? winner.value : undefined;
  const policy = (await getRetentionPolicy({ storage, namespace })).policy;
  expect(policy && (samePolicy(policy, a) || samePolicy(policy, b))).toBe(true);
  if (winningLease) await releaseLease({ storage, namespace }, winningLease);
  const conflicting = policy && samePolicy(policy, a) ? b : a;
  await expect(
    acquireLease({ storage, namespace }, "runner-loser", 60_000, { retentionPolicy: conflicting }),
  ).rejects.toMatchObject({ code: "retention-policy-conflict" });
});

test("normalized default and partial policies are equivalent, and concurrent revisions cannot overwrite each other", async () => {
  const namespace = "policy/revision-race";
  const { storage } = await makeStorage(namespace);
  const initial = await acquireLease({ storage, namespace }, "partial-default", 60_000, {
    retentionPolicy: { daily: 14 },
  });
  await releaseLease({ storage, namespace }, initial);
  await expect(pruneSnapshots({ storage })).resolves.toEqual([]);

  const a = { daily: 7, weekly: 4, monthly: 12 };
  const b = { daily: 5, weekly: 3, monthly: 9 };
  const results = await Promise.allSettled([
    setRetentionPolicy({ storage, namespace }, "operator-a", 60_000, a, 1),
    setRetentionPolicy({ storage, namespace }, "operator-b", 60_000, b, 1),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  const state = await getRetentionPolicy({ storage, namespace });
  expect(state.revision).toBe(2);
  const winner = requireValue(state.policy);
  const loser = samePolicy(winner, a) ? b : a;
  await expect(
    setRetentionPolicy({ storage, namespace }, "late-operator", 60_000, loser, 1),
  ).rejects.toMatchObject({ code: "retention-policy-revision" });
});

const samePolicy = (
  left: { daily: number; weekly: number; monthly: number },
  right: { daily: number; weekly: number; monthly: number },
) => left.daily === right.daily && left.weekly === right.weekly && left.monthly === right.monthly;

test("a stale lease cannot apply a deletion after policy revision changes", async () => {
  const namespace = "policy/stale";
  const { storage } = await makeStorage(namespace);
  let now = Date.parse("2026-06-01T00:00:00Z");
  const ctx = { storage, namespace, now: () => new Date(now) };
  const policy = { daily: 14, weekly: 8, monthly: 6 };
  const stale = await acquireLease(ctx, "stale-pruner", 1_000, { retentionPolicy: policy });
  expect(await stale.assertRetentionPolicy(policy)).toBe(1);

  now += 1_000 + SKEW_MARGIN_MS + 1;
  const updated = { daily: 7, weekly: 4, monthly: 3 };
  await setRetentionPolicy(ctx, "operator", 60_000, updated, 1);
  await expect(
    stale.record({ type: "delete", snapshotId: "2026-05-01T00-00-00Z_00000001" }, async (state) => {
      if (state.retentionRevision !== 1) throw new Error("stale plan revision");
    }),
  ).rejects.toMatchObject({ code: "lost" });
  expect((await getRetentionPolicy(ctx)).policy).toEqual(updated);
});

test("policy revision cannot advance while an already-recorded deletion is incomplete", async () => {
  const namespace = "policy/deleting";
  const { root, storage } = await makeStorage(namespace);
  const id = snapshotIdAt("2026-07-01T00:00:00.000Z", "00000001");
  await writeSyntheticSnapshot(storage, root, {
    namespace,
    id,
    createdAt: "2026-07-01T00:00:00.000Z",
    bytes: 48,
  });
  const lease = await acquireLease({ storage, namespace }, "delete-test", 60_000);
  expect(await lease.record({ type: "delete", snapshotId: id })).toBe(true);
  await releaseLease({ storage, namespace }, lease);
  await expect(
    setRetentionPolicy(
      { storage, namespace },
      "operator",
      60_000,
      { daily: 7, weekly: 4, monthly: 12 },
      1,
    ),
  ).rejects.toMatchObject({ code: "retention-policy-revision" });
  expect((await getRetentionPolicy({ storage, namespace })).revision).toBe(1);
});

test("an exhausted policy revision is refused before writing coordination state", async () => {
  const namespace = "policy/revision-exhausted";
  const { root, storage } = await makeStorage(namespace);
  const lease = await acquireLease({ storage, namespace }, "initialize", 60_000, {
    retentionPolicy: { daily: 14, weekly: 8, monthly: 6 },
  });
  await releaseLease({ storage, namespace }, lease);

  const head = await readState(storage, namespace);
  const exhausted = { ...head.state, retentionRevision: Number.MAX_SAFE_INTEGER };
  const file = join(root, "revision-exhausted.json");
  await writeFile(file, JSON.stringify(exhausted));
  const key = `${namespace}/coordination/state.json`;
  await storage.put(key, file, { ifMatch: requireValue(head.etag) });
  const exhaustedEtag = (await storage.stat(key))?.etag;

  await expect(
    setRetentionPolicy(
      { storage, namespace },
      "operator",
      60_000,
      { daily: 7, weekly: 4, monthly: 12 },
      Number.MAX_SAFE_INTEGER,
    ),
  ).rejects.toThrow("revision is exhausted");
  expect((await storage.stat(key))?.etag).toBe(exhaustedEtag);
});

test("an interrupted policy write is resolved from the authoritative state", async () => {
  const next = { daily: 7, weekly: 4, monthly: 12 };

  for (const outcome of ["applied-response-lost", "not-applied-response-lost"] as const) {
    const namespace = `policy/interrupted-${outcome}`;
    const { storage: base } = await makeStorage(namespace);
    const initial = await acquireLease({ storage: base, namespace }, "initialize", 60_000, {
      retentionPolicy: { daily: 14, weekly: 8, monthly: 6 },
    });
    await releaseLease({ storage: base, namespace }, initial);

    let injected = false;
    const storage = {
      ...base,
      put: async (key: string, file: string, options: Parameters<typeof base.put>[2]) => {
        const state = JSON.parse(await readFile(file, "utf8")) as {
          retentionRevision?: number;
        };
        const isPolicyChange =
          key === `${namespace}/coordination/state.json` && state.retentionRevision === 2;
        if (isPolicyChange && !injected && outcome === "not-applied-response-lost") {
          injected = true;
          throw new Error("response lost before policy write");
        }
        const result = await base.put(key, file, options);
        if (isPolicyChange && !injected && outcome === "applied-response-lost") {
          injected = true;
          throw new Error("response lost after policy write");
        }
        return result;
      },
    };
    const context = { storage, namespace };

    if (outcome === "applied-response-lost") {
      await expect(setRetentionPolicy(context, "operator", 60_000, next, 1)).resolves.toEqual({
        policy: next,
        revision: 2,
      });
      expect(await getRetentionPolicy(context)).toMatchObject({ policy: next, revision: 2 });
    } else {
      await expect(setRetentionPolicy(context, "operator", 60_000, next, 1)).resolves.toEqual({
        policy: next,
        revision: 2,
      });
      expect(await getRetentionPolicy(context)).toMatchObject({ policy: next, revision: 2 });
    }
    expect(injected).toBe(true);
  }
});

test("a policy conflict clears the occurrence claim so corrected configuration can retry", async () => {
  const namespace = "policy/occurrence-retry";
  const { storage } = await makeStorage(namespace);
  let runs = 0;
  await expect(
    runBackupOccurrence({
      storage,
      occurrenceKey: "scheduled-2026-08-01",
      run: async () => {
        runs++;
        throw new LeaseError("retention-policy-conflict", "runner configuration changed");
      },
    }),
  ).rejects.toMatchObject({ code: "retention-policy-conflict" });
  const remaining = [];
  for await (const item of storage.list(`${namespace}/occurrences/`)) remaining.push(item.key);
  expect(remaining).toEqual([]);

  const retried = await runBackupOccurrence({
    storage,
    occurrenceKey: "scheduled-2026-08-01",
    run: async () => {
      runs++;
      return { snapshotId: "2026-08-01T00-00-00Z_00000001" } as never;
    },
  });
  expect(retried.status).toBe("completed");
  expect(runs).toBe(2);
});
