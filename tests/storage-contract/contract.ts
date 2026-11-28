import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type BackupStorageAdapter,
  BackupStorageError,
  type StoredObjectInfo,
} from "../../src/core/storage.js";

const MIB = 1024 * 1024;

type ErrorOf = (promise: Promise<unknown>) => Promise<unknown>;

const errorOf: ErrorOf = (promise) =>
  promise.then(
    () => {
      throw new Error("Expected the operation to fail.");
    },
    (error: unknown) => error,
  );

/**
 * Runs the storage contract against the adapter from `makeAdapter`. Every run writes under a
 * unique key prefix and deletes its objects afterwards. `listCount` is the number of objects
 * used for list pagination; it must exceed the adapter's page size to exercise pagination.
 */
export const runStorageContract = (
  makeAdapter: () => BackupStorageAdapter,
  options: { listCount?: number } = {},
): void => {
  const listCount = options.listCount ?? 1100;
  const run = `contract-${randomUUID().slice(0, 12)}`;
  let adapter: BackupStorageAdapter;
  let work: string;
  let small: string;
  let large: string;
  let largeBytes: Buffer;

  beforeAll(async () => {
    adapter = makeAdapter();
    work = await mkdtemp(join(tmpdir(), "storage-contract-"));
    small = join(work, "small.bin");
    large = join(work, "large.bin");
    largeBytes = randomBytes(20 * MIB);
    await writeFile(small, "hello contract");
    await writeFile(large, largeBytes);
  });

  afterAll(async () => {
    for await (const item of adapter.list(run)) {
      await adapter.delete(item.key);
    }
    await rm(work, { recursive: true, force: true });
  });

  describe(`storage contract (${run})`, () => {
    test("round trips a small object", async () => {
      const key = `${run}/small`;
      const info = await adapter.put(key, small, { overwrite: false });
      expect(info).toEqual({ key, size: 14 });
      const dest = join(work, "small.out");
      expect(await adapter.get(key, dest)).toMatchObject({ key, size: 14 });
      expect(await readFile(dest, "utf8")).toBe("hello contract");
    });

    test("round trips a 20 MiB object byte-exact", async () => {
      const key = `${run}/large`;
      const info = await adapter.put(key, large, { overwrite: false });
      expect(info.size).toBe(20 * MIB);
      expect((await adapter.stat(key))?.size).toBe(20 * MIB);
      const dest = join(work, "large.out");
      await adapter.get(key, dest);
      expect((await readFile(dest)).equals(largeBytes)).toBe(true);
    });

    test("stat returns the size of a stored object and null for a missing key", async () => {
      expect(await adapter.stat(`${run}/small`)).toEqual({ key: `${run}/small`, size: 14 });
      expect(await adapter.stat(`${run}/never-written`)).toBeNull();
    });

    test("get of a missing key fails with not-found", async () => {
      const error = await errorOf(adapter.get(`${run}/never-written`, join(work, "missing")));
      expect(error).toBeInstanceOf(BackupStorageError);
      expect((error as BackupStorageError).code).toBe("not-found");
    });

    test("list pages through every key under the prefix", async () => {
      const prefix = `${run}/list`;
      for (let i = 0; i < listCount; i++) {
        await adapter.put(`${prefix}/object-${String(i).padStart(5, "0")}`, small, {
          overwrite: false,
        });
      }
      const seen: StoredObjectInfo[] = [];
      for await (const item of adapter.list(prefix)) {
        seen.push(item);
      }
      expect(seen.length).toBe(listCount);
      expect(new Set(seen.map((item) => item.key)).size).toBe(listCount);
      expect(seen.every((item) => item.size === 14 && item.key.startsWith(`${prefix}/`))).toBe(
        true,
      );
    });

    test("list with an empty prefix includes stored keys", async () => {
      const keys: string[] = [];
      for await (const item of adapter.list("")) {
        keys.push(item.key);
      }
      expect(keys).toContain(`${run}/small`);
    });

    test("put with overwrite disabled refuses an existing key and keeps the original", async () => {
      const key = `${run}/small`;
      const error = await errorOf(adapter.put(key, large, { overwrite: false }));
      expect(error).toBeInstanceOf(BackupStorageError);
      expect((error as BackupStorageError).code).toBe("exists");
      expect((await adapter.stat(key))?.size).toBe(14);
    });

    test("ifMatch permits one update and refuses a stale concurrent update", async () => {
      const key = `${run}/if-match`;
      await adapter.put(key, small, { overwrite: false });
      const initial = await adapter.get(key, join(work, "if-match-initial.bin"));
      if (!initial.etag) throw new Error("The adapter did not return an ETag.");

      const left = join(work, "if-match-left.bin");
      const right = join(work, "if-match-right.bin");
      await writeFile(left, "left update");
      await writeFile(right, "right update");
      const updates = await Promise.allSettled([
        adapter.put(key, left, { ifMatch: initial.etag }),
        adapter.put(key, right, { ifMatch: initial.etag }),
      ]);
      expect(updates.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = updates.find((result) => result.status === "rejected");
      expect(rejected?.status).toBe("rejected");
      expect((rejected as PromiseRejectedResult).reason).toMatchObject({ code: "changed" });
      expect((await adapter.stat(key))?.etag).not.toBe(initial.etag);
    });

    test("concurrent puts of the same key yield exactly one success", async () => {
      const key = `${run}/race`;
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => adapter.put(key, small, { overwrite: false })),
      );
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      expect(fulfilled.length).toBe(1);
      expect(
        rejected.every((result) => (result.reason as BackupStorageError).code === "exists"),
      ).toBe(true);
    });

    test("put aborted before the call leaves no object", async () => {
      const key = `${run}/aborted-before`;
      const controller = new AbortController();
      controller.abort();
      await expect(
        adapter.put(key, small, { overwrite: false, signal: controller.signal }),
      ).rejects.toThrow();
      expect(await adapter.stat(key)).toBeNull();
    });

    test("put aborted during transfer never becomes visible after the abort", async () => {
      const key = `${run}/aborted-during`;
      const controller = new AbortController();
      const outcome = adapter.put(key, large, { overwrite: false, signal: controller.signal });
      controller.abort();
      const settled = await outcome.then(
        () => "resolved",
        () => "rejected",
      );
      if (settled === "rejected") {
        expect(await adapter.stat(key)).toBeNull();
      }
    });

    test("delete is idempotent and deleting a missing key succeeds", async () => {
      const key = `${run}/deleted`;
      await adapter.put(key, small, { overwrite: false });
      await adapter.delete(key);
      await adapter.delete(key);
      expect(await adapter.stat(key)).toBeNull();
      await adapter.delete(`${run}/never-written`);
    });

    test("rejects invalid keys before any transfer", async () => {
      for (const key of ["", "/absolute", "a/../escape", "a//double", "trailing/", "has space"]) {
        const putError = await errorOf(adapter.put(key, small, { overwrite: false }));
        expect((putError as BackupStorageError).code).toBe("invalid-key");
        const statError = await errorOf(adapter.stat(key));
        expect((statError as BackupStorageError).code).toBe("invalid-key");
      }
    });
  });
};
