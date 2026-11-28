import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { acquireLease, LeaseError, readState } from "../src/core/coordination.js";
import { cleanupIncomplete, listSnapshots } from "../src/core/snapshots.js";
import { BackupStorageError } from "../src/core/storage.js";
import { CHILD_BODY, createModelRoot, ctxOf, FileR2Model, NS, publish } from "./r2-support.js";

/**
 * Recovery and cleanup against the R2 model, with real child processes. A child performs holder steps and
 * then sends itself SIGKILL at a named point. The parent then recovers from the authoritative state and the
 * provider listing only. Each scenario is one deterministic schedule.
 *
 * Model: tests/r2-support.ts (file-backed, shared by processes). Documented rules it relies on:
 * https://developers.cloudflare.com/r2/api/s3/conditional-operations/ (conditions evaluated at commit;
 * a create with If-None-Match fails with 412 while the object exists).
 */

/** The reservation charge for a manifest, as in snapshots.ts. */
const MANIFEST_RESERVE = 64 * 1024;
const SUPPORT = new URL("./r2-support.ts", import.meta.url).pathname;
/** A recovering holder runs after the child's lease expired and the skew margin passed. */
const RECOVERY_OFFSET_MS = 2 * 60 * 60 * 1000;
const idOf = (n: number) => `2026-11-28T00-00-0${n}Z_0000000${n}`;

const fixture = async () => {
  const dir = await mkdtemp(join(tmpdir(), "r2-recovery-"));
  const root = join(dir, "model");
  await createModelRoot(root);
  return { dir, root, storage: new FileR2Model(root).adapter() };
};

/** Runs a child holder to its SIGKILL point and checks that the process was killed, not that it returned. */
const killedAt = async (root: string, dir: string, scenario: string, id: string) => {
  const child = Bun.spawn([process.execPath, SUPPORT, root, dir, scenario, id], {
    stdout: "ignore",
    stderr: "pipe",
  });
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
};

const recovering = (storage: ReturnType<FileR2Model["adapter"]>) =>
  ctxOf(storage, () => new Date(Date.now() + RECOVERY_OFFSET_MS));

describe("R2 recovery after SIGKILL", () => {
  test("recovery point a, reservation without artifact: the artifact is fenced and the charge is released", async () => {
    const { dir, root, storage } = await fixture();
    try {
      const id = idOf(1);
      await killedAt(root, dir, "reserved", id);
      const ctx = recovering(storage);

      const before = await listSnapshots(ctx);
      expect(before.totalBytes).toBe(CHILD_BODY.length + MANIFEST_RESERVE);
      expect(before.completed).toEqual([]);

      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect((await readState(storage, NS)).state.snapshots[id]).toBeUndefined();
      expect((await listSnapshots(ctx)).totalBytes).toBe(0);

      // The fence stays: an artifact written late under the same key is refused.
      const late = join(dir, "late.dump");
      await writeFile(late, CHILD_BODY);
      const refused = await storage
        .put(`${NS}/snapshots/${id}/database.dump`, late, { overwrite: false })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(BackupStorageError);
      expect((refused as BackupStorageError).code).toBe("exists");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("recovery point b, artifact without commit: the recovering holder verifies it, writes the manifest and commits", async () => {
    const { dir, root, storage } = await fixture();
    try {
      const id = idOf(2);
      await killedAt(root, dir, "artifact", id);
      const ctx = recovering(storage);

      const before = await listSnapshots(ctx);
      expect(before.completed).toEqual([]);
      expect(before.totalBytes).toBe(CHILD_BODY.length + MANIFEST_RESERVE);

      expect(await cleanupIncomplete(ctx)).toEqual([]);
      const after = await listSnapshots(ctx);
      expect(after.completed.map((r) => r.manifest.snapshotId)).toEqual([id]);
      expect(after.reservedBytes).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("recovery point c, commit without the holder knowing: the snapshot is published and nothing is removed", async () => {
    const { dir, root, storage } = await fixture();
    try {
      const id = idOf(3);
      await killedAt(root, dir, "committed", id);
      const ctx = recovering(storage);

      expect((await listSnapshots(ctx)).completed.map((r) => r.manifest.snapshotId)).toEqual([id]);
      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect((await listSnapshots(ctx)).completed.map((r) => r.manifest.snapshotId)).toEqual([id]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a delete killed after its artifact is removed is finished by cleanup and leaves other committed snapshots intact", async () => {
    const { dir, root, storage } = await fixture();
    try {
      for (const n of [1, 2, 3, 4])
        await publish(storage, dir, idOf(n), `body-${n}-${"y".repeat(500)}`);
      await killedAt(root, dir, "delete-killed", idOf(1));
      const ctx = recovering(storage);

      expect((await readState(storage, NS)).state.snapshots[idOf(1)]?.status).toBe("deleting");
      expect(await cleanupIncomplete(ctx)).toEqual([]);

      const listed = (await listSnapshots(ctx)).completed.map((r) => r.manifest.snapshotId).sort();
      expect(listed).toEqual([idOf(2), idOf(3), idOf(4)]);
      for (const n of [2, 3, 4]) {
        expect(await storage.stat(`${NS}/snapshots/${idOf(n)}/database.dump`)).not.toBeNull();
        expect(await storage.stat(`${NS}/snapshots/${idOf(n)}/manifest.json`)).not.toBeNull();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("R2 concurrent delete and cleanup across processes", () => {
  test("cleanup refuses while a delete holds the lease and never removes a committed snapshot", async () => {
    const { dir, root, storage } = await fixture();
    try {
      for (const n of [1, 2, 3, 4])
        await publish(storage, dir, idOf(n), `body-${n}-${"y".repeat(500)}`);
      const child = Bun.spawn([process.execPath, SUPPORT, root, dir, "delete", idOf(1)], {
        stdout: "ignore",
        stderr: "pipe",
      });

      // Wait until the child holds the lease, then run cleanup passes until the child releases it.
      for (;;) {
        const { state } = await readState(storage, NS);
        if (state.lease && !state.lease.released) break;
        if (child.exitCode !== null) break;
        await Bun.sleep(5);
      }
      let refused = 0;
      while (child.exitCode === null) {
        await cleanupIncomplete(ctxOf(storage)).catch((error: unknown) => {
          if (!(error instanceof LeaseError) || error.code !== "busy") throw error;
          refused++;
        });
        await Bun.sleep(10);
      }
      expect(child.exitCode).toBe(0);
      expect(refused).toBeGreaterThan(0);

      expect(await cleanupIncomplete(ctxOf(storage))).toEqual([]);
      const listed = (await listSnapshots(ctxOf(storage))).completed
        .map((r) => r.manifest.snapshotId)
        .sort();
      expect(listed).toEqual([idOf(2), idOf(3), idOf(4)]);
      for (const n of [2, 3, 4]) {
        expect(await storage.stat(`${NS}/snapshots/${idOf(n)}/database.dump`)).not.toBeNull();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("R2 read-only operations do not depend on coordinationSafe", () => {
  test("listing and reading state work on an adapter that declares coordinationSafe false", async () => {
    const { dir, storage } = await fixture();
    try {
      await publish(storage, dir, idOf(1), CHILD_BODY);
      const unsafe = { ...storage, coordinationSafe: false };
      const listing = await listSnapshots(ctxOf(unsafe));
      expect(listing.completed.map((r) => r.manifest.snapshotId)).toEqual([idOf(1)]);
      await expect(acquireLease(ctxOf(unsafe), "refused", 1_000)).rejects.toMatchObject({
        code: "unsafe-storage",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
