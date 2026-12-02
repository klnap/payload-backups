import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

describe("filesystem conditional replacement", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-fs-cas-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const contentOf = async (storage: ReturnType<typeof createFilesystemStorage>, key: string) => {
    const file = join(dir, `read-${Math.random().toString(16).slice(2)}.json`);
    await storage.get(key, file);
    return readFile(file, "utf8");
  };

  test("ifMatch replaces the object only while its ETag still matches", async () => {
    const storage = createFilesystemStorage(join(dir, "single"), "test/migrated");
    const [a, b, c] = ["A", "B", "C"].map((text) => join(dir, `${text}.json`));
    await Promise.all([a, b, c].map((file, i) => writeFile(file, `${"ABC"[i]}\n`)));
    await storage.put("ns/x.json", a as string, { overwrite: false });
    const { etag } = await storage.get("ns/x.json", join(dir, "first.json"));
    await storage.put("ns/x.json", b as string, { ifMatch: etag ?? "" });
    await expect(
      storage.put("ns/x.json", c as string, { ifMatch: etag ?? "" }),
    ).rejects.toMatchObject({ code: "changed" });
    expect(await contentOf(storage, "ns/x.json")).toBe("B\n");
  });

  test("ifMatch on an absent key is changed, never created", async () => {
    const storage = createFilesystemStorage(join(dir, "absent"), "test/migrated");
    const source = join(dir, "absent-source.json");
    await writeFile(source, "{}\n");
    await expect(storage.put("ns/none.json", source, { ifMatch: "x" })).rejects.toMatchObject({
      code: "changed",
    });
    expect(await storage.stat("ns/none.json")).toBeNull();
  });

  test("concurrent conditional replacements from one base: exactly one succeeds", async () => {
    const storage = createFilesystemStorage(join(dir, "race"), "test/migrated");
    const base = join(dir, "race-base.json");
    await writeFile(base, "base\n");
    await storage.put("ns/race.json", base, { overwrite: false });
    const { etag } = await storage.get("ns/race.json", join(dir, "race-read.json"));
    const writers = Array.from({ length: 8 }, (_, i) => join(dir, `race-${i}.json`));
    await Promise.all(writers.map((file, i) => writeFile(file, `writer ${i}\n`)));
    const results = await Promise.allSettled(
      writers.map((file) => storage.put("ns/race.json", file, { ifMatch: etag ?? "" })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(7);
  });

  test("an abort before the swap leaves the object unchanged", async () => {
    const storage = createFilesystemStorage(join(dir, "abort"), "test/migrated");
    const original = join(dir, "abort-original.json");
    const replacement = join(dir, "abort-replacement.json");
    await writeFile(original, "original\n");
    await writeFile(replacement, "replacement\n");
    await storage.put("ns/abort.json", original, { overwrite: false });
    const { etag } = await storage.get("ns/abort.json", join(dir, "abort-read.json"));
    const controller = new AbortController();
    controller.abort();
    await expect(
      storage.put("ns/abort.json", replacement, { ifMatch: etag ?? "", signal: controller.signal }),
    ).rejects.toThrow();
    expect(await contentOf(storage, "ns/abort.json")).toBe("original\n");
  });

  test("a lock left by another writer makes the conditional write busy, and is never broken", async () => {
    const root = join(dir, "locked");
    const storage = createFilesystemStorage(root, "test/migrated");
    const source = join(dir, "locked-source.json");
    await writeFile(source, "{}\n");
    await storage.put("ns/locked.json", source, { overwrite: false });
    const { etag } = await storage.get("ns/locked.json", join(dir, "locked-read.json"));
    await mkdir(join(root, "ns", "locked.json.lock"));
    await expect(
      storage.put("ns/locked.json", source, { ifMatch: etag ?? "" }),
    ).rejects.toMatchObject({ code: "busy" });
    expect((await stat(join(root, "ns", "locked.json.lock"))).isDirectory()).toBe(true);
  }, 20_000);
});
