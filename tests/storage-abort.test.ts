import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

/**
 * Regression for the review finding: a create aborted during the final link must not leave the object
 * visible. The filesystem adapter checks the signal after the link and removes the object in that case.
 */
describe("filesystem put honors abort after the link", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-abort-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("an aborted create leaves no visible object", async () => {
    const storage = createFilesystemStorage(join(dir, "store"), "test/migrated");
    const source = join(dir, "src.bin");
    await writeFile(source, "payload");
    const controller = new AbortController();
    // Abort as soon as the copy starts. The link is then performed after the abort.
    const pending = storage.put("ns/state/000000000001.json", source, {
      overwrite: false,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(await storage.stat("ns/state/000000000001.json")).toBeNull();
  });
});
