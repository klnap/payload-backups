import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export type GenerateCloudflareProjectOptions = {
  /** Directory to write into. Created when missing. */
  targetDir: string;
  /** Replace existing files. Without it, any existing target file aborts the whole generation. */
  overwrite?: boolean;
};

const PACKAGE_NAME = "@klnap/payload-backups";

const templates = (): Record<string, string> => ({
  "src/index.ts": [
    `export { BackupScheduler, default } from "${PACKAGE_NAME}/cloudflare-worker";`,
    "",
  ].join("\n"),
  "wrangler.jsonc": [
    "{",
    '  "$schema": "./node_modules/wrangler/config-schema.json",',
    '  "name": "payload-backups",',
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
      name: "payload-backups-cloudflare",
      private: true,
      type: "module",
      scripts: { dev: "wrangler dev", deploy: "wrangler deploy" },
      dependencies: { [PACKAGE_NAME]: "0.1.0" },
      devDependencies: { wrangler: "4.168.0" },
    },
    null,
    2,
  )}\n`,
  ".dev.vars.example": [
    "# Copy to .dev.vars for `wrangler dev`. Replace the placeholder; never commit real values.",
    "BACKUP_SCHEDULER_SECRET=replace-with-at-least-32-random-bytes",
    "",
  ].join("\n"),
  ".gitignore": ["node_modules/", ".dev.vars", ".wrangler/", ""].join("\n"),
  "README.md": [
    "# Payload backup scheduler (Cloudflare Worker)",
    "",
    "The Worker stores the backup schedule and dispatches each occurrence to the Payload backup",
    "endpoint. It never runs a backup. The UTC schedule lives in the Payload configuration; the",
    "Worker receives it through a signed sync request.",
    "",
    "## Setup",
    "",
    "1. Install dependencies with `bun install`.",
    "2. Set the shared secret: `bunx wrangler secret put BACKUP_SCHEDULER_SECRET`. Use at least 32",
    "   random bytes and the same value in the Payload backups configuration.",
    "3. Set `BACKUP_DISPATCH_URL` in `wrangler.jsonc` to the Payload dispatch endpoint.",
    "4. Deploy with `bunx wrangler deploy`.",
    "",
    "For local runs, copy `.dev.vars.example` to `.dev.vars`, replace the placeholder, and run",
    "`bunx wrangler dev`.",
    "",
  ].join("\n"),
});

const exists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * Writes a Cloudflare Worker project into `targetDir`. Returns the written absolute paths. Writes
 * nothing when any target exists and `overwrite` is not set. Contains placeholders only, no secrets.
 */
export const generateCloudflareProject = async (
  options: GenerateCloudflareProjectOptions,
): Promise<string[]> => {
  const files = Object.entries(templates()).map(([relativePath, content]) => ({
    path: join(resolve(options.targetDir), relativePath),
    content,
  }));

  if (!options.overwrite) {
    const existing: string[] = [];
    for (const file of files) {
      if (await exists(file.path)) {
        existing.push(file.path);
      }
    }
    if (existing.length > 0) {
      throw new Error(
        `Refusing to overwrite existing files (pass overwrite: true): ${existing.join(", ")}`,
      );
    }
  }

  for (const file of files) {
    await mkdir(dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content);
  }
  return files.map((file) => file.path);
};
