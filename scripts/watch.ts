import { copyFile, mkdir, readdir, rm, rename, rmdir, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "src");
const staging = join(root, ".dist-development");
const output = join(root, "dist");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function snapshot() {
  const files: string[] = [];
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else {
        const info = await stat(path);
        files.push(`${path.slice(source.length)}:${info.size}:${info.mtimeMs}`);
      }
    }
  };
  await walk(source);
  return files.sort().join("\n");
}

async function build() {
  await rm(staging, { recursive: true, force: true });
  const result = spawnSync("bun", ["x", "tsc", "-p", "tsconfig.build.json", "--outDir", staging], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`TypeScript development build failed (${result.status})`);
  const files: string[] = [];
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(path.slice(staging.length + 1));
    }
  };
  await walk(staging);
  if (
    !files.includes("index.js") ||
    !files.includes("index.d.ts") ||
    !files.some((file) => file.startsWith("admin/"))
  ) {
    throw new Error(
      "TypeScript did not produce the expected runtime, declarations, and Admin UI outputs.",
    );
  }
  await mkdir(output, { recursive: true });
  for (const relative of files) {
    const staged = join(staging, relative);
    const candidate = join(output, `.${relative.split("/").join("_")}.next`);
    await mkdir(dirname(candidate), { recursive: true });
    await copyFile(staged, candidate);
    await mkdir(dirname(join(output, relative)), { recursive: true });
    await rename(candidate, join(output, relative));
  }
  const keep = new Set(files);
  const removeStale = async (directory: string, prefix = ""): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await removeStale(path, relative);
        await rmdir(path).catch(() => undefined);
      } else if (!keep.has(relative)) await rm(path, { force: true });
    }
  };
  await removeStale(output);
}

let previous = "";
let active = false;
let pending = false;
let stopping = false;
async function requestBuild() {
  if (stopping) return;
  if (active) {
    pending = true;
    return;
  }
  active = true;
  try {
    do {
      pending = false;
      await sleep(150);
      try {
        await build();
        previous = await snapshot();
        console.info("[payload-backups] development distribution updated");
      } catch (error) {
        console.error(
          "[payload-backups] development build failed; keeping last usable dist:",
          error,
        );
      }
    } while (pending);
  } finally {
    active = false;
  }
}

await requestBuild();
console.info("[payload-backups] watching src for TypeScript changes");
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    stopping = true;
  });
while (!stopping) {
  await sleep(300);
  try {
    const current = await snapshot();
    if (current !== previous) {
      previous = current;
      pending = true;
      void requestBuild();
    }
  } catch (error) {
    console.error("[payload-backups] source scan failed:", error);
  }
}
await rm(staging, { recursive: true, force: true });
