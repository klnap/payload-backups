import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const CLI = join(import.meta.dir, "..", "src", "cli", "index.ts");
const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);
const NAMESPACE = "cli/prod";

type Result = { code: number; stdout: string; stderr: string };

suite("payload-backups CLI against a real PostgreSQL database", () => {
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  let dir: string;
  let storageDir: string;
  let createdSha = "";
  let source: string;
  let target: string;

  /** Runs the CLI with the storage flags. Scripts never see a prompt, so stdin is a pipe. */
  const cli = (args: string[], env: Record<string, string> = {}, json = true): Promise<Result> =>
    run(
      process.execPath,
      [
        CLI,
        ...args,
        "--storage-dir",
        storageDir,
        "--namespace",
        NAMESPACE,
        ...(json ? ["--json"] : []),
      ],
      {
        env: {
          ...process.env,
          PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY: keys.publicKey,
          ...env,
        },
      },
    ).then(
      (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
      (e: { code: number; stdout: string; stderr: string }) => ({
        code: e.code,
        stdout: e.stdout,
        stderr: e.stderr,
      }),
    );

  const psql = (url: string, sql: string) =>
    run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, url]);

  const withDb = (name: string) => {
    const u = new URL(ADMIN_URL!);
    u.pathname = `/${name}`;
    return u.toString();
  };

  const sha256 = async (file: string) =>
    createHash("sha256")
      .update(await readFile(file))
      .digest("hex");

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "f-cli-"));
    storageDir = join(dir, "storage");
    await mkdir(storageDir);
    const admin = ADMIN_URL!;
    for (const name of ["c_cli_src", "c_cli_dst"]) {
      await psql(admin, `drop database if exists ${name} with (force)`);
      await psql(admin, `create database ${name}`);
    }
    source = withDb("c_cli_src");
    target = withDb("c_cli_dst");
    await psql(
      source,
      "create table things (id serial primary key, name text); insert into things (name) values ('alpha');",
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("create, list, verify, prune dry-run, pin and unpin", async () => {
    const created = await cli(["create"], {
      PAYLOAD_BACKUPS_DATABASE_URL: source,
      PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY: keys.privateKey,
    });
    expect(created.code).toBe(0);
    expect(created.stdout).not.toContain("postgres://");
    const id = JSON.parse(created.stdout).id as string;
    createdSha = JSON.parse(created.stdout).sha256 as string;

    const listed = JSON.parse((await cli(["list"])).stdout) as { snapshots: { id: string }[] };
    expect(listed.snapshots.map((s) => s.id)).toEqual([id]);

    expect(JSON.parse((await cli(["verify", id])).stdout)).toMatchObject({
      verified: true,
      verificationLevel: "integrity-verified",
      encrypted: false,
      archiveChecked: true,
    });
    expect(JSON.parse((await cli(["prune", "--dry-run"])).stdout)).toEqual({
      delete: [],
      reclaimableBytes: 0,
    });
    expect(JSON.parse((await cli(["pin", id])).stdout)).toEqual({ pinned: id });
    expect(JSON.parse((await cli(["unpin", id])).stdout)).toEqual({ unpinned: id });
  });

  test("download writes a verified copy and never overwrites without --force", async () => {
    const listed = JSON.parse((await cli(["list"])).stdout) as { snapshots: { id: string }[] };
    const id = listed.snapshots[0]!.id;
    const out = join(dir, "copy.dump");

    const first = await cli(["download", id, "--out", out]);
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout).path).toBe(out);
    expect(await sha256(out)).toBe(createdSha);

    const refused = await cli(["download", id, "--out", out]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("Pass --force");

    const forced = await cli(["download", id, "--out", out, "--force"]);
    expect(forced.code).toBe(0);
    expect(await sha256(out)).toBe(createdSha);

    const missing = await cli([
      "download",
      "2026-01-01T00-00-00Z_00000000",
      "--out",
      join(dir, "x.dump"),
    ]);
    expect(missing.code).toBe(1);
    expect(await stat(join(dir, "x.dump")).catch(() => null)).toBeNull();
  });

  test("restore: refused without confirmation, then restores with exact confirmation", async () => {
    const id = JSON.parse((await cli(["list"])).stdout).snapshots[0].id as string;
    const env = { PAYLOAD_BACKUPS_TARGET_URL: target };

    // No terminal and no --yes: refused before any database access.
    const noYes = await cli(["restore", id], env, false);
    expect(noYes.code).toBe(2);
    expect(noYes.stderr).toContain("Restore needs confirmation");

    // --yes alone does not replace the explicit target name.
    const noTargetName = await cli(["restore", id, "--yes"], env, false);
    expect(noTargetName.code).toBe(2);
    expect(noTargetName.stderr).toContain("--confirm-target c_cli_dst");

    const wrongName = await cli(
      ["restore", id, "--yes", "--confirm-target", "c_cli_src"],
      env,
      false,
    );
    expect(wrongName.code).toBe(2);
    expect(wrongName.stderr).toContain("does not match");

    const client = spawn("psql", ["--no-password", "-qtAX", "-v", "ON_ERROR_STOP=1"], {
      env: { ...process.env, ...libpqEnvironment(target) },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const closed = once(client, "close");
    const queryClient = async (label: string) => {
      const output = once(client.stdout, "data").then(([chunk]) => String(chunk).trim());
      client.stdin.write(`select '${label}';\n`);
      return Promise.race([output, closed.then(() => "closed")]);
    };
    try {
      expect(await queryClient("connected")).toBe("connected");
      const refused = await cli(["restore", id, "--yes", "--confirm-target", "c_cli_dst"], env);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain("has other database clients");
      expect(await queryClient("still connected")).toBe("still connected");
    } finally {
      client.stdin.end();
      await closed;
    }

    const restored = await cli(["restore", id, "--yes", "--confirm-target", "c_cli_dst"], env);
    expect(restored.code).toBe(0);
    expect(restored.stdout).not.toContain("postgres://");
    const rows = await psql(target, "select name from things");
    expect(rows.stdout.trim()).toBe("alpha");
  });

  test("restore refuses a target that already has user objects", async () => {
    const id = JSON.parse((await cli(["list"])).stdout).snapshots[0].id as string;
    const result = await cli(
      ["restore", id, "--yes", "--confirm-target", "c_cli_dst"],
      { PAYLOAD_BACKUPS_TARGET_URL: target },
      false,
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("already contains user objects");
  });

  test("doctor is healthy for a populated namespace and reports native tools", async () => {
    const result = await cli(["doctor"]);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as {
      healthy: boolean;
      checks: { name: string; status: string }[];
    };
    expect(report.healthy).toBe(true);
    const status = Object.fromEntries(report.checks.map((c) => [c.name, c.status]));
    expect(status["tool:pg_dump"]).toBe("ok");
    expect(status["tool:pg_restore"]).toBe("ok");
    expect(status["tool:psql"]).toBe("ok");
    expect(status["snapshot:latest"]).toBe("ok");
    expect(status.lease).toBe("ok");
    const snapshotId = JSON.parse((await cli(["list"])).stdout).snapshots[0].id;
    expect(report.checks).toContainEqual(
      expect.objectContaining({
        name: "restore:latest",
        status: "ok",
        details: {
          snapshotId,
          completedAt: expect.any(String),
          durationMs: expect.any(Number),
          bytes: expect.any(Number),
        },
      }),
    );
    expect(report.checks.find((check) => check.name === "snapshot:latest")).toMatchObject({
      details: { snapshotId, committedAt: expect.any(String), bytes: expect.any(Number) },
    });

    const overdue = await cli(["doctor", "--rpo-hours", "0.000001"]);
    expect(overdue.code).toBe(1);
    expect(JSON.parse(overdue.stdout).checks).toContainEqual(
      expect.objectContaining({ name: "snapshot:latest", status: "fail" }),
    );
  });

  test("doctor fails with exit 1 and remediation when pg_dump is missing from PATH", async () => {
    const empty = join(dir, "empty-path");
    await mkdir(empty);
    const result = await cli(["doctor"], { PATH: empty }, false);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("[fail] tool:pg_dump");
    expect(result.stdout).toContain("fix: Install the PostgreSQL client tools");
  });

  test("usage errors exit with code 2", async () => {
    expect((await cli(["explode"])).code).toBe(2);
    const missingNamespace = await run(process.execPath, [CLI, "list", "--storage-dir", dir]).then(
      () => 0,
      (e: { code: number }) => e.code,
    );
    expect(missingNamespace).toBe(2);
  });
});
