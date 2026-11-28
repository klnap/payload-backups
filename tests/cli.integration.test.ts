import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const CLI = join(import.meta.dir, "..", "src", "cli", "index.ts");
const suite = ADMIN_URL ? describe : describe.skip;

suite("payload-backups CLI against a real PostgreSQL database", () => {
  let dir: string;
  let source: string;
  let target: string;

  const cli = (args: string[], env: Record<string, string> = {}) =>
    run(
      process.execPath,
      [CLI, ...args, "--storage-dir", join(dir, "storage"), "--namespace", "cli/prod", "--json"],
      {
        env: { ...process.env, ...env },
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
    run("psql", ["-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, url], {
      env: { ...process.env, PGPASSWORD: "" },
    });

  const withDb = (name: string) => {
    const u = new URL(ADMIN_URL!);
    u.pathname = `/${name}`;
    return u.toString();
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-cli-"));
    const admin = ADMIN_URL!;
    await run("psql", ["-tAX", "-c", "drop database if exists pb_cli_src with (force)", admin]);
    await run("psql", ["-tAX", "-c", "drop database if exists pb_cli_dst with (force)", admin]);
    await run("psql", ["-tAX", "-c", "create database pb_cli_src", admin]);
    await run("psql", ["-tAX", "-c", "create database pb_cli_dst", admin]);
    source = withDb("pb_cli_src");
    target = withDb("pb_cli_dst");
    await psql(
      source,
      "create table things (id serial primary key, name text); insert into things (name) values ('alpha');",
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("create, list, verify, prune dry-run, then restore only with explicit confirmation", async () => {
    const created = await cli(["create"], { PAYLOAD_BACKUPS_DATABASE_URL: source });
    expect(created.code).toBe(0);
    const id = JSON.parse(created.stdout).id as string;

    const listed = JSON.parse((await cli(["list"])).stdout) as { snapshots: { id: string }[] };
    expect(listed.snapshots.map((s) => s.id)).toEqual([id]);

    expect(JSON.parse((await cli(["verify", id])).stdout).verified).toBe(true);
    expect(JSON.parse((await cli(["prune", "--dry-run"])).stdout).delete).toEqual([]);

    const refused = await cli(["restore", id], { PAYLOAD_BACKUPS_TARGET_URL: target });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("--confirm-target pb_cli_dst");

    const restored = await cli(["restore", id, "--confirm-target", "pb_cli_dst"], {
      PAYLOAD_BACKUPS_TARGET_URL: target,
    });
    expect(restored.code).toBe(0);
    expect(restored.stdout).not.toContain("postgres://");
    const rows = await psql(target, "select name from things");
    expect(rows.stdout.trim()).toBe("alpha");
  });

  test("usage errors exit with code 2", async () => {
    const unknown = await cli(["explode"]);
    expect(unknown.code).toBe(2);
    const missingNs = await run(process.execPath, [CLI, "list", "--storage-dir", dir]).then(
      () => 0,
      (e: { code: number }) => e.code,
    );
    expect(missingNs).toBe(2);
  });
});
