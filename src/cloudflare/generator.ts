import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rmdir,
  stat,
  unlink,
  writeFile,
  rm,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CloudflareError } from "./errors.js";
import { assertWorkerName } from "./naming.js";

export const DEFAULT_WORKER_NAME = "payload-backups";
export const DEFAULT_DIRECTORY = "workers/payload-backups";
export const MANIFEST_FILE = "payload-backups.manifest.json";

const PACKAGE_NAME = "@klnap/payload-backups";
const LOCK_STALE_MS = 10 * 60 * 1000;
const PAYLOAD_CONFIG = /^payload\.config\.(ts|js|mts|mjs|cts|cjs)$/;
const PERMISSION_CODES = new Set(["EACCES", "EPERM", "EROFS"]);
/** Files that hold or receive secrets. Created with a restrictive mode. */
const FILE_MODES: Record<string, number> = { ".dev.vars.example": 0o600 };

export type GenerateCloudflareProjectOptions = {
  /** Payload application root. Defaults to the current working directory. */
  applicationRoot?: string;
  /** Worker name. Defaults to `payload-backups`. */
  name?: string;
  /** Target directory, relative to the application root or absolute inside it. */
  directory?: string;
  /** Replace generated files that are unchanged since the previous generation. Never replaces customized files. */
  overwrite?: boolean;
};

export type GenerateCloudflareProjectResult = {
  directory: string;
  /** Absolute paths written by this call, including the manifest. */
  written: string[];
  /** Absolute paths of customized generated files, left untouched. */
  customized: string[];
  /** True when the project already matches this version's template. Nothing was written. */
  unchanged: boolean;
};

type Manifest = {
  schemaVersion: 1;
  name: string;
  packageVersion: string;
  files: Record<string, string>;
};

/** A file or directory this attempt created. Only these are removed on failure. */
type Created = { path: string; directory: boolean };

const sha256 = (content: string | Buffer): string =>
  createHash("sha256").update(content).digest("hex");

const isCode = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === code;

const packageVersion = async (): Promise<string> => {
  const pkg = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  return pkg.version;
};

const templates = (name: string, version: string): Record<string, string> => ({
  "src/index.ts": [
    `export { BackupScheduler, default } from "${PACKAGE_NAME}/cloudflare-worker";`,
    "",
  ].join("\n"),
  "wrangler.jsonc": [
    "{",
    '  "$schema": "./node_modules/wrangler/config-schema.json",',
    `  "name": "${name}",`,
    '  "main": "src/index.ts",',
    '  "compatibility_date": "2026-01-01",',
    '  "durable_objects": {',
    '    "bindings": [{ "name": "BACKUP_SCHEDULER", "class_name": "BackupScheduler" }]',
    "  },",
    '  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["BackupScheduler"] }],',
    '  "triggers": { "crons": ["0 * * * *"] },',
    '  "vars": { "BACKUP_DISPATCH_URL": "https://your-payload-app.example.com/api/payload-backups/dispatch" }',
    "}",
    "",
  ].join("\n"),
  "package.json": `${JSON.stringify(
    {
      name,
      private: true,
      type: "module",
      main: "src/index.ts",
      scripts: { dev: "wrangler dev", deploy: "wrangler deploy" },
      dependencies: { [PACKAGE_NAME]: version },
      devDependencies: { wrangler: "4.168.0" },
    },
    null,
    2,
  )}\n`,
  ".dev.vars.example": [
    "# Copy to .dev.vars for `wrangler dev`. Set the value locally; never commit it.",
    "BACKUP_SCHEDULER_SECRET=",
    "",
  ].join("\n"),
  ".gitignore": ["node_modules/", ".dev.vars", ".wrangler/", ""].join("\n"),
  "README.md": [
    `# ${name}`,
    "",
    "Cloudflare Worker that stores the backup schedule and dispatches each occurrence to the Payload",
    "backup endpoint. It never runs a backup. The UTC schedule lives in the Payload configuration; the",
    "Worker receives it through a signed sync request.",
    "",
    "## Deploy",
    "",
    "1. Install dependencies: `bun install`. This needs `@klnap/payload-backups` at the version in",
    "   `package.json` published on npm.",
    "2. Log in: `bunx wrangler login`. Confirm the account with `bunx wrangler whoami`.",
    `3. Check for an existing remote Worker: \`bunx wrangler deployments list --name ${name}\`.`,
    "   Any listed deployment means the name is in use. Stop unless you created that Worker, and",
    "   never adopt or overwrite a Worker you did not create. If the command fails, read the error and",
    "   do not assume the name is free. Offline initialization does not prove the name is free, and this check is not",
    "   atomic against concurrent deployments.",
    "4. Set `BACKUP_DISPATCH_URL` in `wrangler.jsonc` and configure the same generated secret in the",
    "   Payload server environment. Keep the secret out of source control.",
    "5. Deploy the Worker code: `bunx wrangler deploy`. This creates the Worker before a remote secret",
    "   can be added. Do not register a schedule yet.",
    "6. Add the matching secret: `bunx wrangler secret put BACKUP_SCHEDULER_SECRET`. Wrangler creates",
    "   and deploys a new Worker version for this secret change. Use at least 32 random bytes.",
    "7. From the trusted Payload app, register the schedule and check health. A scheduled event only",
    "   triggers Payload; confirm the resulting backup job and committed snapshot separately.",
    "",
    "For local runs, copy `.dev.vars.example` to `.dev.vars`, set the value locally, and run",
    "`bunx wrangler dev`.",
    "",
  ].join("\n"),
});

