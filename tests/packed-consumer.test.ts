import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { SETUP_BUDGET_MS, setupExec } from "./support/setup-exec.js";

// Packed-artifact consumer check: packs this package, installs the tarball into a fresh Node ESM
// consumer, and compares the runtime exports of every public entry with the expected list. Then the
// installed CLI runs against an empty filesystem storage. This is a headless consumer, so npm's
// legacy peer handling avoids installing Payload host peers that this test does not exercise.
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
  "cloudflareR2BackupStorage",
  "defineBackupTriggerProvider",
  "defineBackupConfiguration",
  "runBackupWithProviders",
  "githubActionsBackupTrigger",
  "githubActionsBackupExecutor",
  "localCronBackupTrigger",
  "listBackups",
  "queueBackup",
  "selectRetention",
  "verifySnapshotRestore",
];

let tmp: string;
let app: string;
let tarball: string;

const TSC = join(REPO, "node_modules/.bin/tsc");
const writeTsconfig = (dir: string) =>
  writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        skipLibCheck: false,
        module: "nodenext",
        moduleResolution: "nodenext",
        target: "es2022",
        noEmit: true,
        types: ["node"],
        typeRoots: [join(REPO, "node_modules/@types")],
      },
      include: ["*.ts"],
    }),
  );
/** tsc diagnostics for a consumer project, or an empty string when it passes. */
const typecheck = (dir: string) =>
  run(TSC, ["-p", "."], { cwd: dir, env: ENV, maxBuffer: 16 * 1024 * 1024 }).then(
    () => "",
    (error: { stdout?: string }) => error.stdout ?? "failed",
  );

const exec = (file: string, args: string[], cwd: string) =>
  run(file, args, { cwd, env: ENV, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });

beforeAll(async () => {
  const budget = AbortSignal.timeout(SETUP_BUDGET_MS);
  const step = (file: string, args: string[], cwd: string) =>
    setupExec(budget, file, args, { cwd, env: ENV });
  tmp = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "pb-packed-consumer-"));
  if (process.env.PAYLOAD_BACKUPS_TEST_TARBALL) {
    tarball = resolve(process.env.PAYLOAD_BACKUPS_TEST_TARBALL);
  } else {
    await step("bun", ["run", "build"], REPO);
    const pack = join(tmp, "pack");
    await mkdir(pack);
    await step("bun", ["pm", "pack", "--destination", pack], REPO);
    tarball = join(pack, (await readdir(pack)).find((name) => name.endsWith(".tgz")) ?? "");
  }
  app = join(tmp, "consumer");
  await mkdir(app);
  await writeFile(
    join(app, "package.json"),
    '{"name":"consumer","private":true,"type":"module"}\n',
  );
  await step(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps", tarball],
    app,
  );
  // The consumer provides its declared Payload host peer from this repository's pinned install.
  await symlink(join(REPO, "node_modules/payload"), join(app, "node_modules/payload"), "dir");
});

afterAll(async () => {
  if (tmp) await rm(tmp, { recursive: true, force: true });
});

