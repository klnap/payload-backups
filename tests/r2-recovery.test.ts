import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLease, LeaseError, readState } from "../src/core/coordination.js";
import { cleanupIncomplete, listSnapshots } from "../src/core/snapshots.js";
import { type BackupStorageAdapter, BackupStorageError } from "../src/core/storage.js";
import {
  CHILD_BODY,
  createModelRoot,
  ctxOf,
  FileR2Model,
  NS,
  protocolStorage,
  publish,
  r2Adapter,
} from "./r2-support.js";

/**
 * Recovery and cleanup against the R2 model, with real child processes. A child performs holder steps through the
 * real R2 adapter, and then sends itself SIGKILL at a named point. The parent recovers from the authoritative state
 * and the provider listings only. Each scenario is one deterministic schedule.
 *
 * Model: tests/r2-support.ts (file-backed, shared by processes). Documented rules it relies on:
 * https://developers.cloudflare.com/r2/api/s3/conditional-operations/ (conditions evaluated at commit; a completion
 * with If-None-Match fails with 412 and removes its upload; 404 NoSuchUpload after an upload is gone).
 */

/** The reservation charge for a manifest, as in snapshots.ts. */
const MANIFEST_RESERVE = 64 * 1024;
const SUPPORT = new URL("./r2-support.ts", import.meta.url).pathname;
/** A recovering holder runs after the child's lease expired and the skew margin passed. */
const RECOVERY_OFFSET_MS = 2 * 60 * 60 * 1000;
const idOf = (n: number) => `2026-11-28T00-00-0${n}Z_0000000${n}`;
const RESERVED_BYTES = CHILD_BODY.length + MANIFEST_RESERVE;

