import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLease } from "../src/core/coordination.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { cloudflareR2BackupStorage } from "../src/storage/r2/adapter.js";

/** An adapter marked coordination-safe may participate in the coordination protocol. */
describe("coordination safety declarations", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-gate-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("R2 declares coordination safety after live protocol verification", () => {
    const r2 = cloudflareR2BackupStorage({
      accountId: "0000000000000000000000000000000a",
      bucket: "pb-gate-test",
      accessKeyId: "AKIAEXAMPLEEXAMPLE00",
      secretAccessKey: "example-secret-not-used",
      namespace: "gate/fs",
    });
    expect(r2.coordinationSafe).toBe(true);
  });

  test("the filesystem adapter declares coordination safety and may acquire", async () => {
    const storage = createFilesystemStorage(join(dir, "fs"), "gate/fs");
    expect(storage.coordinationSafe).toBe(true);
    const lease = await acquireLease({ storage, namespace: "gate/fs" }, "owner", 60_000);
    expect(lease.epoch).toBe(1);
  });
});
