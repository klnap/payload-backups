import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runBackup } from "../src/plugin/operations.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { cloudflareR2BackupStorage } from "../src/storage/r2/adapter.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

/**
 * Regressions from the final review.
 * P1-1: a failed run must not let a re-run report success. The re-run must fail visibly.
 * P1-2: storage that cannot coordinate must be refused before any write, including the occurrence claim.
 * No database is needed: the source points at a closed local port, so the dump fails immediately.
 */
describe("occurrence runs fail visibly and unsafe storage is refused before any write", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-occ-safety-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const unreachable = () =>
    ({ db: { poolOptions: { connectionString: "postgres://u:p@127.0.0.1:1/none" } } }) as never;

  test("a failed run is not reported as success by a re-run of the same occurrence", async () => {
    const storage = createFilesystemStorage(join(dir, "failed-run"));
    const options = {
      storage,
      namespace: "safety/prod",
      database: undefined,
      occurrenceKey: "manual:failed-then-rerun",
    } as never;
    await expect(runBackup(unreachable(), options)).rejects.toBeDefined();
    const rerun = await runBackup(unreachable(), options).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    expect("error" in rerun).toBe(true);
    expect((rerun as { value?: unknown }).value).toBeUndefined();
  });

  test("R2 storage is refused before the occurrence claim is written", async () => {
    const r2 = cloudflareR2BackupStorage({
      accountId: "0000000000000000000000000000000a",
      bucket: "safety-test",
      accessKeyId: "AKIAEXAMPLEEXAMPLE00",
      secretAccessKey: "example-secret-not-used",
    });
    const writes: string[] = [];
    const spied: BackupStorageAdapter = {
      ...r2,
      put: async (key, file, options) => {
        writes.push(key);
        return r2.put(key, file, options);
      },
    };
    await expect(
      runBackup(unreachable(), {
        storage: spied,
        namespace: "safety/r2",
        database: undefined,
        occurrenceKey: "manual:r2-refused",
      } as never),
    ).rejects.toThrow(/coordination safety/);
    expect(writes).toEqual([]);
  });
});
