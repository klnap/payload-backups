import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// Packed-artifact check: builds and packs this package, installs the tarball into a fake
// Payload application root, runs the installed CLI, then bundles the generated Worker with the
// installed Wrangler. No Cloudflare account is used. Payload host peers are omitted because this
// fixture verifies the generated headless Worker, not a Payload application installation.
const run = promisify(execFile);
const REPO = join(import.meta.dir, "..");
const ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" };
const FORBIDDEN = ["node:fs", "node:child_process", 'from "pg"', "mongodb"];

let tmp: string;
let tarball: string;
let app: string;
let worker: string;
let bundle: string;

const exec = (file: string, args: string[], cwd: string) =>
  run(file, args, { cwd, env: ENV, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "pb-cf-packed-"));
  await exec("bun", ["run", "build"], REPO);
  const pack = join(tmp, "pack");
  await mkdir(pack);
  await exec("bun", ["pm", "pack", "--destination", pack], REPO);
  tarball = join(pack, (await readdir(pack)).find((name) => name.endsWith(".tgz")) ?? "");

  app = join(tmp, "app");
  await mkdir(app);
  await writeFile(
    join(app, "package.json"),
    '{"name":"fixture-app","private":true,"type":"module"}\n',
  );
  await writeFile(join(app, "payload.config.ts"), "export default {};\n");
  await exec(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps", tarball],
    app,
  );
});

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe("packed artifact", () => {
  test("the installed CLI generates a Worker project from the Payload application root", async () => {
    const result = await exec("bunx", ["payload-backups", "init", "cloudflare", "--json"], app);
    const parsed = JSON.parse(result.stdout) as { directory: string; written: string[] };
    expect(parsed.directory).toBe(join(app, "workers/payload-backups"));
    expect(parsed.written).toHaveLength(7);
    worker = parsed.directory;
    expect(await readFile(join(worker, "src/index.ts"), "utf8")).toBe(
      'export { BackupScheduler, default } from "@klnap/payload-backups/cloudflare-worker";\n',
    );
  }, 600_000);

  test("the generated Worker bundles with wrangler deploy --dry-run without node-only or database imports", async () => {
    // The package is not published (private, unpublished version), so the registry cannot resolve
    // its dependency. Point it at the packed tarball for this test only. Nothing else changes.
    const pkgPath = join(worker, "package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf8")) as {
      dependencies: Record<string, string>;
    };
    pkg.dependencies["@klnap/payload-backups"] = `file:${tarball}`;
    await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    await exec(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps"],
      worker,
    );

    bundle = join(tmp, "bundle");
    const deploy = await exec(
      "bunx",
      ["wrangler", "deploy", "--dry-run", "--outdir", bundle],
      worker,
    );
    expect(deploy.stdout).toContain("--dry-run: exiting now.");

    const files = (await readdir(bundle)).filter((name) => name.endsWith(".js"));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const code = await readFile(join(bundle, file), "utf8");
      for (const pattern of FORBIDDEN) {
        expect(code.includes(pattern), `${file} contains ${pattern}`).toBe(false);
      }
    }
  }, 600_000);
});
