import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { D1_EXPORT_IMPACT, d1Adapter } from "../src/adapters/database/d1.js";

const run = promisify(execFile);
const WRANGLER = join(import.meta.dir, "..", "node_modules", ".bin", "wrangler");

const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

describe("Cloudflare D1 adapter (local wrangler D1)", () => {
  let dir: string;
  let cwd: string;
  const adapter = () => d1Adapter({ cwd, location: "local", wrangler: WRANGLER });
  const ack = { acknowledgeImpact: D1_EXPORT_IMPACT } as const;

  const sql = async (database: string, command: string): Promise<unknown[]> => {
    const { stdout } = await run(
      WRANGLER,
      ["d1", "execute", database, "--local", "--json", "--command", command],
      { cwd, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
    );
    return JSON.parse(stdout)[0].results;
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-d1-"));
    cwd = join(dir, "app");
    await mkdir(cwd);
    await writeFile(
      join(cwd, "wrangler.toml"),
      [
        'name = "e-d1-test"',
        'compatibility_date = "2026-01-01"',
        "",
        "[[d1_databases]]",
        'binding = "SRC"',
        'database_name = "e_src"',
        'database_id = "00000000-0000-0000-0000-00000000000a"',
        "",
        "[[d1_databases]]",
        'binding = "DST"',
        'database_name = "e_dst"',
        'database_id = "00000000-0000-0000-0000-00000000000b"',
        "",
      ].join("\n"),
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("dump refuses to run without the export-impact acknowledgement", async () => {
    const artifact = join(dir, "noack.sql");
    // Casts bypass the type on purpose: JavaScript callers can omit the acknowledgement.
    const source = { connectionString: "e_src" };
    expect(await codeOf(adapter().dump(source, artifact, {} as never))).toBe(
      "acknowledgement-required",
    );
    expect(
      await codeOf(adapter().dump(source, artifact, { acknowledgeImpact: "yes" } as never)),
    ).toBe("acknowledgement-required");
    expect(await Bun.file(artifact).exists()).toBe(false);
  });

  test("export, verify, and restore into an empty database reproduce rows", async () => {
    await sql(
      "e_src",
      "create table users(id integer primary key, email text not null unique); " +
        "insert into users(email) values ('a@example.test'), ('b@example.test');",
    );
    const artifact = join(dir, "roundtrip.sql");
    const result = await adapter().dump({ connectionString: "e_src" }, artifact, ack);
    expect(result).toMatchObject({
      engine: "d1",
      format: "sql-d1-export",
      consistency: "provider-export",
    });
    await adapter().verifyArchive(artifact);

    expect(await adapter().isEmpty({ connectionString: "e_dst" })).toBe(true);
    await adapter().restore({ connectionString: "e_dst" }, artifact);
    expect(await adapter().isEmpty({ connectionString: "e_dst" })).toBe(false);

    const source = await sql("e_src", "select id, email from users order by id");
    const target = await sql("e_dst", "select id, email from users order by id");
    expect(target).toEqual(source);
    expect(target.length).toBe(2);
  });

  test("restore refuses a non-empty D1 target", async () => {
    const artifact = join(dir, "roundtrip.sql");
    expect(await codeOf(adapter().restore({ connectionString: "e_dst" }, artifact))).toBe(
      "target-not-empty",
    );
  });

  test("a truncated or non-SQL export fails verification as archive-invalid", async () => {
    const broken = join(dir, "broken.sql");
    await writeFile(broken, "CREATE TABLE t(id integer;\nINSERT INTO t VALUES (1);\n");
    expect(await codeOf(adapter().verifyArchive(broken))).toBe("archive-invalid");
  });

  test("the database name is validated and never reaches the shell", async () => {
    expect(
      await codeOf(
        adapter().dump({ connectionString: "e_src; rm -rf /" }, join(dir, "x.sql"), ack),
      ),
    ).toBe("unsupported-url");
  });
});
