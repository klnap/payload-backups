import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

test("filesystem storage refuses keys that traverse a symlink", async () => {
  const work = await mkdtemp(join(tmpdir(), "payload-backups-symlink-"));
  const root = join(work, "root");
  const outside = join(work, "outside");
  const source = join(work, "source");
  const destination = join(work, "download.dump");
  await mkdir(root);
  await mkdir(outside);
  await mkdir(join(root, "safe"));
  await writeFile(join(outside, "victim"), "keep this file");
  await writeFile(source, "new object");
  await symlink(outside, join(root, "namespace"));
  await symlink(join(outside, "victim"), join(root, "safe", "linked"));
  const storage = createFilesystemStorage(root, "test/migrated");

  try {
    await expect(storage.delete("namespace/victim")).rejects.toMatchObject({ code: "invalid-key" });
    await expect(
      storage.put("namespace/new-object", source, { overwrite: false }),
    ).rejects.toMatchObject({
      code: "invalid-key",
    });
    await expect(storage.get("namespace/victim", destination)).rejects.toMatchObject({
      code: "invalid-key",
    });
    await expect(storage.stat("namespace/victim")).rejects.toMatchObject({ code: "invalid-key" });
    await expect(storage.get("safe/linked", destination)).rejects.toMatchObject({
      code: "invalid-key",
    });
    await expect(storage.stat("safe/linked")).rejects.toMatchObject({ code: "invalid-key" });
    await expect(
      (async () => {
        for await (const _object of storage.list("namespace/")) {
          // Reading through a symlinked namespace must also be refused.
        }
      })(),
    ).rejects.toMatchObject({ code: "invalid-key" });
    await expect(readFile(join(outside, "victim"), "utf8")).resolves.toBe("keep this file");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
