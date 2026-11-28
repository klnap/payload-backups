import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCloudflareProject } from "../src/cloudflare/generator.js";

const EXPECTED_FILES = [
  "src/index.ts",
  "wrangler.jsonc",
  "package.json",
  ".dev.vars.example",
  ".gitignore",
  "README.md",
];

let target: string;

beforeEach(async () => {
  target = await mkdtemp(join(tmpdir(), "payload-backups-cf-"));
});

afterEach(async () => {
  await rm(target, { recursive: true, force: true });
});

describe("generateCloudflareProject", () => {
  test("writes the project files and returns their absolute paths", async () => {
    const written = await generateCloudflareProject({ targetDir: join(target, "backups") });
    expect(written.map((path) => path.slice(join(target, "backups").length + 1)).sort()).toEqual(
      [...EXPECTED_FILES].sort(),
    );
    for (const path of written) {
      expect(path.startsWith("/")).toBe(true);
      expect((await readFile(path, "utf8")).length).toBeGreaterThan(0);
    }
  });

  test("the Worker entry re-exports the package worker and the Durable Object class", async () => {
    await generateCloudflareProject({ targetDir: target });
    const entry = await readFile(join(target, "src/index.ts"), "utf8");
    expect(entry).toContain("BackupScheduler");
    expect(entry).toContain("default");
    expect(entry).toContain("@klnap/payload-backups/cloudflare-worker");
  });

  test("the wrangler config declares the SQLite Durable Object migration and the hourly reconcile cron", async () => {
    await generateCloudflareProject({ targetDir: target });
    const config = JSON.parse(
      (await readFile(join(target, "wrangler.jsonc"), "utf8")).replace(/^\s*"\$schema".*$/m, ""),
    ) as {
      main: string;
      durable_objects: { bindings: { name: string; class_name: string }[] };
      migrations: { tag: string; new_sqlite_classes: string[] }[];
      triggers: { crons: string[] };
    };
    expect(config.main).toBe("src/index.ts");
    expect(config.durable_objects.bindings).toEqual([
      { name: "BACKUP_SCHEDULER", class_name: "BackupScheduler" },
    ]);
    expect(config.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["BackupScheduler"] }]);
    expect(config.triggers.crons).toEqual(["0 * * * *"]);
  });

  test("refuses to overwrite existing files without the flag and writes nothing", async () => {
    await writeFile(join(target, "README.md"), "keep me");
    await expect(generateCloudflareProject({ targetDir: target })).rejects.toThrow(/overwrite/);
    expect(await readFile(join(target, "README.md"), "utf8")).toBe("keep me");
    await expect(readFile(join(target, "wrangler.jsonc"), "utf8")).rejects.toThrow();
  });

  test("overwrites existing files when the overwrite flag is passed", async () => {
    await writeFile(join(target, "README.md"), "old");
    await generateCloudflareProject({ targetDir: target, overwrite: true });
    expect(await readFile(join(target, "README.md"), "utf8")).toContain("Payload backup scheduler");
  });

  test("contains placeholders only: no secret values, no real hosts", async () => {
    await generateCloudflareProject({ targetDir: target });
    const devVars = await readFile(join(target, ".dev.vars.example"), "utf8");
    expect(devVars).toContain("BACKUP_SCHEDULER_SECRET=replace-with-at-least-32-random-bytes");
    for (const file of EXPECTED_FILES) {
      const content = await readFile(join(target, file), "utf8");
      expect(content, file).not.toMatch(/[0-9a-f]{32,}/i);
      expect(content, file).not.toMatch(/BACKUP_SCHEDULER_SECRET=(?!replace-with)/);
    }
    expect(await readFile(join(target, ".gitignore"), "utf8")).toContain(".dev.vars");
  });
});
