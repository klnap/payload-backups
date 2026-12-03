import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const example = join(root, "example/payload");
const envFile = join(example, ".env");
const composeFile = join(example, "compose.yaml");
const project = "payload-backups-playground";
const localBin = join(example, ".local-tools/bin");
const pathEnv = `${localBin}:${process.env.PATH ?? ""}`;
const mode = process.argv[2] ?? "dev";
const appEnv = (values: Record<string, string>) => ({ ...process.env, ...values, PATH: pathEnv });

function parseEnv(source: string) {
  return Object.fromEntries(
    source.split(/\r?\n/).flatMap((line) => {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      const [, name, value] = match ?? [];
      return name !== undefined && value !== undefined
        ? [[name, value.replace(/^['"]|['"]$/g, "")]]
        : [];
    }),
  );
}
const requireEnvValue = (value: string | undefined, name: string): string => {
  if (!value) throw new Error(`${name} is required.`);
  return value;
};
function run(command: string, args: string[], env: NodeJS.ProcessEnv = appEnv({}), cwd = example) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} failed (${result.status}).`);
}
function checkPort(port: number) {
  return new Promise<void>((resolvePort, reject) => {
    const server = createServer();
    server.once("error", () =>
      reject(
        new Error(
          `Payload playground port ${port} is already in use. Set BACKUPS_PAYLOAD_PORT in example/payload/.env and restart.`,
        ),
      ),
    );
    server.listen(port, "127.0.0.1", () =>
      server.close((error) => (error ? reject(error) : resolvePort())),
    );
  });
}
function compose(action: "up" | "stop", env: Record<string, string>) {
  try {
    run(
      "docker",
      [
        "compose",
        "--project-name",
        project,
        "--env-file",
        envFile,
        "-f",
        composeFile,
        ...(action === "up" ? ["up", "-d", "--wait"] : ["stop"]),
      ],
      appEnv(env),
    );
  } catch (error) {
    if (action === "up")
      throw new Error(
        `PostgreSQL did not start. If port ${env.BACKUPS_DB_PORT} is occupied, set BACKUPS_DB_PORT in example/payload/.env and retry. The existing volume was preserved.`,
      );
    throw error;
  }
}

async function ensureEnv(requireEncryptionTools = true) {
  try {
    await readFile(envFile, "utf8");
  } catch {
    await copyFile(join(example, ".env.example"), envFile);
  }
  const values = parseEnv(await readFile(envFile, "utf8"));
  values.BACKUPS_PAYLOAD_PORT =
    process.env.BACKUPS_PAYLOAD_PORT ?? values.BACKUPS_PAYLOAD_PORT ?? "3400";
  values.BACKUPS_DB_PORT = process.env.BACKUPS_DB_PORT ?? values.BACKUPS_DB_PORT ?? "55432";
  values.TZ = "UTC";
  values.DATABASE_URL = `postgres://backups_dev:backups_dev_only@127.0.0.1:${values.BACKUPS_DB_PORT}/payload_backups_dev`;
  values.RECOVERY_DATABASE_URL = `postgres://backups_dev:backups_dev_only@127.0.0.1:${values.BACKUPS_DB_PORT}/payload_backups_recovery`;
  values.PAYLOAD_SECRET =
    values.PAYLOAD_SECRET && !values.PAYLOAD_SECRET.startsWith("replace-")
      ? values.PAYLOAD_SECRET
      : randomBytes(32).toString("hex");
  values.PLAYGROUND_ADMIN_PASSWORD =
    values.PLAYGROUND_ADMIN_PASSWORD && !values.PLAYGROUND_ADMIN_PASSWORD.startsWith("replace-")
      ? values.PLAYGROUND_ADMIN_PASSWORD
      : randomBytes(18).toString("base64url");
  values.PLAYGROUND_ADMIN_EMAIL ||= "admin@example.local";
  values.BACKUP_STORAGE_DIR ||= "./data/backups";
  values.MEDIA_DIR ||= "./data/media";
  values.AGE_IDENTITY_FILE ||= "./data/local/age-identity.txt";
  if (requireEncryptionTools) {
    const identityPath = resolve(example, values.AGE_IDENTITY_FILE);
    await mkdir(dirname(identityPath), { recursive: true });
    try {
      await readFile(identityPath, "utf8");
    } catch {
      const generated = spawnSync("age-keygen", ["-o", identityPath], {
        cwd: example,
        env: appEnv(values),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (generated.error || generated.status !== 0)
        throw new Error(
          `Could not create the local age recovery key. Install age v1.3.2 and age-keygen on PATH or in ${localBin}.`,
        );
    }
    const identity = await readFile(identityPath, "utf8");
    const localRecipient = identity.match(/^# public key: (age1\S+)$/m)?.[1];
    if (!localRecipient)
      throw new Error(
        "Local age identity does not contain a public-key comment. Regenerate it with age-keygen after preserving any backups that need it.",
      );
    if (!values.AGE_RECIPIENT || values.AGE_RECIPIENT.startsWith("replace-"))
      values.AGE_RECIPIENT = localRecipient;
    if (values.AGE_RECIPIENT !== localRecipient)
      throw new Error(
        "AGE_RECIPIENT does not match the local AGE_IDENTITY_FILE. Keep the matching recovery identity in example/payload/data/local/.",
      );
  }
  values.PAYLOAD_BACKUPS_STORAGE_DIR = resolve(example, values.BACKUP_STORAGE_DIR);
  values.PAYLOAD_BACKUPS_NAMESPACE = "local/playground";
  values.PAYLOAD_BACKUPS_DATABASE_URL = values.DATABASE_URL;
  values.PAYLOAD_BACKUPS_TARGET_URL = values.RECOVERY_DATABASE_URL;
  await writeFile(
    envFile,
    `${Object.entries(values)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n")}\n`,
    { mode: 0o600 },
  );
  return values;
}

function checkTools(env: Record<string, string>) {
  if (!process.versions.bun) throw new Error("Start this playground with Bun 1.4.5 or newer.");
  const node = spawnSync("node", ["-p", "process.versions.node"], { encoding: "utf8" });
  if (node.error || Number(node.stdout.trim().split(".")[0]) < 22)
    throw new Error("Payload 3.94 requires Node.js 22 or newer on PATH.");
  run("docker", ["compose", "version"], appEnv(env));
  for (const tool of ["pg_dump", "pg_restore", "psql", "age", "age-keygen"]) {
    const result = spawnSync(
      tool,
      [tool.startsWith("pg_") || tool === "psql" ? "--version" : "--version"],
      { encoding: "utf8", env: appEnv(env) },
    );
    if (result.error || result.status !== 0)
      throw new Error(
        `${tool} is required on PATH. Install PostgreSQL client tools and the pinned age v1.3.2 CLI before starting.`,
      );
    if (tool.startsWith("pg_") && !result.stdout.trim().match(/\b(?:1[7-9]|[2-9]\d)\.\d+\b/))
      throw new Error(`${tool} version must be 17 or newer.`);
    if (tool === "age" && result.stdout.trim() !== "v1.3.2")
      throw new Error("This playground uses the package-tested age v1.3.2 CLI.");
  }
}

const env = await ensureEnv(mode === "dev" || mode === "db-prepare-recovery");
if (mode === "db-down") {
  compose("stop", env);
  process.exit(0);
}
run("docker", ["compose", "version"], appEnv(env));
if (mode === "db-up") {
  compose("up", env);
  console.info(`[payload-backups] PostgreSQL ready on 127.0.0.1:${env.BACKUPS_DB_PORT}`);
  process.exit(0);
}
if (mode === "db-prepare-recovery") {
  const psqlVersion = spawnSync("psql", ["--version"], { encoding: "utf8", env: appEnv(env) });
  if (psqlVersion.error || psqlVersion.status !== 0)
    throw new Error("psql is required to prepare the isolated recovery database.");
  compose("up", env);
  const recoveryName = "payload_backups_recovery";
  const query = `SELECT 1 FROM pg_database WHERE datname = '${recoveryName}'`;
  const sqlEnv = { ...appEnv(env), PGPASSWORD: "backups_dev_only" };
  const psqlArgs = (database: string, statement: string) => [
    "-h",
    "127.0.0.1",
    "-p",
    requireEnvValue(env.BACKUPS_DB_PORT, "BACKUPS_DB_PORT"),
    "-U",
    "backups_dev",
    "-d",
    database,
    "-Atqc",
    statement,
  ];
  const exists = spawnSync("psql", psqlArgs("postgres", query), { encoding: "utf8", env: sqlEnv });
  if (exists.error || exists.status !== 0)
    throw new Error(
      "Could not inspect the recovery database on this playground PostgreSQL instance.",
    );
  if (!exists.stdout.trim())
    run(
      "createdb",
      [
        "-h",
        "127.0.0.1",
        "-p",
        requireEnvValue(env.BACKUPS_DB_PORT, "BACKUPS_DB_PORT"),
        "-U",
        "backups_dev",
        "--maintenance-db=postgres",
        recoveryName,
      ],
      sqlEnv,
    );
  const empty = spawnSync(
    "psql",
    psqlArgs(
      recoveryName,
      "SELECT count(*) FROM pg_class WHERE relkind IN ('r','p','v','m','S','f') AND relnamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg_%' OR nspname = 'information_schema')",
    ),
    { encoding: "utf8", env: sqlEnv },
  );
  if (empty.error || empty.status !== 0 || Number(empty.stdout.trim()) > 0)
    throw new Error(
      "Recovery database already contains objects. Nothing was changed; choose and explicitly prepare a new empty local recovery database.",
    );
  console.info(`[payload-backups] Disposable recovery target is empty: ${recoveryName}`);
  process.exit(0);
}
if (mode !== "dev") throw new Error(`Unknown mode: ${mode}`);
checkTools(env);
await checkPort(Number(env.BACKUPS_PAYLOAD_PORT));
compose("up", env);
console.info("[payload-backups] PostgreSQL is healthy; preparing package and Payload artifacts");
run("bun", ["run", "build"], appEnv(env), root);
run("bun", ["run", "importmap"], appEnv(env));
run("bun", ["run", "types"], appEnv(env));

const children: Array<ReturnType<typeof spawn>> = [];
let stopping = false;
const descendants = (pid: number): number[] => {
  if (process.platform === "win32") return [];
  const rows = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" })
    .stdout.trim()
    .split("\n")
    .map((row) => row.trim().split(/\s+/).map(Number));
  const parents = new Map<number, number[]>();
  for (const [child, parent] of rows)
    if (child && parent) parents.set(parent, [...(parents.get(parent) ?? []), child]);
  const collect = (current: number): number[] =>
    (parents.get(current) ?? []).flatMap((child) => [...collect(child), child]);
  return collect(pid);
};
const stopChildren = (signal: NodeJS.Signals) => {
  for (const child of children)
    if (child.pid) {
      for (const pid of descendants(child.pid))
        try {
          process.kill(pid, signal);
        } catch {}
      try {
        child.kill(signal);
      } catch {}
    }
};
const shutdown = async (signal: NodeJS.Signals, code = 0) => {
  if (stopping) return;
  stopping = true;
  console.info(
    `[payload-backups] stopping playground (${signal}); PostgreSQL data volume stays mounted`,
  );
  stopChildren(signal);
  await Promise.all(
    children.map((child) =>
      Promise.race([
        new Promise<void>((done) => child.once("exit", () => done())),
        new Promise<void>((done) => setTimeout(done, 1500)),
      ]),
    ),
  );
  process.exit(code);
};
process.on("exit", () => stopChildren("SIGTERM"));
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void shutdown(signal);
  });
const launch = (name: string, cwd: string, args: string[]) => {
  const child = spawn(process.execPath, args, { cwd, stdio: "inherit", env: appEnv(env) });
  child.on("exit", (code) => {
    if (!stopping) {
      console.error(`[payload-backups] ${name} exited (${code ?? "signal"})`);
      void shutdown("SIGTERM", code ?? 1);
    }
  });
  children.push(child);
};
launch("package watcher", root, ["run", "scripts/watch.ts"]);
launch("Payload application", example, ["run", "dev"]);
console.info(`[payload-backups] Payload Admin: http://localhost:${env.BACKUPS_PAYLOAD_PORT}/admin`);
console.info(`[payload-backups] Local data: ${join(example, "data")} (kept when stopped)`);
await new Promise<void>(() => {});