const lstatOrNull = async (path: string) => {
  try {
    return await lstat(path);
  } catch (error) {
    if (isCode(error, "ENOENT")) return null;
    throw error;
  }
};

/** Resolves the target and rejects paths that leave the application root. */
const resolveTarget = (root: string, directory: string): string => {
  const target = resolve(root, directory);
  const inside = relative(root, target);
  if (inside === "" || isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) {
    throw new CloudflareError(
      "INVALID_TARGET_PATH",
      `Target "${directory}" must be a directory inside the application root ${root}.`,
    );
  }
  return target;
};

/** Rejects symbolic links on the path below the application root, including the target. */
const assertRealPath = async (root: string, target: string): Promise<void> => {
  let current = root;
  for (const part of relative(root, target).split(sep)) {
    current = join(current, part);
    const info = await lstatOrNull(current);
    if (!info) return;
    if (info.isSymbolicLink()) {
      throw new CloudflareError(
        "INVALID_TARGET_PATH",
        `${current} is a symbolic link. Choose a target path without symbolic links.`,
      );
    }
    if (current !== target && !info.isDirectory()) {
      throw new CloudflareError("INVALID_TARGET_PATH", `${current} is not a directory.`);
    }
  }
};

const assertApplicationRoot = async (root: string): Promise<void> => {
  const entries = await readdir(root).catch((error: unknown) => {
    if (isCode(error, "ENOENT") || isCode(error, "ENOTDIR")) return [];
    throw error;
  });
  if (!entries.some((entry) => PAYLOAD_CONFIG.test(entry))) {
    throw new CloudflareError(
      "MISSING_CONFIGURATION",
      `No payload.config.ts (or .js, .mjs) in ${root}. Run init from the Payload application root.`,
    );
  }
};

/** Creates missing directories below `root` with mode 0755 and records each one. */
const ensureDirectory = async (
  root: string,
  directory: string,
  created: Created[],
): Promise<void> => {
  let current = root;
  for (const part of relative(root, directory).split(sep).filter(Boolean)) {
    current = join(current, part);
    if (await lstatOrNull(current)) continue;
    try {
      await mkdir(current, { mode: 0o755 });
    } catch (error) {
      // Another init created it first. It is not ours, so it is not tracked.
      if (isCode(error, "EEXIST")) continue;
      throw error;
    }
    created.push({ path: current, directory: true });
  }
};

const lockStartedAt = (text: string): number | undefined => {
  try {
    const { startedAt } = JSON.parse(text) as { startedAt?: unknown };
    const time = typeof startedAt === "string" ? Date.parse(startedAt) : Number.NaN;
    return Number.isNaN(time) ? undefined : time;
  } catch {
    return undefined;
  }
};

/**
 * Takes the per-name lock next to the target. A lock older than 10 minutes is reported as an
 * interrupted attempt and is never removed automatically.
 */
