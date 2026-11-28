import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CUSTOM_KEY, openBackupArtifact } from "../src/plugin/operations.js";
import { writeSyntheticSnapshot, snapshotIdAt } from "./support/synthetic.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

/**
 * Regression for the Admin download defect: a tampered artifact must never be served. The fake Payload
 * carries only the resolved options the plugin stores in its config; access allows every request.
 */
describe("Admin download refuses artifacts that do not match the committed manifest", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-download-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const payloadFor = (storage: ReturnType<typeof createFilesystemStorage>, namespace: string) =>
    ({
      config: {
        custom: {
          [CUSTOM_KEY]: {
            storage,
            namespace,
            access: { download: () => true, manage: () => true },
          },
        },
      },
    }) as never;

  test("a clean artifact is served and its bytes match the manifest", async () => {
    const storage = createFilesystemStorage(join(dir, "clean"));
    const work = await mkdtemp(join(dir, "w-"));
    const id = snapshotIdAt("2026-06-01T00:00:00Z", "0000000e");
    await writeSyntheticSnapshot(storage, work, {
      namespace: "dl/prod",
      id,
      createdAt: "2026-06-01T00:00:00.000Z",
      bytes: 512,
    });
    const served = await openBackupArtifact(payloadFor(storage, "dl/prod"), {
      req: {} as never,
      id,
    });
    expect((await readFile(served.file)).length).toBe(512);
    await served.cleanup();
  });

  test("a flipped byte in the stored artifact is refused before any bytes are served", async () => {
    const storage = createFilesystemStorage(join(dir, "tampered"));
    const work = await mkdtemp(join(dir, "w2-"));
    const id = snapshotIdAt("2026-06-02T00:00:00Z", "0000000f");
    await writeSyntheticSnapshot(storage, work, {
      namespace: "dl/prod",
      id,
      createdAt: "2026-06-02T00:00:00.000Z",
      bytes: 512,
    });
    const artifact = join(dir, "tampered", "dl", "prod", "snapshots", id, "database.dump");
    const bytes = await readFile(artifact);
    bytes[10] = bytes[10]! ^ 0xff;
    await writeFile(artifact, bytes);

    await expect(
      openBackupArtifact(payloadFor(storage, "dl/prod"), { req: {} as never, id }),
    ).rejects.toMatchObject({ code: "artifact-mismatch" });
  });
});
