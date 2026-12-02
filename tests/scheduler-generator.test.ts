import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateCloudflareProject } from "../src/cloudflare/generator.js";

let root: string;
let project: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "payload-backups-cf-"));
  await writeFile(join(root, "payload.config.ts"), "export default {};\n");
  await generateCloudflareProject({ applicationRoot: root, name: "payload-backups-test" });
  project = join(root, "workers/payload-backups");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const read = (file: string) => readFile(join(project, file), "utf8");

describe("generated Cloudflare project templates", () => {
  test("the Worker entry imports only the dedicated package export", async () => {
    expect(await read("src/index.ts")).toBe(
      'export { BackupScheduler, default } from "@klnap/payload-backups/cloudflare-worker";\n',
    );
  });

  test("the wrangler config uses the requested name and declares the SQLite Durable Object migration and the hourly cron", async () => {
    const config = JSON.parse((await read("wrangler.jsonc")).replace(/^\s*"\$schema".*$/m, "")) as {
      name: string;
      main: string;
      durable_objects: { bindings: { name: string; class_name: string }[] };
      migrations: { tag: string; new_sqlite_classes: string[] }[];
      triggers: { crons: string[] };
    };
    expect(config.name).toBe("payload-backups-test");
    expect(config.main).toBe("src/index.ts");
    expect(config.durable_objects.bindings).toEqual([
      { name: "BACKUP_SCHEDULER", class_name: "BackupScheduler" },
    ]);
    expect(config.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["BackupScheduler"] }]);
    expect(config.triggers.crons).toEqual(["0 * * * *"]);
  });

  test("package.json is private and pins the package and Wrangler versions exactly", async () => {
    const pkg = JSON.parse(await read("package.json")) as {
      name: string;
      private: boolean;
      main: string;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.name).toBe("payload-backups-test");
    expect(pkg.private).toBe(true);
    expect(pkg.main).toBe("src/index.ts");
    const currentVersion = (
      JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
        version: string;
      }
    ).version;
    expect(pkg.dependencies["@klnap/payload-backups"]).toBe(currentVersion);
    expect(pkg.devDependencies.wrangler).toBe("4.168.0");
  });

  test(".dev.vars.example has the secret name and no value", async () => {
    const devVars = await read(".dev.vars.example");
    expect(devVars).toContain("\nBACKUP_SCHEDULER_SECRET=\n");
    expect(devVars).not.toMatch(/BACKUP_SCHEDULER_SECRET=\S/);
  });

  test("contains no secret values and no 32-plus hex strings", async () => {
    for (const file of [
      "src/index.ts",
      "wrangler.jsonc",
      "package.json",
      ".dev.vars.example",
      ".gitignore",
      "README.md",
    ]) {
      expect(await read(file), file).not.toMatch(/[0-9a-f]{32,}/i);
    }
    expect(await read(".gitignore")).toContain(".dev.vars");
    expect(await read(".gitignore")).toContain("node_modules/");
  });

  test("README lists the deploy steps and the remote first-deployment check", async () => {
    const readme = await read("README.md");
    for (const command of [
      "bun install",
      "bunx wrangler login",
      "bunx wrangler whoami",
      "bunx wrangler deployments list --name payload-backups-test",
      "bunx wrangler secret put BACKUP_SCHEDULER_SECRET",
      "bunx wrangler deploy",
    ]) {
      expect(readme).toContain(command);
    }
    expect(readme).toContain("atomic against concurrent deployments");
    expect(readme.indexOf("bunx wrangler deploy")).toBeLessThan(
      readme.indexOf("bunx wrangler secret put BACKUP_SCHEDULER_SECRET"),
    );
    expect(readme).toContain("Wrangler creates");
  });
});