const acquireLock = async (lockPath: string, name: string, directory: string): Promise<void> => {
  const body = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`;
  try {
    await writeFile(lockPath, body, { flag: "wx" });
    return;
  } catch (error) {
    if (!isCode(error, "EEXIST")) throw error;
  }
  const text = await readFile(lockPath, "utf8").catch(() => undefined);
  if (text === undefined) {
    throw new CloudflareError(
      "INIT_IN_PROGRESS",
      `The lock ${lockPath} was released while checked. Retry.`,
    );
  }
  const time =
    lockStartedAt(text) ??
    (await stat(lockPath).then(
      (info) => info.mtimeMs,
      () => Date.now(),
    ));
  if (Date.now() - time > LOCK_STALE_MS) {
    throw new CloudflareError(
      "SCAFFOLD_INCOMPLETE",
      `A stale initialization lock ${lockPath} (from ${new Date(time).toISOString()}) shows an interrupted attempt for "${name}". Confirm no init runs, then remove the lock and any partial files in ${directory}, and retry.`,
    );
  }
  throw new CloudflareError(
    "INIT_IN_PROGRESS",
    `Another initialization of "${name}" is running (lock ${lockPath}). Retry when it finishes.`,
  );
};

const readManifest = async (path: string): Promise<Manifest | null> => {
  const info = await lstatOrNull(path);
  if (!info?.isFile()) return null;
  const text = await readFile(path, "utf8");
  try {
    const value = JSON.parse(text) as Partial<Manifest>;
    if (
      typeof value.name === "string" &&
      typeof value.packageVersion === "string" &&
      typeof value.files === "object" &&
      value.files !== null
    ) {
      return value as Manifest;
    }
  } catch {
    // Unparseable manifest: treated as not a previous initialization.
  }
  return null;
};

/** Hash of the file as it is on disk. Missing: null. Symlink or directory: "" (never matches). */
const diskHash = async (path: string): Promise<string | null> => {
  const info = await lstatOrNull(path);
  if (!info) return null;
  if (!info.isFile()) return "";
  return sha256(await readFile(path));
};

const assertNoNameConflict = async (
  parent: string,
  directory: string,
  name: string,
): Promise<void> => {
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    const sibling = join(parent, entry.name);
    if (!entry.isDirectory() || sibling === directory) continue;
    const manifest = await readManifest(join(sibling, MANIFEST_FILE));
    if (manifest?.name === name) {
      throw new CloudflareError(
        "WORKER_NAME_CONFLICT",
        `Worker name "${name}" is already initialized in ${sibling}. Choose another --name.`,
      );
    }
  }
};

const manifestText = (manifest: Manifest): string => `${JSON.stringify(manifest, null, 2)}\n`;

const writeNew = async (
  path: string,
  content: string,
  created: Created[],
  mode?: number,
): Promise<void> => {
  await writeFile(path, content, { flag: "wx", mode });
  created.push({ path, directory: false });
};

type FileState = "current" | "create" | "replace" | "customized";

/** Writes a fresh project into an empty or new directory. */
const writeFresh = async (
  root: string,
  directory: string,
  name: string,
  version: string,
  created: Created[],
): Promise<GenerateCloudflareProjectResult> => {
  await ensureDirectory(root, directory, created);
  const files = templates(name, version);
  const written: string[] = [];
  const hashes: Record<string, string> = {};
  for (const [relativePath, content] of Object.entries(files)) {
    const path = join(directory, relativePath);
    await ensureDirectory(directory, dirname(path), created);
    await writeNew(path, content, created, FILE_MODES[relativePath]);
    written.push(path);
    hashes[relativePath] = sha256(content);
  }
  const manifestPath = join(directory, MANIFEST_FILE);
  await writeNew(
    manifestPath,
    manifestText({ schemaVersion: 1, name, packageVersion: version, files: hashes }),
    created,
  );
  written.push(manifestPath);
  return { directory, written, customized: [], unchanged: false };
};

/**
 * Handles a non-empty directory. Only a previous generation of the same Worker is accepted.
 * Unchanged projects are a no-op. Customized files block the run unless `overwrite` is set, and
 * even then they are left alone.
 */
const writeExisting = async (
  directory: string,
  name: string,
  version: string,
  overwrite: boolean,
  created: Created[],
): Promise<GenerateCloudflareProjectResult> => {
  const manifestPath = join(directory, MANIFEST_FILE);
  const previous = await readManifest(manifestPath);
  if (!previous || previous.name !== name) {
    throw new CloudflareError(
      "DIRECTORY_CONFLICT",
      `${directory} is not empty and is not a previous initialization of "${name}". Choose another --dir, or empty the directory.`,
    );
  }

  const files = templates(name, version);
  const states = await Promise.all(
    Object.entries(files).map(async ([relativePath, content]) => {
      const path = join(directory, relativePath);
      // Check every component below the target before reading or writing, so a symlinked subdirectory
      // (for example src) cannot redirect generated files outside the project.
      await assertRealPath(directory, path);
      const current = await diskHash(path);
      const desired = sha256(content);
      const recorded = previous.files[relativePath];
      let state: FileState;
      if (current === desired) state = "current";
      else if (current === null && recorded === undefined) state = "create";
      else if (current !== null && current === recorded) state = "replace";
      else state = "customized";
      return { relativePath, path, content, desired, recorded, state };
    }),
  );

  const customized = states.filter((entry) => entry.state === "customized");
  const pending = states.filter((entry) => entry.state !== "current");
  if (pending.length > 0 && !overwrite) {
    const reason =
      customized.length > 0
        ? `Customized files would be left alone: ${customized.map((entry) => entry.path).join(", ")}.`
        : "Generated files differ from this package version.";
    throw new CloudflareError(
      "DIRECTORY_CONFLICT",
      `${directory} differs from the generated template. ${reason} Pass --overwrite to update unchanged generated files.`,
    );
  }
  if (pending.length === 0 && previous.packageVersion === version) {
    return { directory, written: [], customized: [], unchanged: true };
  }

  const hashes: Record<string, string> = {};
  const written: string[] = [];
  for (const entry of states) {
    if (entry.state === "customized") {
      if (entry.recorded !== undefined) hashes[entry.relativePath] = entry.recorded;
      continue;
    }
    hashes[entry.relativePath] = entry.desired;
    if (entry.state === "current") continue;
    await assertRealPath(directory, entry.path);
    await ensureDirectory(directory, dirname(entry.path), created);
    if (entry.state === "create") {
      await writeNew(entry.path, entry.content, created, FILE_MODES[entry.relativePath]);
    } else await writeFile(entry.path, entry.content);
    written.push(entry.path);
  }
  await writeFile(
    manifestPath,
    manifestText({ schemaVersion: 1, name, packageVersion: version, files: hashes }),
  );
  written.push(manifestPath);
  return {
    directory,
    written,
    customized: customized.map((entry) => entry.path),
    unchanged: false,
  };
};

const normalizeError = (error: unknown): unknown => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code && PERMISSION_CODES.has(code)) {
    return new CloudflareError(
      "PERMISSION_DENIED",
      `Permission denied (${code}) while writing the Worker project: ${(error as Error).message}`,
    );
  }
  return error;
};

/** Removes only the entries this attempt created, deepest first. Pre-existing paths are never touched. */
const rollback = async (created: Created[]): Promise<void> => {
  for (const entry of [...created].reverse()) {
    if (entry.directory) await rmdir(entry.path).catch(() => undefined);
    else await unlink(entry.path).catch(() => undefined);
  }
};

/**
 * Writes a Cloudflare Worker project for the Payload application at `applicationRoot`. Offline
 * only: no network, no deployment, no changes outside the target directory and its lock file.
 * Contains placeholders only, no secret values.
 */
export const generateCloudflareProject = async (
  options: GenerateCloudflareProjectOptions = {},
): Promise<GenerateCloudflareProjectResult> => {
  const root = resolve(options.applicationRoot ?? process.cwd());
  const name = options.name ?? DEFAULT_WORKER_NAME;
  assertWorkerName(name);
  const directory = resolveTarget(root, options.directory ?? DEFAULT_DIRECTORY);
  await assertApplicationRoot(root);
  await assertRealPath(root, directory);

  const parent = dirname(directory);
  const lockPath = join(parent, `.${name}.payload-backups-init.lock`);
  const created: Created[] = [];
  let locked = false;
  try {
    await ensureDirectory(root, parent, created);
    await acquireLock(lockPath, name, directory);
    locked = true;
    await assertNoNameConflict(parent, directory, name);
    const version = await packageVersion();
    const info = await lstatOrNull(directory);
    if (info && !info.isDirectory()) {
      throw new CloudflareError(
        "DIRECTORY_CONFLICT",
        `${directory} exists and is not a directory.`,
      );
    }
    const entries = info ? await readdir(directory) : [];
    return entries.length === 0
      ? await writeFresh(root, directory, name, version, created)
      : await writeExisting(directory, name, version, options.overwrite ?? false, created);
  } catch (error) {
    await rollback(created);
    throw normalizeError(error);
  } finally {
    if (locked) await rm(lockPath, { force: true });
  }
};