describe("packed consumer", () => {
  test("the published artifact has no Admin entrypoint or frontend peer dependencies", async () => {
    const manifest = JSON.parse(
      await readFile(join(app, "node_modules/@klnap/payload-backups/package.json"), "utf8"),
    ) as {
      exports: Record<string, unknown>;
      peerDependencies: Record<string, string>;
      dependencies: Record<string, string>;
    };
    expect(manifest.exports).not.toHaveProperty("./admin");
    expect(manifest.peerDependencies).toEqual({ payload: "~3.94.2" });
    expect(manifest.dependencies).not.toHaveProperty("react");
    expect(manifest.dependencies).not.toHaveProperty("@payloadcms/ui");

    await writeFile(join(app, "admin-entry.mjs"), 'import "@klnap/payload-backups/admin";\n');
    const result = await run("node", ["admin-entry.mjs"], {
      cwd: app,
      env: ENV,
      timeout: 600_000,
      maxBuffer: 16 * 1024 * 1024,
    }).then(
      () => undefined,
      (error: { stderr?: string }) => error.stderr,
    );
    expect(result).toContain("ERR_PACKAGE_PATH_NOT_EXPORTED");
  });

  test("the root entry exports the documented runtime names and no Worker subpath exists", async () => {
    await writeFile(
      join(app, "exports.mjs"),
      [
        'import * as root from "@klnap/payload-backups";',
        "console.log(JSON.stringify(Object.keys(root).sort()));",
      ].join("\n"),
    );
    const { stdout } = await exec("node", ["exports.mjs"], app);
    expect(JSON.parse(stdout)).toEqual([...ROOT_EXPORTS].sort());
    const manifest = JSON.parse(
      await readFile(join(app, "node_modules/@klnap/payload-backups/package.json"), "utf8"),
    ) as { exports: Record<string, unknown> };
    expect(manifest.exports).not.toHaveProperty("./cloudflare-worker");
    await writeFile(
      join(app, "worker-entry.mjs"),
      'import "@klnap/payload-backups/cloudflare-worker";\n',
    );
    const workerResult = await run("node", ["worker-entry.mjs"], { cwd: app, env: ENV }).then(
      () => undefined,
      (error: { stderr?: string }) => error.stderr,
    );
    expect(workerResult).toContain("ERR_PACKAGE_PATH_NOT_EXPORTED");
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
import type { BackupTriggerProvider, BackupExecutorAdapter, BackupStorageAdapter, BackupConfiguration } from "@klnap/payload-backups";
import { backups, defineBackupConfiguration, defineBackupTriggerProvider, runBackupWithProviders } from "@klnap/payload-backups";
import type { BackupsPluginOptions } from "@klnap/payload-backups";
// @ts-expect-error Cloudflare Worker scheduling is archived, not an active provider export
import { cloudflareBackupScheduler } from "@klnap/payload-backups";
// @ts-expect-error the removed Worker scheduler source is not a plugin option
const workerSchedule: BackupsPluginOptions = { storage: {} as BackupStorageAdapter, scheduleSource: "cloudflare-worker" };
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
import { generateGitHubActionsWorkflow } from "@klnap/payload-backups";
// @ts-expect-error the plugin validates executor adapters
import { defineBackupExecutor } from "@klnap/payload-backups";
// @ts-expect-error scheduler instances are owned by the plugin
import { defineBackupScheduler } from "@klnap/payload-backups";
// @ts-expect-error cron parsing is an implementation utility; plugin configuration validates it
import { parseCron } from "@klnap/payload-backups";
// @ts-expect-error signed Worker dispatch is not an active package API
import { handleBackupDispatch } from "@klnap/payload-backups";
// @ts-expect-error the Worker dispatch route is removed
import { DISPATCH_PATH } from "@klnap/payload-backups";
// @ts-expect-error local execution is the plugin default
import { localBackupExecutor } from "@klnap/payload-backups";
const options: CloudflareR2Options = {
  accountId: "account",
  bucket: "bucket",
  accessKeyId: "key",
  secretAccessKey: "secret",
  namespace: "consumer/test",
  // @ts-expect-error test clients are private to the package tests
  client: { send: async () => ({}) },
};
const optionsWithLimits: CloudflareR2Options = {
  accountId: "account",
  bucket: "bucket",
  accessKeyId: "key",
  secretAccessKey: "secret",
  namespace: "consumer/test",
  // @ts-expect-error reduced upload limits are private to the package tests
  limits: { singlePutBytes: 10, partBytes: 5 },
};
const trigger: BackupTriggerProvider = defineBackupTriggerProvider({
  name: "consumer-trigger",
  capabilities: ["recurring"],
  generate: ({ cron }) => ({ configuration: cron, instructions: [] }),
});
const executor: BackupExecutorAdapter = {
  name: "consumer-executor", mode: "local",
  async execute(request, runLocally) {
    const result = await runLocally();
    return { requestId: request.requestId, state: result.status === "completed" ? "completed" : "failed" };
  },
};
const storage: BackupStorageAdapter = {
  name: "consumer-storage",
  namespace: "consumer/test",
  coordinationSafe: true,
  async put(key) { return { key, size: 0 }; },
  async get(key) { return { key, size: 0 }; },
  async stat() { return null; },
  async *list() {},
  async delete() {},
};
const configuration: BackupConfiguration = { trigger, executor, storage };
// @ts-expect-error namespace belongs to the storage provider
const invalidConfiguration: BackupConfiguration = { trigger, executor, storage, namespace: "wrong/place" };
// @ts-expect-error plugin root configuration has no namespace option
backups({ storage, namespace: "wrong/place" });
void runBackupWithProviders(configuration, { connectionString: "postgresql://localhost/db" }, { requestId: "consumer-test", trigger: "manual" });
void [trigger, executor, storage, invalidConfiguration];
void [deleteSnapshot, checkDeletion,
  generateGitHubActionsWorkflow, defineBackupExecutor, defineBackupScheduler, localBackupExecutor,
  parseCron, handleBackupDispatch, DISPATCH_PATH, cloudflareBackupScheduler, workerSchedule, options, optionsWithLimits];
`,
    );
    await exec(join(REPO, "node_modules/.bin/tsc"), ["--project", "tsconfig.json"], app);
  }, 600_000);

  test("the installed CLI prints help, lists an empty filesystem namespace, and runs doctor", async () => {
    const bin = join(app, "node_modules", ".bin", "payload-backups");
    const help = await exec("node", [bin, "--help"], app);
    expect(help.stdout).toContain("Usage: payload-backups <command>");
    expect(help.stdout).toContain("init local --cron");
    const localTrigger = await exec(
      "node",
      [bin, "init", "local", "--cron", "17 3 * * *", "--namespace", "consumer/test"],
      app,
    );
    expect(localTrigger.stdout).toContain("17 3 * * *");
    expect(localTrigger.stdout).toContain("crontab -e");
    expect(localTrigger.stdout).toContain(join(app, "node_modules/.bin/payload-backups"));

    // doctor reports a missing storage directory as a failure, so the directory must exist first.
    const storage = join(app, "storage");
    await mkdir(storage);
    const flags = ["--storage-dir", storage, "--namespace", "consumer/test", "--json"];
    const list = await exec("node", [bin, "list", ...flags], app);
    expect(JSON.parse(list.stdout)).toEqual({ snapshots: [], incomplete: [] });

    const doctor = await exec("node", [bin, "doctor", ...flags], app);
    expect(JSON.parse(doctor.stdout).healthy).toBe(true);
  }, 600_000);

  test("packed third-party trigger and executor contracts can be invoked", async () => {
    await writeFile(
      join(app, "providers.mjs"),
      `import { defineBackupTriggerProvider, localCronBackupTrigger, githubActionsBackupTrigger } from "@klnap/payload-backups";
const custom = defineBackupTriggerProvider({
  name: "consumer-trigger", capabilities: ["recurring"],
  generate: ({ cron }) => ({ configuration: cron, instructions: [] }),
});
const spec = { cron: "17 3 * * *", namespace: "consumer/test", command: ["payload-backups", "create"] };
const generated = custom.generate(spec);
const local = localCronBackupTrigger().generate(spec);
const github = githubActionsBackupTrigger().generate(spec);
let invoked = false;
const executor = { name: "consumer-executor", mode: "local", async execute(request, run) {
  invoked = true;
  const result = await run();
  return { requestId: request.requestId, state: result.state };
} };
const result = await executor.execute({ requestId: "consumer-run", trigger: "manual" }, async () => ({ state: "completed" }));
const objects = new Map();
const storage = { name: "consumer-storage", namespace: "consumer/test", coordinationSafe: true, async put(key, source) { objects.set(key, source); return { key, size: 1 }; }, async get(key) { return { key, size: 1 }; }, async stat(key) { return objects.has(key) ? { key, size: 1 } : null; }, async *list() { for (const key of objects.keys()) yield { key, size: 1 }; }, async delete(key) { objects.delete(key); } };
const providers = { trigger: custom, execution: executor, storage };
await providers.storage.put("consumer/object", "data");
if (!invoked || result.state !== "completed" || generated.configuration !== spec.cron || !local.configuration || !github.configuration.includes("workflow_dispatch" ) || !(await providers.storage.stat("consumer/object"))) process.exit(1);
`,
    );
    await exec("node", ["providers.mjs"], app);
  }, 600_000);

  test.skipIf(!process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL)(
    "installed package composes independent providers through a real PostgreSQL backup and recovery",
    async () => {
      await exec(
        "psql",
        [
          process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL!,
          "-v",
          "ON_ERROR_STOP=1",
          "-c",
          'drop table if exists pb_provider_fixture; create table pb_provider_fixture(id integer primary key, payload jsonb not null); insert into pb_provider_fixture values (1, \'{"label":"one"}\'), (2, \'{"label":"two"}\'), (3, \'{"label":"three"}\')',
        ],
        app,
      );
      await writeFile(
        join(app, "lifecycle.mjs"),
        `
import { createHash, randomBytes } from "node:crypto";
import { copyFile, link, mkdir, open, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { BackupStorageError, defineBackupConfiguration, defineBackupTriggerProvider, runBackupWithProviders, verifySnapshotRestore } from "@klnap/payload-backups";
const root = ${JSON.stringify(join(app, "provider-storage"))};
const source = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const keyPath = (key) => join(root, ...key.split("/"));
const hash = (b) => createHash("sha256").update(b).digest("hex");
const withCasLock = async (key, action) => {
  const lockPath = join(root, ".locks", hash(Buffer.from(key)) + ".lock");
  await mkdir(dirname(lockPath), { recursive: true });
  const token = randomBytes(16).toString("hex");
  const started = Date.now();
  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
      await handle.close();
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const owner = JSON.parse(await readFile(lockPath, "utf8"));
        try { process.kill(owner.pid, 0); }
        catch (probeError) { stale = probeError.code === "ESRCH"; }
      } catch {
        const info = await stat(lockPath).catch(() => null);
        stale = Boolean(info && Date.now() - info.mtimeMs > 30000);
      }
      if (stale) {
        throw new BackupStorageError(
          "busy",
          "A previous conditional write was interrupted; remove the stale lock only after confirming no writer is active.",
        );
      }
      if (Date.now() - started > 30000) throw new BackupStorageError("busy", "Conditional write lock is busy.");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  try { return await action(); }
  finally {
    try {
      const owner = JSON.parse(await readFile(lockPath, "utf8"));
      if (owner.token === token) await unlink(lockPath);
    } catch {}
  }
};
const storage = { name: "consumer-fs", namespace: "consumer/test", coordinationSafe: true,
 async put(key, file, options) {
  const dst=keyPath(key); await mkdir(dirname(dst),{recursive:true});
  const tmp=dst+".tmp-"+randomBytes(8).toString("hex"); await copyFile(file,tmp);
  try {
   const publish = async () => {
    if(options.ifMatch){ const old=hash(await readFile(dst)); if(old!==options.ifMatch) throw new BackupStorageError("changed","ETag mismatch"); await rename(tmp,dst); }
    else await link(tmp,dst);
   };
   if(options.ifMatch) await withCasLock(key,publish); else await publish();
  } catch(e) { await rm(tmp,{force:true}); if(e.code==="EEXIST") throw new BackupStorageError("exists","Already exists"); throw e; }
  const b=await readFile(dst); return {key,size:b.length,etag:hash(b)};
 },
 async get(key,dst){ await copyFile(keyPath(key),dst).catch(e=>{if(e.code==="ENOENT") throw new BackupStorageError("not-found","Not found"); throw e;}); return this.stat(key); },
 async stat(key){ try {const b=await readFile(keyPath(key));return {key,size:b.length,etag:hash(b)}}catch(e){if(e.code==="ENOENT")return null;throw e;} },
 async *list(prefix){const base=keyPath(prefix); const walk=async function*(d){for(const x of await readdir(d,{withFileTypes:true}).catch(()=>[])){const p=join(d,x.name);if(x.isDirectory())yield*walk(p);else if(!x.name.includes(".tmp-"))yield p}};for await(const p of walk(base)) yield {key:relative(root,p).split(sep).join("/"),size:(await stat(p)).size};},
 async delete(key){await rm(keyPath(key),{force:true});}
};
let dispatched=false;
const trigger=defineBackupTriggerProvider({name:"consumer-event",capabilities:["event"],generate:({cron})=>({configuration:cron,instructions:[]}),async invoke(request,execute){dispatched=true;return execute();}});
const executor={name:"consumer-worker",mode:"local",async execute(request,run){const r=await run();return {requestId:request.requestId,state:r.status==="completed"?"completed":"running",snapshotId:r.snapshotId};}};
const config=defineBackupConfiguration({trigger,executor,storage});
try { defineBackupConfiguration({...config,storage:{...storage,coordinationSafe:false}}); throw new Error("unsafe storage was accepted"); } catch(e) { if(e.message==="unsafe storage was accepted") throw e; }
try { await runBackupWithProviders({...config,executor:{...executor,async execute(){throw new Error("executor failure fixture")}}},{connectionString:source},{requestId:"expected-failure",trigger:"manual"}); throw new Error("executor failure was swallowed"); } catch(e) { if(e.message==="executor failure was swallowed") throw e; if(e.message!=="executor failure fixture") throw e; }
const request={requestId:"custom-provider-integration",trigger:"manual"};
const result=await runBackupWithProviders(config,{connectionString:source},request);
if(!dispatched||result.state!=="completed"||!result.snapshotId)throw new Error("composed backup did not complete");
const recovered=await verifySnapshotRestore({storage},result.snapshotId,{server:{connectionString:source},checkApplication:(target)=>{const url=new URL(target.connectionString);const env={...process.env,PGHOST:url.hostname,PGPORT:url.port||"5432",PGUSER:decodeURIComponent(url.username),PGPASSWORD:decodeURIComponent(url.password),PGDATABASE:decodeURIComponent(url.pathname.slice(1))};const count=execFileSync("psql",["-At","-c","select count(*) from pb_provider_fixture"],{encoding:"utf8",env}).trim();if(count!=="3")throw new Error("recovered fixture count mismatch: "+count);}});
if(recovered.level!=="application-verified")throw new Error("restore validation did not run");
console.log(JSON.stringify({state:result.state,recovery:recovered.level,providers:[trigger.name,executor.name,storage.name]}));
`,
      );
      const output = await exec("node", ["lifecycle.mjs"], app);
      expect(output.stdout).toContain('"recovery":"application-verified"');
    },
    600_000,
  );
  test("the CLI and root runtime exports load without Payload installed", async () => {
    const manifest = JSON.parse(
      await readFile(join(app, "node_modules/@klnap/payload-backups/package.json"), "utf8"),
    ) as { peerDependenciesMeta?: Record<string, { optional?: boolean }> };
    expect(manifest.peerDependenciesMeta?.payload?.optional).toBe(true);

    const bare = join(tmp, "consumer-no-payload");
    await mkdir(bare);
    await writeFile(join(bare, "package.json"), '{"name":"bare","private":true,"type":"module"}\n');
    await exec("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], bare);
    await expect(readdir(join(bare, "node_modules/payload"))).rejects.toThrow();
    await writeFile(
      join(bare, "entry.mjs"),
      'const root = await import("@klnap/payload-backups"); if (typeof root.runBackupWithProviders !== "function") throw new Error("missing export");\n',
    );
    await exec("node", ["entry.mjs"], bare);
    await writeFile(
      join(bare, "headless.mjs"),
      'const h = await import("@klnap/payload-backups/headless"); if (typeof h.runBackupWithProviders !== "function" || "backups" in h) throw new Error("unexpected headless exports");\n',
    );
    await exec("node", ["headless.mjs"], bare);

    // Strict declarations: the headless entry type-checks without Payload; the root names Payload.
    await writeTsconfig(bare);
    await writeFile(
      join(bare, "headless.ts"),
      'import { cloudflareR2BackupStorage, defineBackupConfiguration, runBackupWithProviders, verifySnapshotRestore, type BackupStorageAdapter } from "@klnap/payload-backups/headless";\nexport const used: [unknown, unknown, unknown, unknown, BackupStorageAdapter?] = [cloudflareR2BackupStorage, defineBackupConfiguration, runBackupWithProviders, verifySnapshotRestore];\n',
    );
    expect(await typecheck(bare)).toBe("");
    await writeFile(
      join(bare, "root.ts"),
      'import { backups } from "@klnap/payload-backups";\nexport { backups };\n',
    );
    const rootErrors = await typecheck(bare);
    expect(rootErrors).toContain("Cannot find module 'payload'");
    expect(rootErrors).not.toContain("headless.ts");
    const help = await exec("npx", ["--no-install", "payload-backups", "--help"], bare);
    expect(help.stdout).toContain("Usage: payload-backups <command>");
  });

  test("the root entry type-checks with Payload installed, with no diagnostics from this package", async () => {
    await writeTsconfig(app);
    await writeFile(
      join(app, "plugin.ts"),
      'import { backups, cloudflareR2BackupStorage, type BackupsPluginOptions } from "@klnap/payload-backups";\nconst options: BackupsPluginOptions = { storage: cloudflareR2BackupStorage({ accountId: "a", bucket: "b", accessKeyId: "c", secretAccessKey: "d", namespace: "acme/production" }) };\nexport const plugin = backups(options);\n',
    );
    // Payload's own declarations are not strict-clean, so only this package's diagnostics are asserted.
    const diagnostics = (await typecheck(app))
      .split("\n")
      .filter((line) => line.includes("@klnap/payload-backups") || line.startsWith("plugin.ts"));
    expect(diagnostics).toEqual([]);
  }, 600_000);
});
