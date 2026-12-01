import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { confirmAction, UsageError } from "../src/cli/prompt.js";

const run = promisify(execFile);
const CLI = join(import.meta.dir, "..", "src", "cli", "index.ts");

const cli = (args: string[], env: Record<string, string | undefined> = {}) =>
  run(process.execPath, [CLI, ...args], {
    env: { ...process.env, PAYLOAD_BACKUPS_STORAGE_DIR: "", PAYLOAD_BACKUPS_NAMESPACE: "", ...env },
  }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e: { code: number; stdout: string; stderr: string }) => ({
      code: e.code,
      stdout: e.stdout,
      stderr: e.stderr,
    }),
  );

describe("confirmation gate", () => {
  const answering = (answer: string) => {
    const asked: string[] = [];
    return {
      asked,
      ask: async (question: string) => {
        asked.push(question);
        return answer;
      },
    };
  };

  test("--yes skips the prompt only", async () => {
    const probe = answering("no");
    await confirmAction({ yes: true, question: "Delete?", ask: probe.ask, interactive: false });
    expect(probe.asked).toEqual([]);
  });

  test("without a terminal and without --yes the action is refused", async () => {
    const probe = answering("y");
    await expect(
      confirmAction({ yes: false, question: "Delete?", ask: probe.ask, interactive: false }),
    ).rejects.toBeInstanceOf(UsageError);
    expect(probe.asked).toEqual([]);
  });

  test("a y/N prompt defaults to No on an empty answer", async () => {
    await expect(
      confirmAction({ yes: false, question: "Delete?", ask: answering("").ask, interactive: true }),
    ).rejects.toBeInstanceOf(UsageError);
    await confirmAction({
      yes: false,
      question: "Delete?",
      ask: answering("y").ask,
      interactive: true,
    });
  });

  test("a typed target name must match exactly", async () => {
    const expected = "app_prod";
    await confirmAction({
      yes: false,
      expected,
      question: "Type it",
      ask: answering("app_prod").ask,
      interactive: true,
    });
    for (const wrong of ["", "app_prod2", "APP_PROD", "y"]) {
      await expect(
        confirmAction({
          yes: false,
          expected,
          question: "Type it",
          ask: answering(wrong).ask,
          interactive: true,
        }),
      ).rejects.toBeInstanceOf(UsageError);
    }
  });
});

describe("CLI exit codes and usage", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-cli-unit-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("help exits 0 and prints the command surface", async () => {
    const result = await cli(["--help"]);
    expect(result.code).toBe(0);
    for (const command of ["download", "doctor", "init cloudflare", "restore", "prune"]) {
      expect(result.stdout).toContain(command);
    }
  });

  test("unknown command and unknown option exit 2", async () => {
    expect((await cli(["explode", "--storage-dir", dir, "--namespace", "a/b"])).code).toBe(2);
    expect((await cli(["list", "--no-such-option"])).code).toBe(2);
  });

  test("storage commands without storage or namespace exit 2 with an actionable message", async () => {
    const result = await cli(["list"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--storage-dir is required");
  });

  test("--json errors are JSON on stderr", async () => {
    const result = await cli(["explode", "--json"]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stderr)).toEqual({ error: 'Unknown command "explode".' });
  });

  test("an empty optional capacity environment value is treated as unset", async () => {
    const result = await cli(["list", "--json", "--storage-dir", dir, "--namespace", "a/b"], {
      PAYLOAD_BACKUPS_MAX_BYTES: "",
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).snapshots).toEqual([]);
  });

  test("restore without a terminal or --yes is refused before touching any database", async () => {
    const result = await cli(
      ["restore", "2026-11-28T02-00-00Z_abcdef12", "--storage-dir", dir, "--namespace", "a/b"],
      {
        PAYLOAD_BACKUPS_TARGET_URL: "postgres://127.0.0.1:1/f_never_used",
      },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Restore needs confirmation");
  });

  test("restore requires an explicit target URL for one PostgreSQL database", async () => {
    const args = [
      "restore",
      "2026-11-28T02-00-00Z_abcdef12",
      "--storage-dir",
      dir,
      "--namespace",
      "a/b",
      "--yes",
      "--confirm-target",
      "recovery",
    ];
    const missing = await cli(args, {
      DATABASE_URL: "postgresql://operator@db.example.test/recovery",
      PAYLOAD_BACKUPS_TARGET_URL: "",
    });
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("PAYLOAD_BACKUPS_TARGET_URL is not set");

    for (const target of [
      "postgresql:///recovery",
      "postgresql://db.example.test/recovery",
      "postgresql://operator@db.example.test,other.example.test/recovery",
    ]) {
      const result = await cli(args, { PAYLOAD_BACKUPS_TARGET_URL: target });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(
        "PAYLOAD_BACKUPS_TARGET_URL must name one host, a user and a database",
      );
    }
  });

  test("prune without a terminal and nothing to prune exits 0 and reports no deletion", async () => {
    const result = await cli(["prune", "--json", "--storage-dir", dir, "--namespace", "a/b"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ deleted: [] });
  });

  test("init cloudflare needs an application root and is idempotent for an unchanged project", async () => {
    // The generator detects the Payload application root from payload.config.*, so run from a fixture root.
    const appRoot = join(dir, "app");
    await mkdir(appRoot, { recursive: true });
    await writeFile(join(appRoot, "payload.config.ts"), "export default {};\n");
    const cwdCli = (args: string[]) =>
      run(process.execPath, [CLI, ...args], {
        cwd: appRoot,
        env: { ...process.env, PAYLOAD_BACKUPS_STORAGE_DIR: "", PAYLOAD_BACKUPS_NAMESPACE: "" },
      }).then(
        (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
        (e: { code: number; stdout: string; stderr: string }) => ({
          code: e.code,
          stdout: e.stdout,
          stderr: e.stderr,
        }),
      );
    const target = join("workers", "worker");
    const first = await cwdCli(["init", "cloudflare", "--dir", target, "--json"]);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout).written).toHaveLength(7);
    expect(await readFile(join(appRoot, target, "wrangler.jsonc"), "utf8")).toContain(
      "BackupScheduler",
    );

    const again = await cwdCli(["init", "cloudflare", "--dir", target, "--json"]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout).unchanged).toBeDefined();

    const overwriteWithoutTerminal = await cwdCli([
      "init",
      "cloudflare",
      "--dir",
      target,
      "--overwrite",
    ]);
    expect(overwriteWithoutTerminal.code).toBe(2);
    expect(overwriteWithoutTerminal.stderr).toContain("no terminal is attached");
  });
});
