import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudflareError } from "../src/cloudflare/errors.js";
import { generateCloudflareProject, MANIFEST_FILE } from "../src/cloudflare/generator.js";

const PROJECT = "workers/payload-backups";
const LOCK = "workers/.payload-backups.payload-backups-init.lock";
const isRoot = process.getuid?.() === 0;
const sha = (content: string): string =>
  new Bun.CryptoHasher("sha256").update(content).digest("hex");

let root: string;
let outside: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pb-cf-fs-"));
  outside = await mkdtemp(join(tmpdir(), "pb-cf-outside-"));
  await writeFile(join(root, "payload.config.ts"), "export default {};\n");
});

afterEach(async () => {
  await chmod(root, 0o755).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

const run = (options: { name?: string; directory?: string; overwrite?: boolean } = {}) =>
  generateCloudflareProject({ applicationRoot: root, ...options });

const failure = async (promise: Promise<unknown>): Promise<CloudflareError> => {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(CloudflareError);
  return error as CloudflareError;
};

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

const manifestOf = async (dir: string) =>
  JSON.parse(await readFile(join(dir, MANIFEST_FILE), "utf8")) as {
    files: Record<string, string>;
    packageVersion: string;
  };

describe("generateCloudflareProject: writing", () => {
  test("writes the default project under workers/payload-backups with mode 0755 and a restricted .dev.vars.example", async () => {
    const result = await run();
    expect(result.directory).toBe(join(root, PROJECT));
    expect(result.unchanged).toBe(false);
    expect(result.written).toHaveLength(7);
    expect((await lstat(join(root, "workers"))).mode & 0o777).toBe(0o755);
    expect((await lstat(join(root, PROJECT))).mode & 0o777).toBe(0o755);
    expect((await lstat(join(root, PROJECT, ".dev.vars.example"))).mode & 0o777).toBe(0o600);
    expect(await exists(join(root, LOCK))).toBe(false);
  });

  test("a symlinked subdirectory inside the target is refused and nothing outside is written", async () => {
    const target = join(root, "workers", "payload-backups");
    await run({ name: "payload-backups", directory: target });
    // Replace the generated src directory with a symlink to a directory outside the application.
    const { rm: removeDir, symlink } = await import("node:fs/promises");
    await removeDir(join(target, "src"), { recursive: true, force: true });
    await symlink(outside, join(target, "src"));
    await writeFile(join(outside, "index.ts"), "// outside, must stay untouched\n");
    await chmod(join(target, MANIFEST_FILE), 0o644);
    const error = await failure(
      run({ name: "payload-backups", directory: target, overwrite: true }),
    );
    expect(error.code).toBe("INVALID_TARGET_PATH");
    expect(await readFile(join(outside, "index.ts"), "utf8")).toBe(
      "// outside, must stay untouched\n",
    );
  });

  test("a repeated run on an unchanged project is a successful no-op", async () => {
    await run();
    const before = await readFile(join(root, PROJECT, "wrangler.jsonc"), "utf8");
    const again = await run();
    expect(again.unchanged).toBe(true);
    expect(again.written).toEqual([]);
    expect(await readFile(join(root, PROJECT, "wrangler.jsonc"), "utf8")).toBe(before);
  });

  test("accepts an existing empty directory", async () => {
    await mkdir(join(root, PROJECT), { recursive: true });
    expect((await run()).unchanged).toBe(false);
  });

  test("a non-empty directory that is not a previous initialization is DIRECTORY_CONFLICT and keeps its files", async () => {
    await mkdir(join(root, PROJECT), { recursive: true });
    await writeFile(join(root, PROJECT, "notes.txt"), "mine");
    const error = await failure(run());
    expect(error.code).toBe("DIRECTORY_CONFLICT");
    expect(error.exitStatus).toBe(2);
    expect(await readFile(join(root, PROJECT, "notes.txt"), "utf8")).toBe("mine");
    expect(await exists(join(root, PROJECT, "wrangler.jsonc"))).toBe(false);
  });

  test("a target that is a file is DIRECTORY_CONFLICT", async () => {
    await mkdir(join(root, "workers"));
    await writeFile(join(root, PROJECT), "file");
    expect((await failure(run())).code).toBe("DIRECTORY_CONFLICT");
  });
});

describe("generateCloudflareProject: customized projects", () => {
  test("a customized file blocks the run without --overwrite and is left alone with it", async () => {
    await run();
    const readme = join(root, PROJECT, "README.md");
    await writeFile(readme, "my own notes\n");

    expect((await failure(run())).code).toBe("DIRECTORY_CONFLICT");
    expect(await readFile(readme, "utf8")).toBe("my own notes\n");

    const forced = await run({ overwrite: true });
    expect(forced.customized).toEqual([readme]);
    expect(forced.written).toEqual([join(root, PROJECT, MANIFEST_FILE)]);
    expect(await readFile(readme, "utf8")).toBe("my own notes\n");
  });

  test("--overwrite replaces an unchanged generated file of the previous generation", async () => {
    await run();
    const readme = join(root, PROJECT, "README.md");
    const manifestPath = join(root, PROJECT, MANIFEST_FILE);
    const previous = await manifestOf(join(root, PROJECT));
    await writeFile(readme, "old generated text\n");
    previous.files["README.md"] = sha("old generated text\n");
    await writeFile(manifestPath, JSON.stringify(previous));

    expect((await failure(run())).code).toBe("DIRECTORY_CONFLICT");
    const result = await run({ overwrite: true });
    expect(result.written).toContain(readme);
    expect(result.customized).toEqual([]);
    expect(await readFile(readme, "utf8")).toContain("Deploy");
  });

  test("a manifest of another Worker name in the same directory is DIRECTORY_CONFLICT", async () => {
    await run({ name: "payload-backups-two", directory: PROJECT });
    expect((await failure(run({ name: "payload-backups" }))).code).toBe("DIRECTORY_CONFLICT");
  });
});

describe("generateCloudflareProject: names and siblings", () => {
  test("INVALID_WORKER_NAME is raised before anything is written", async () => {
    const error = await failure(run({ name: "Bad_Name" }));
    expect(error.code).toBe("INVALID_WORKER_NAME");
    expect(error.message).toContain('"Bad_Name"');
    expect(await exists(join(root, "workers"))).toBe(false);
  });

  test("WORKER_NAME_CONFLICT for the same name in a sibling directory, and nothing it created remains", async () => {
    await run();
    const error = await failure(run({ name: "payload-backups", directory: "workers/other" }));
    expect(error.code).toBe("WORKER_NAME_CONFLICT");
    expect(error.exitStatus).toBe(2);
    expect(await exists(join(root, "workers/other"))).toBe(false);
    expect(await exists(join(root, PROJECT, "wrangler.jsonc"))).toBe(true);
  });

  test("different Worker names in sibling directories do not interfere", async () => {
    const results = await Promise.all([
      run({ name: "payload-backups", directory: "workers/a" }),
      run({ name: "payload-backups-b", directory: "workers/b" }),
    ]);
    expect(results.map((result) => result.unchanged)).toEqual([false, false]);
    expect(await readFile(join(root, "workers/b/wrangler.jsonc"), "utf8")).toContain(
      '"name": "payload-backups-b"',
    );
  });

  test("concurrent initialization of the same Worker: one writes, the other is refused or no-ops", async () => {
    const outcomes = await Promise.allSettled([run(), run()]);
    const codes = outcomes.map((outcome) =>
      outcome.status === "fulfilled" ? "ok" : (outcome.reason as CloudflareError).code,
    );
    expect(codes.filter((code) => code === "ok").length).toBeGreaterThanOrEqual(1);
    for (const code of codes) expect(["ok", "INIT_IN_PROGRESS"]).toContain(code);
    expect(await exists(join(root, LOCK))).toBe(false);
  });
});

describe("generateCloudflareProject: lock", () => {
  test("a fresh lock held by another attempt is INIT_IN_PROGRESS and is not removed", async () => {
    await mkdir(join(root, "workers"));
    const holder = JSON.stringify({ pid: 4242, startedAt: new Date().toISOString() });
    await writeFile(join(root, LOCK), holder);
    expect((await failure(run())).code).toBe("INIT_IN_PROGRESS");
    expect(await readFile(join(root, LOCK), "utf8")).toBe(holder);
    expect(await exists(join(root, PROJECT))).toBe(false);
  });

  test("a stale lock older than 10 minutes is SCAFFOLD_INCOMPLETE and is reported, not removed", async () => {
    await mkdir(join(root, "workers"));
    const old = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    await writeFile(join(root, LOCK), JSON.stringify({ pid: 4242, startedAt: old }));
    const error = await failure(run());
    expect(error.code).toBe("SCAFFOLD_INCOMPLETE");
    expect(error.message).toContain(old);
    expect(await exists(join(root, LOCK))).toBe(true);
    expect(await exists(join(root, PROJECT))).toBe(false);
  });
});

describe("generateCloudflareProject: target path safety", () => {
  test("an absolute path outside the application root is INVALID_TARGET_PATH", async () => {
    expect((await failure(run({ directory: join(outside, "worker") }))).code).toBe(
      "INVALID_TARGET_PATH",
    );
    expect(await exists(join(outside, "worker"))).toBe(false);
  });

  test("a relative path with .. that escapes the root is INVALID_TARGET_PATH", async () => {
    expect((await failure(run({ directory: "../escape" }))).code).toBe("INVALID_TARGET_PATH");
    expect((await failure(run({ directory: "." }))).code).toBe("INVALID_TARGET_PATH");
  });

  test("a .. path that stays inside the root is accepted", async () => {
    const result = await run({ directory: "workers/../workers/inside" });
    expect(result.directory).toBe(join(root, "workers/inside"));
  });

  test("an absolute path inside the root is accepted", async () => {
    const result = await run({ directory: join(root, "workers/absolute") });
    expect(result.directory).toBe(join(root, "workers/absolute"));
  });

  test("a symlink as the target is INVALID_TARGET_PATH", async () => {
    await mkdir(join(root, "workers"));
    await mkdir(join(outside, "real"));
    await symlink(join(outside, "real"), join(root, PROJECT));
    expect((await failure(run())).code).toBe("INVALID_TARGET_PATH");
    expect(await readdir(join(outside, "real"))).toEqual([]);
  });

  test("a symlink in the middle of the path is INVALID_TARGET_PATH", async () => {
    await mkdir(join(outside, "elsewhere"));
    await symlink(join(outside, "elsewhere"), join(root, "workers"));
    expect((await failure(run())).code).toBe("INVALID_TARGET_PATH");
    expect(await readdir(join(outside, "elsewhere"))).toEqual([]);
  });

  test("a payload.config is required: MISSING_CONFIGURATION without it, and nothing is created", async () => {
    await rm(join(root, "payload.config.ts"));
    expect((await failure(run())).code).toBe("MISSING_CONFIGURATION");
    expect(await exists(join(root, "workers"))).toBe(false);
  });
});

describe("generateCloudflareProject: failures", () => {
  test.skipIf(isRoot)(
    "PERMISSION_DENIED when a parent directory is read-only, and nothing is created",
    async () => {
      await mkdir(join(root, "workers"));
      await chmod(join(root, "workers"), 0o555);
      try {
        expect((await failure(run())).code).toBe("PERMISSION_DENIED");
      } finally {
        await chmod(join(root, "workers"), 0o755);
      }
      expect(await readdir(join(root, "workers"))).toEqual([]);
    },
  );

  test.skipIf(isRoot)(
    "a failure mid-write removes only the files this attempt created",
    async () => {
      await run();
      const project = join(root, PROJECT);
      const manifest = await manifestOf(project);
      const readme = join(project, "README.md");
      // Simulate a previous generation without .gitignore, with a README that is unchanged but outdated.
      const custom = "outdated generated text\n";
      await writeFile(readme, custom);
      manifest.files["README.md"] = sha(custom);
      delete manifest.files[".gitignore"];
      await rm(join(project, ".gitignore"));
      await writeFile(join(project, MANIFEST_FILE), JSON.stringify(manifest));
      await chmod(readme, 0o444);
      const manifestBefore = await readFile(join(project, MANIFEST_FILE), "utf8");
      try {
        expect((await failure(run({ overwrite: true }))).code).toBe("PERMISSION_DENIED");
      } finally {
        await chmod(readme, 0o644);
      }
      expect(await exists(join(project, ".gitignore"))).toBe(false);
      expect(await readFile(readme, "utf8")).toBe(custom);
      expect(await readFile(join(project, MANIFEST_FILE), "utf8")).toBe(manifestBefore);
      expect(await exists(join(root, LOCK))).toBe(false);
      expect(await exists(join(project, "src/index.ts"))).toBe(true);
    },
  );
});
