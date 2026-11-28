import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireLease, LeaseError } from "../src/core/coordination.js";
import { cloudflareR2BackupStorage } from "../src/storage/r2/adapter.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

/**
 * Fail-closed gate: an adapter that does not guarantee coordination safety must refuse mutations before
 * any write. Reads are not gated. The R2 adapter is not declared safe until the protocol is verified.
 */
describe("coordination mutations fail closed for unverified storage", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-gate-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("R2 lease acquisition is refused with unsafe-storage and writes nothing", async () => {
    const r2 = cloudflareR2BackupStorage({
      accountId: "0000000000000000000000000000000a",
      bucket: "pb-gate-test",
      accessKeyId: "AKIAEXAMPLEEXAMPLE00",
      secretAccessKey: "example-secret-not-used",
    });
    expect(r2.coordinationSafe).toBe(false);
    const error = await acquireLease({ storage: r2, namespace: "gate/prod" }, "owner", 60_000).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(LeaseError);
    expect((error as LeaseError).code).toBe("unsafe-storage");
  });

  test("the filesystem adapter declares coordination safety and may acquire", async () => {
    const storage = createFilesystemStorage(join(dir, "fs"));
    expect(storage.coordinationSafe).toBe(true);
    const lease = await acquireLease({ storage, namespace: "gate/fs" }, "owner", 60_000);
    expect(lease.epoch).toBe(1);
  });
});
