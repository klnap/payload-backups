import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sqliteAdapter } from "../src/adapters/database/sqlite.js";

const WRITER = join(import.meta.dir, "adapters", "sqlite-writer.ts");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

const dataOf = async (file: string) => {
  const client = createClient({ url: `file:${file}` });
  try {
    const rows = await client.execute("select id, batch from events order by id");
    return rows.rows.map((row) => [Number(row.id), Number(row.batch)]);
  } finally {
    client.close();
  }
};

describe("SQLite adapter (local file, real libsql)", () => {
  const adapter = sqliteAdapter("sqlite");
  let dir: string;
  const path = (name: string) => join(dir, name);

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-sqlite-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("dump includes WAL-only content and restores into a new file with identical rows", async () => {
    const source = path("wal-src.db");
    const client = createClient({ url: `file:${source}` });
    await client.execute("pragma journal_mode=wal");
    await client.execute("pragma wal_autocheckpoint=0");
    await client.execute(
      "create table events(id integer primary key autoincrement, batch integer not null)",
    );
    await client.execute("create index events_batch on events(batch)");
    for (let i = 1; i <= 50; i++) {
      await client.execute({ sql: "insert into events(batch) values (?)", args: [i] });
    }
    client.close();
    expect((await stat(`${source}-wal`)).size).toBeGreaterThan(0);

    const artifact = path("wal.artifact");
    const result = await adapter.dump({ connectionString: source }, artifact);
    expect(result).toEqual({
      engine: "sqlite",
      format: "sqlite-file",
      consistency: "engine-snapshot",
      toolVersion: expect.stringMatching(/^VACUUM INTO, SQLite \d/),
      serverVersion: expect.stringMatching(/^\d+\.\d+/),
    });
    await adapter.verifyArchive(artifact);

    const target = path("restored.db");
    expect(await adapter.isEmpty({ connectionString: target })).toBe(true);
    await adapter.restore({ connectionString: target }, artifact);
    expect(await adapter.isEmpty({ connectionString: target })).toBe(false);
    expect(await dataOf(target)).toEqual(await dataOf(source));
    expect((await dataOf(target)).length).toBe(50);
  });

  test("dump under concurrent writes yields a consistent prefix of whole transactions", async () => {
    const source = path("live-src.db");
    const setup = createClient({ url: `file:${source}` });
    await setup.execute("pragma journal_mode=wal");
    await setup.execute(
      "create table events(id integer primary key autoincrement, batch integer not null)",
    );
    setup.close();

    const stop = path("stop");
    const writer = Bun.spawn([process.execPath, WRITER, source, stop], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const reader = createClient({ url: `file:${source}` });
    try {
      while (Number((await reader.execute("select count(*) n from events")).rows[0]?.n) < 200) {
        await sleep(10);
      }
    } finally {
      reader.close();
    }

    const artifact = path("live.artifact");
    await adapter.dump({ connectionString: source }, artifact);
    expect(writer.exitCode).toBeNull(); // the writer was still committing during the dump

    await writeFile(stop, "");
    expect(await writer.exited).toBe(0);

    const rows = await dataOf(artifact);
    const finalRows = await dataOf(source);
    expect(rows.length).toBeGreaterThanOrEqual(200);
    expect(rows.length).toBeLessThan(finalRows.length); // writes after the dump are not in it

    rows.forEach(([id], index) => {
      expect(id).toBe(index + 1); // ids form a gap-free prefix
    });
    const perBatch = new Map<number, number>();
    for (const [, batch] of rows) perBatch.set(batch, (perBatch.get(batch) ?? 0) + 1);
    expect([...perBatch.values()].every((count) => count === 2)).toBe(true); // no split transaction
    expect(perBatch.size).toBe(rows.length / 2);
  });

  test("restore refuses a non-empty target and leaves it untouched", async () => {
    const source = path("refuse-src.db");
    const seed = createClient({ url: `file:${source}` });
    await seed.execute("create table t(v integer)");
    await seed.execute("insert into t values (1)");
    seed.close();
    const artifact = path("refuse.artifact");
    await adapter.dump({ connectionString: source }, artifact);

    const target = path("refuse-target.db");
    const occupied = createClient({ url: `file:${target}` });
    await occupied.execute("create table existing(v integer)");
    occupied.close();
    const before = await readFile(target);

    expect(await adapter.isEmpty({ connectionString: target })).toBe(false);
    expect(await codeOf(adapter.restore({ connectionString: target }, artifact))).toBe(
      "target-not-empty",
    );
    expect(await readFile(target)).toEqual(before);
  });

  test("remote libSQL URLs and query-bearing paths are refused", async () => {
    const artifact = path("remote.artifact");
    for (const connectionString of [
      "libsql://example.turso.io",
      "https://example.turso.io",
      `${path("x.db")}?authToken=secret`,
    ]) {
      expect(await codeOf(adapter.dump({ connectionString }, artifact))).toBe("unsupported-url");
    }
    expect(await Bun.file(artifact).exists()).toBe(false);
  });

  test("missing source is reported and not created", async () => {
    const missing = path("does-not-exist.db");
    expect(await codeOf(adapter.dump({ connectionString: missing }, path("none.artifact")))).toBe(
      "source-missing",
    );
    expect(await Bun.file(missing).exists()).toBe(false);
  });

  test("a non-SQLite file fails verification as archive-invalid", async () => {
    const garbage = path("garbage.artifact");
    await writeFile(garbage, "this is not a database\n".repeat(200));
    expect(await codeOf(adapter.verifyArchive(garbage))).toBe("archive-invalid");
  });

  test("libsql engine uses the same local-file path and reports its engine", async () => {
    const source = path("libsql-src.db");
    const seed = createClient({ url: `file:${source}` });
    await seed.execute("create table t(v integer)");
    seed.close();
    const result = await sqliteAdapter("libsql").dump(
      { connectionString: source },
      path("libsql.artifact"),
    );
    expect(result.engine).toBe("libsql");
  });
});
