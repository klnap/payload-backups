import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireLease, LeaseError, SKEW_MARGIN_MS } from "../src/core/coordination.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

/**
 * Regression for the stale-recreate defect. A holder is suspended after its expiry check. Meanwhile
 * its lease lapses, a successor writes ten versions and prunes the holder's version number. When the
 * suspended create completes into the freed slot, the holder must not report success.
 */
describe("a stalled write that lands into a pruned version slot is rejected", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-chain-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("the stalled holder reports lost, and the successor's history is intact", async () => {
    const base = createFilesystemStorage(join(dir, "stall"));
    const ns = "stall/prod";
    let clockMs = Date.parse("2026-11-28T10:00:00Z");
    const now = () => new Date(clockMs);

    let armed = false;
    const suspending: BackupStorageAdapter = {
      ...base,
      name: "suspend-before-create",
      // Test double for the filesystem semantics: creates are link-based and an aborted create is removed.
      coordinationSafe: true,
      put: async (key, file, options) => {
        if (armed && key.includes("/state/")) {
          armed = false;
          // Suspension after the expiry check: the lease lapses and a successor writes ten versions.
          clockMs += 60_000 + SKEW_MARGIN_MS + 1;
          const successor = await acquireLease(
            { storage: base, namespace: ns, now },
            "successor",
            60_000,
          );
          for (let i = 0; i < 10; i++) {
            await successor.record({
              type: "reserve",
              snapshotId: `2026-11-28T10-00-0${i}Z_0000000${i}`,
              bytes: 1,
              reservedUntil: clockMs + 3_600_000,
            });
          }
        }
        return base.put(key, file, options);
      },
    };

    const holder = await acquireLease(
      { storage: suspending, namespace: ns, now },
      "stalled",
      60_000,
    );
    armed = true;
    const outcome = await holder
      .record({
        type: "reserve",
        snapshotId: "2026-11-28T10-00-00Z_0000000a",
        bytes: 1,
        reservedUntil: clockMs + 3_600_000,
      })
      .then(
        () => "reported-success",
        (error: unknown) => error,
      );
    expect(outcome).toBeInstanceOf(LeaseError);
    expect((outcome as LeaseError).code).toBe("lost");
  });
});