const fixture = async (staleListings = 0) => {
  const dir = await mkdtemp(join(tmpdir(), "r2-recovery-"));
  const root = join(dir, "model");
  await createModelRoot(root);
  const model = new FileR2Model(root, { staleListings });
  return { dir, root, model, storage: protocolStorage(r2Adapter(model).storage) };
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

const recovering = (storage: BackupStorageAdapter) =>
  ctxOf(storage, () => new Date(Date.now() + RECOVERY_OFFSET_MS));

const artifactKey = (id: string) => `${NS}/snapshots/${id}/database.dump`;

/** The one open upload for `key`. A test that expects an upload fails here if the model shows none. */
const uploadIdOf = async (model: FileR2Model, key: string): Promise<string> => {
  const [upload] = await model.listUploads(key);
  if (upload === undefined) throw new Error(`No open upload for ${key}.`);
  return upload.uploadId;
};

describe("R2 recovery after SIGKILL: multipart boundaries", () => {
  test("lost CreateMultipartUpload response, and a kill before any UploadId is persisted: the upload is found by key and aborted, and its charge stays", async () => {
    const { dir, root, model, storage } = await fixture();
    try {
      const id = idOf(1);
      await killedAt(root, dir, "create-lost", id);
      const ctx = recovering(storage);
      const uploadId = await uploadIdOf(model, artifactKey(id));

      // Expiry alone releases nothing: the reservation stays charged in full.
      expect((await listSnapshots(ctx)).totalBytes).toBe(RESERVED_BYTES);
      expect(await cleanupIncomplete(ctx)).toEqual([]);

      expect(await model.openUploads()).toBe(0);
      // Absent artifact: fenced and aborted, but still charged. No verified lifecycle bound releases it.
      expect((await readState(storage, NS)).state.snapshots[id]?.status).toBe("reserved");
      expect((await listSnapshots(ctx)).totalBytes).toBe(RESERVED_BYTES);
      // The killed holder's completion, had it been sent, now fails: the upload is gone for good.
      await expect(model.completeUpload(uploadId, [1, 2, 3, 4], true)).rejects.toMatchObject({
        code: "NoSuchUpload",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("interrupted UploadPart: the parts sent so far are aborted, and the reservation stays charged", async () => {
    const { dir, root, model, storage } = await fixture();
    try {
      const id = idOf(2);
      await killedAt(root, dir, "part-interrupted", id);
      const ctx = recovering(storage);

      expect(await model.openUploads()).toBe(1);
      expect((await listSnapshots(ctx)).totalBytes).toBe(RESERVED_BYTES);

      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect(await model.openUploads()).toBe(0);
      expect((await listSnapshots(ctx)).totalBytes).toBe(RESERVED_BYTES);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("killed before CompleteMultipartUpload is sent: recovery fences the key, aborts the upload, and a late completion cannot publish", async () => {
    const { dir, root, model, storage } = await fixture();
    try {
      const id = idOf(3);
      await killedAt(root, dir, "before-complete", id);
      const uploadId = await uploadIdOf(model, artifactKey(id));
      const ctx = recovering(storage);

      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect(await model.openUploads()).toBe(0);
      // The fence stays: a zero-byte object holds the artifact key. The reservation stays charged.
      expect((await storage.stat(artifactKey(id)))?.size).toBe(0);
      expect((await readState(storage, NS)).state.snapshots[id]?.status).toBe("reserved");
      expect((await listSnapshots(ctx)).reservedBytes).toBe(RESERVED_BYTES);
      await expect(model.completeUpload(uploadId, [1, 2, 3, 4], true)).rejects.toMatchObject({
        code: "NoSuchUpload",
      });
      expect((await model.headObject(artifactKey(id)))?.size).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lost successful CompleteMultipartUpload response: the completed object is verified against the manifest and committed", async () => {
    const { dir, root, model, storage } = await fixture();
    try {
      const id = idOf(4);
      await killedAt(root, dir, "complete-lost", id);
      const ctx = recovering(storage);

      expect((await listSnapshots(ctx)).completed).toEqual([]);
      expect(await cleanupIncomplete(ctx)).toEqual([]);

      const listing = await listSnapshots(ctx);
      expect(listing.completed.map((r) => r.manifest.snapshotId)).toEqual([id]);
      expect(listing.reservedBytes).toBe(0);
      expect(await model.openUploads()).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("conditional write conflict: a foreign object at the artifact key is never removed, and a late completion with If-None-Match is refused and its upload removed", async () => {
    const { dir, root, model, storage } = await fixture();
    try {
      const id = idOf(5);
      await killedAt(root, dir, "before-complete", id);
      const uploadId = await uploadIdOf(model, artifactKey(id));
      const foreign = Buffer.from("foreign writer");
      await model.putObject(artifactKey(id), foreign);
      const ctx = recovering(storage);

      // The key is not absent, so no fence is written. The reservation stays charged: its size does not match.
      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect((await listSnapshots(ctx)).reservedBytes).toBeGreaterThan(0);

      await expect(model.completeUpload(uploadId, [1, 2, 3, 4], true)).rejects.toMatchObject({
        code: "PreconditionFailed",
      });
      expect(await model.openUploads()).toBe(0);
      expect(await model.getObject(artifactKey(id))).toEqual(foreign);
      expect((await readState(storage, NS)).state.snapshots[id]?.status).toBe("reserved");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("delayed listing visibility: a listing that still shows the aborted upload never releases the charge", async () => {
    const { dir, root } = await fixture();
    try {
      const id = idOf(6);
      await killedAt(root, dir, "part-interrupted", id);
      // A delayed listing keeps showing the aborted upload for five listings.
      const model = new FileR2Model(root, { staleListings: 5 });
      const storage = protocolStorage(r2Adapter(model).storage);
      const ctx = recovering(storage);

      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect((await readState(storage, NS)).state.snapshots[id]?.status).toBe("reserved");
      expect((await listSnapshots(ctx)).totalBytes).toBe(RESERVED_BYTES);

      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect((await readState(storage, NS)).state.snapshots[id]?.status).toBe("reserved");
      expect((await listSnapshots(ctx)).totalBytes).toBe(RESERVED_BYTES);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("concurrent reconciliation: two passes at once fence and abort once; each either runs or is refused as busy", async () => {
    const { dir, root, model, storage } = await fixture();
    try {
      const id = idOf(7);
      await killedAt(root, dir, "part-interrupted", id);
      const ctx = recovering(storage);

      const results = await Promise.all(
        [cleanupIncomplete(ctx), cleanupIncomplete(ctx)].map((p) =>
          p.then(
            () => "ran",
            (error: unknown) => {
              if (error instanceof LeaseError && error.code === "busy") return "busy";
              throw error;
            },
          ),
        ),
      );
      expect(results).toContain("ran");
      expect(await model.openUploads()).toBe(0);
      expect((await listSnapshots(ctx)).totalBytes).toBe(RESERVED_BYTES);
      expect(await cleanupIncomplete(ctx)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("orphan reconciliation: an upload no reservation accounts for is aborted; a committed snapshot is never removed", async () => {
    const { dir, model, storage } = await fixture();
    try {
      await publish(storage, dir, idOf(1), `body-1-${"y".repeat(500)}`);
      const orphan = await model.createUpload(artifactKey(idOf(9)));
      await model.uploadPart(orphan, 1, Buffer.from("orphan"));
      const ctx = recovering(storage);

      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect(await model.openUploads()).toBe(0);
      const listed = (await listSnapshots(ctx)).completed.map((r) => r.manifest.snapshotId);
      expect(listed).toEqual([idOf(1)]);
      expect(await storage.stat(artifactKey(idOf(1)))).not.toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe.each([
    "reserved",
    "create-lost",
    "part-interrupted",
    "before-complete",
    "artifact",
    "complete-lost",
    "committed",
  ])("restart at the %s boundary", (scenario) => {
    test("two recovery passes converge to one outcome: committed, or still charged with no open upload", async () => {
      const { dir, root, model, storage } = await fixture();
      try {
        const id = idOf(8);
        await killedAt(root, dir, scenario, id);
        const ctx = recovering(storage);
        await cleanupIncomplete(ctx);
        await cleanupIncomplete(ctx);

        expect(await model.openUploads()).toBe(0);
        const listing = await listSnapshots(ctx);
        const committed = listing.completed.map((r) => r.manifest.snapshotId);
        if (committed.length === 1) {
          expect(committed).toEqual([id]);
          expect(listing.reservedBytes).toBe(0);
        } else {
          expect(committed).toEqual([]);
          expect(listing.reservedBytes).toBe(RESERVED_BYTES);
          expect(listing.totalBytes).toBe(RESERVED_BYTES);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  test("normal cost does not grow with history: a coordination read is one GET of the state object at 2 and at 8 snapshots", async () => {
    const { dir, model, storage } = await fixture();
    try {
      for (let n = 1; n <= 2; n++)
        await publish(storage, dir, idOf(n), `body-${n}-${"y".repeat(500)}`);
      const small = r2Adapter(model);
      await readState(protocolStorage(small.storage), NS);
      for (let n = 3; n <= 8; n++)
        await publish(storage, dir, idOf(n), `body-${n}-${"y".repeat(500)}`);
      const large = r2Adapter(model);
      await readState(protocolStorage(large.storage), NS);
      for (const client of [small.client, large.client]) {
        expect(client.counts.get("GetObjectCommand")).toBe(1);
        expect(client.counts.get("ListObjectsV2Command")).toBeUndefined();
        expect(client.counts.get("ListMultipartUploadsCommand")).toBeUndefined();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("R2 recovery after SIGKILL", () => {
  test("recovery point a, reservation without artifact: the artifact is fenced and the charge stays", async () => {
    const { dir, root, storage } = await fixture();
    try {
      const id = idOf(1);
      await killedAt(root, dir, "reserved", id);
      const ctx = recovering(storage);

      const before = await listSnapshots(ctx);
      expect(before.totalBytes).toBe(RESERVED_BYTES);
      expect(before.completed).toEqual([]);

      expect(await cleanupIncomplete(ctx)).toEqual([]);
      expect((await readState(storage, NS)).state.snapshots[id]?.status).toBe("reserved");
      expect((await listSnapshots(ctx)).totalBytes).toBe(RESERVED_BYTES);

      // The fence stays: an artifact written late under the same key is refused.
      const late = join(dir, "late.dump");
      await writeFile(late, CHILD_BODY);
      const refused = await storage
        .put(artifactKey(id), late, { overwrite: false })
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
      expect(before.totalBytes).toBe(RESERVED_BYTES);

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
        expect(await storage.stat(artifactKey(idOf(n)))).not.toBeNull();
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
        expect(await storage.stat(artifactKey(idOf(n)))).not.toBeNull();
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
      await expect(
        acquireLease({ storage: unsafe, namespace: unsafe.namespace }, "refused", 1_000),
      ).rejects.toMatchObject({
        code: "unsafe-storage",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
