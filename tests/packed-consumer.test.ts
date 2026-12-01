import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// Packed-artifact consumer check: packs this package, installs the tarball into a fresh Node ESM
// consumer, and compares the runtime exports of every public entry with the expected list. Then the
// installed CLI runs against an empty filesystem storage. No database and no network registry beyond
// the dependencies needed by `bun add` are used.
const run = promisify(execFile);
const REPO = join(import.meta.dir, "..");
const ENV = { ...process.env, CI: "1" };

/** Runtime exports of src/index.ts. Types are erased, so they are not listed. */
const ROOT_EXPORTS = [
  "BackupExecutorError",
  "BackupStorageError",
  "BACKUP_JOB_QUEUE",
  "DEFAULT_RETENTION_POLICY",
  "EncryptionError",
  "GitHubActionsExecutorError",
  "PROTECTED_RECENT_SNAPSHOTS",
  "backups",
  "cloudflareBackupScheduler",
  "cloudflareR2BackupStorage",
  "githubActionsBackupExecutor",
  "listBackups",
  "queueBackup",
  "selectRetention",
  "verifySnapshotRestore",
];

let tmp: string;
let app: string;

const exec = (file: string, args: string[], cwd: string) =>
  run(file, args, { cwd, env: ENV, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });

beforeAll(async () => {
  tmp = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "pb-packed-consumer-"));
  await exec("bun", ["run", "build"], REPO);
  const pack = join(tmp, "pack");
  await mkdir(pack);
  await exec("bun", ["pm", "pack", "--destination", pack], REPO);
  const tarball = join(pack, (await readdir(pack)).find((name) => name.endsWith(".tgz")) ?? "");
  app = join(tmp, "consumer");
  await mkdir(app);
  await writeFile(
    join(app, "package.json"),
    '{"name":"consumer","private":true,"type":"module"}\n',
  );
  await exec("bun", ["add", tarball], app);
});

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe("packed consumer", () => {
  test("root and cloudflare-worker entries export exactly the documented runtime names", async () => {
    await writeFile(
      join(app, "exports.mjs"),
      [
        'import * as root from "@klnap/payload-backups";',
        'import * as worker from "@klnap/payload-backups/cloudflare-worker";',
        "console.log(JSON.stringify({ root: Object.keys(root).sort(), worker: Object.keys(worker).sort() }));",
      ].join("\n"),
    );
    const { stdout } = await exec("node", ["exports.mjs"], app);
    const parsed = JSON.parse(stdout) as { root: string[]; worker: string[] };
    expect(parsed.root).toEqual([...ROOT_EXPORTS].sort());
    expect(parsed.worker).toEqual(["BackupScheduler", "default"]);
  }, 600_000);

  test("the installed declarations reject removed internals and test-only R2 options", async () => {
    await writeFile(
      join(app, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ["consumer.mts"],
      }),
    );
    await writeFile(
      join(app, "consumer.mts"),
      `import type { CloudflareR2Options } from "@klnap/payload-backups";
// @ts-expect-error manifest internals are not a root extension contract
import type { ManifestEncryption } from "@klnap/payload-backups";
// @ts-expect-error the plugin owns its scheduler integration
import type { BackupSchedulerAdapter } from "@klnap/payload-backups";
// @ts-expect-error scheduler health is not a root extension contract
import type { SchedulerHealth } from "@klnap/payload-backups";
// @ts-expect-error scheduler specs are not configured through the plugin
import type { ScheduleSpec } from "@klnap/payload-backups";
// @ts-expect-error low-level deletion is not a consumer API
import { deleteSnapshot } from "@klnap/payload-backups";
// @ts-expect-error deletion options are not public
import type { DeleteOptions } from "@klnap/payload-backups";
// @ts-expect-error deletion previews use the CLI and Payload operations
import { checkDeletion } from "@klnap/payload-backups";
// @ts-expect-error scaffolding uses the CLI
import { generateCloudflareProject } from "@klnap/payload-backups";
// @ts-expect-error scaffolding uses the CLI
import { generateGitHubActionsWorkflow } from "@klnap/payload-backups";
// @ts-expect-error the plugin validates executor adapters
import { defineBackupExecutor } from "@klnap/payload-backups";
// @ts-expect-error scheduler instances are owned by the plugin
import { defineBackupScheduler } from "@klnap/payload-backups";
// @ts-expect-error cron parsing is an implementation utility; plugin configuration validates it
import { parseCron } from "@klnap/payload-backups";
// @ts-expect-error the plugin owns its signed dispatch endpoint
import { handleBackupDispatch } from "@klnap/payload-backups";
// @ts-expect-error the dispatch route is an implementation detail
import { DISPATCH_PATH } from "@klnap/payload-backups";
// @ts-expect-error local execution is the plugin default
import { localBackupExecutor } from "@klnap/payload-backups";
const options: CloudflareR2Options = {
  accountId: "account",
  bucket: "bucket",
  accessKeyId: "key",
  secretAccessKey: "secret",
  // @ts-expect-error test clients are private to the package tests
  client: { send: async () => ({}) },
};
const optionsWithLimits: CloudflareR2Options = {
  accountId: "account",
  bucket: "bucket",
  accessKeyId: "key",
  secretAccessKey: "secret",
  // @ts-expect-error reduced upload limits are private to the package tests
  limits: { singlePutBytes: 10, partBytes: 5 },
};
void [deleteSnapshot, checkDeletion, generateCloudflareProject,
  generateGitHubActionsWorkflow, defineBackupExecutor, defineBackupScheduler, localBackupExecutor,
  parseCron, handleBackupDispatch, DISPATCH_PATH, options, optionsWithLimits];
`,
    );
    await exec(join(REPO, "node_modules/.bin/tsc"), ["--project", "tsconfig.json"], app);
  }, 600_000);

  test("the installed CLI prints help, lists an empty filesystem namespace, and runs doctor", async () => {
    const bin = join(app, "node_modules", ".bin", "payload-backups");
    const help = await exec("node", [bin, "--help"], app);
    expect(help.stdout).toContain("Usage: payload-backups <command>");

    // doctor reports a missing storage directory as a failure, so the directory must exist first.
    const storage = join(app, "storage");
    await mkdir(storage);
    const flags = ["--storage-dir", storage, "--namespace", "consumer/test", "--json"];
    const list = await exec("node", [bin, "list", ...flags], app);
    expect(JSON.parse(list.stdout)).toEqual({ snapshots: [], incomplete: [] });

    const doctor = await exec("node", [bin, "doctor", ...flags], app);
    expect(JSON.parse(doctor.stdout).healthy).toBe(true);
  }, 600_000);
});
