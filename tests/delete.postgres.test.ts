import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createSnapshot,
  deleteSnapshot,
  listSnapshots,
  type SnapshotContext,
  SnapshotError,
  verifySnapshot,
} from "../src/core/snapshots.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);
const CHILD = join(import.meta.dir, "support", "delete-child.ts");
const NAMESPACE = "delete/pg";
const START = Date.parse("2026-11-28T02:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const psql = (url: string, sql: string) =>
  run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, url]);

suite("delete against a real PostgreSQL database", () => {
  const suffix = randomBytes(4).toString("hex");
  const databaseName = `c_delete_${suffix}`;
  const targetName = `c_delete_target_${suffix}`;
  let dir: string;
  let source: string;
  let target: string;
  let ctx: SnapshotContext;
  let clock = START;

  const withDb = (name: string) => {
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${name}`;
    return url.toString();
  };

  /**
   * Creates a snapshot one day after the previous one. The daily rule keeps every one of them, so
   * retention never removes a snapshot the test is about to delete.
   */
  const snapshotNow = async (): Promise<string> => {
    clock += DAY;
    return (await createSnapshot(ctx, { connectionString: source })).snapshotId;
  };

  const completedIds = async (): Promise<string[]> =>
    (await listSnapshots(ctx)).completed.map((r) => r.manifest.snapshotId);

  const outcome = async (work: Promise<unknown>): Promise<string> => {
    try {
      await work;
      return "ok";
    } catch (error) {
      return error instanceof SnapshotError ? error.code : "error";
    }
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-delete-pg-"));
    await psql(ADMIN_URL!, `drop database if exists ${databaseName} with (force)`);
    await psql(ADMIN_URL!, `drop database if exists ${targetName} with (force)`);
    await psql(ADMIN_URL!, `create database ${databaseName}`);
    await psql(ADMIN_URL!, `create database ${targetName}`);
    source = withDb(databaseName);
    target = withDb(targetName);
    await psql(
      source,
      "create table orders (id serial primary key, total numeric); insert into orders (total) select g from generate_series(1, 2000) g;",
    );
    ctx = {
      storage: createFilesystemStorage(join(dir, "storage")),
      namespace: NAMESPACE,
      now: () => new Date(clock),
      retention: { daily: 100, weekly: 0, monthly: 0 },
    };
  });

  afterAll(async () => {
    await psql(ADMIN_URL!, `drop database if exists ${databaseName} with (force)`);
    await psql(ADMIN_URL!, `drop database if exists ${targetName} with (force)`);
    await rm(dir, { recursive: true, force: true });
  });

  test("a snapshot of a seeded database is deleted: the list shrinks, the budget total drops by its bytes, and the rest still verify", async () => {
    const ids = [
      await snapshotNow(),
      await snapshotNow(),
      await snapshotNow(),
      await snapshotNow(),
    ];
    const oldest = ids[0]!;
    const before = await listSnapshots(ctx);
    const removed = before.completed.find((r) => r.manifest.snapshotId === oldest)!;
    expect(before.completed).toHaveLength(4);

    await deleteSnapshot(ctx, oldest);

    const after = await listSnapshots(ctx);
    expect(after.completed.map((r) => r.manifest.snapshotId)).toEqual(ids.slice(1).reverse());
    expect(after.totalBytes).toBe(before.totalBytes - removed.storedBytes);
    // The three newest are the floor: they stay, so the list is never emptied by deletes.
    expect(await outcome(deleteSnapshot(ctx, ids[1]!))).toBe("retention-floor");
    expect(await verifySnapshot(ctx, ids[3]!)).toBeDefined();
    expect(await outcome(verifySnapshot(ctx, oldest))).toBe("not-found");
  });

  test("two processes: a delete during a verify and a restore leaves neither corrupted", async () => {
    // Three newer snapshots follow the candidate, so it is outside the floor.
    const deletable = await snapshotNow();
    await snapshotNow();
    await snapshotNow();
    await snapshotNow();

    const proc = Bun.spawn(
      [process.execPath, CHILD, join(dir, "storage"), NAMESPACE, deletable, target, "40"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const readUntil = async (done: (value: string) => boolean) => {
      while (!done(text)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
      }
    };
    await readUntil((value) => value.includes("ready\n"));
    await deleteSnapshot(ctx, deletable);
    await readUntil(() => false);
    expect(await proc.exited).toBe(0);

    const lines = text.trim().split("\n").slice(1);
    const results = lines.map((line) => line.split(" ")[1]);
    expect(lines[0]!.startsWith("restore ")).toBe(true);
    expect(results.every((r) => r === "ok" || r === "not-found")).toBe(true);
    expect(results.at(-1)).toBe("not-found");
    expect(await completedIds()).not.toContain(deletable);
  });
});
