import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import { acquireLease } from "../src/core/coordination.js";
import { listSnapshots } from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { runBackup } from "../src/plugin/operations.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

/**
 * Occurrence semantics, one scenario per test. Outcomes:
 * - completed: the snapshot committed and the done marker exists. Later deliveries are skipped.
 * - in progress: a fresh claim exists. The delivery is skipped; the running holder finishes it.
 * - failed: the run failed. The failed marker exists. A re-run throws; it is never a success.
 * - interrupted: a claim older than the run window with no done or failed marker. It throws.
 * An interrupted or failed occurrence is never retried automatically. Later occurrences are unaffected.
 */
const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);
const NS = "occ/semantics";
const CLAIM_WINDOW_MS = 6 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const digestOf = (occurrenceKey: string) =>
  createHash("sha256").update(occurrenceKey).digest("hex");
const markerKey = (occurrenceKey: string, suffix = "") =>
  `${NS}/occurrences/${digestOf(occurrenceKey)}${suffix}`;

suite("occurrence semantics (real PostgreSQL)", () => {
  let dir: string;
  let source: string;

  const unreachable = () =>
    ({ db: { poolOptions: { connectionString: "postgres://u:p@127.0.0.1:1/none" } } }) as never;
  const payloadFor = (url: string) => ({ db: { poolOptions: { connectionString: url } } }) as never;

  /** Writes one marker object. The content is what a claim carries: its start time. */
  const putMarker = async (storage: BackupStorageAdapter, key: string, content: string) => {
    const markerDir = await mkdtemp(join(dir, "marker-"));
    const file = join(markerDir, "marker");
    await writeFile(file, content);
    await storage.put(key, file, { overwrite: false });
  };

  const claimedAt = (msAgo: number) =>
    JSON.stringify({ claimedAt: new Date(Date.now() - msAgo).toISOString() });

  const countSnapshots = async (storage: BackupStorageAdapter) =>
    (await listSnapshots({ storage, namespace: NS })).completed.length;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-occ-sem-"));
    const adminUrl = ADMIN_URL ?? "";
    const u = new URL(adminUrl);
    u.pathname = "/h_occ_sem_src";
    source = u.toString();
    const admin = (sql: string) =>
      run("psql", ["-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, adminUrl], {
        env: { ...process.env, ...libpqEnvironment(adminUrl) },
      });
    await admin('drop database if exists "h_occ_sem_src" with (force)');
    await admin('create database "h_occ_sem_src"');
    await run("psql", ["-tAX", "-c", "create table t (id int)", source], {
      env: { ...process.env, ...libpqEnvironment(source) },
    });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a failure immediately after the claim writes the failed marker and a re-run throws", async () => {
    const storage = createFilesystemStorage(join(dir, "fail-after-claim"));
    const occurrenceKey = "schedule:2026-12-01T02:00:00.000Z";
    const options = { storage, namespace: NS, occurrenceKey } as never;

    await expect(runBackup(unreachable(), options)).rejects.toBeDefined();
    expect(await storage.stat(markerKey(occurrenceKey))).not.toBeNull();
    expect(await storage.stat(markerKey(occurrenceKey, ".failed"))).not.toBeNull();
    expect(await storage.stat(markerKey(occurrenceKey, ".done"))).toBeNull();

    await expect(runBackup(unreachable(), options)).rejects.toThrow(/not retried automatically/);
    expect(await countSnapshots(storage)).toBe(0);
  });

  test("a successful retry after a failed attempt does not succeed silently", async () => {
    const storage = createFilesystemStorage(join(dir, "retry-after-failure"));
    const occurrenceKey = "schedule:2026-12-02T02:00:00.000Z";
    const options = { storage, namespace: NS, occurrenceKey } as never;

    await expect(runBackup(unreachable(), options)).rejects.toBeDefined();
    // The source is healthy now, but the occurrence is not retried: the failure stays visible.
    await expect(runBackup(payloadFor(source), options)).rejects.toThrow(
      /an earlier run of this occurrence failed. It is not retried automatically/,
    );
    expect(await countSnapshots(storage)).toBe(0);
  });

  test("a claim without a done marker, older than the run window, throws as interrupted and is never skipped", async () => {
    const storage = createFilesystemStorage(join(dir, "interrupted"));
    const occurrenceKey = "schedule:2026-12-03T02:00:00.000Z";
    // The process died after the claim and before any marker. The claim is older than the window.
    await putMarker(storage, markerKey(occurrenceKey), claimedAt(CLAIM_WINDOW_MS + MINUTE));
    const options = { storage, namespace: NS, occurrenceKey } as never;

    await expect(runBackup(payloadFor(source), options)).rejects.toThrow(
      /interrupted before it recorded completion/,
    );
    await expect(runBackup(payloadFor(source), options)).rejects.toThrow(/interrupted/);
    expect(await countSnapshots(storage)).toBe(0);
  });

  test("the claim window governs: a claim just inside the window is skipped as in progress", async () => {
    const storage = createFilesystemStorage(join(dir, "window-inside"));
    const occurrenceKey = "schedule:2026-12-04T02:00:00.000Z";
    await putMarker(storage, markerKey(occurrenceKey), claimedAt(CLAIM_WINDOW_MS - MINUTE));
    const options = { storage, namespace: NS, occurrenceKey } as never;

    await expect(runBackup(payloadFor(source), options)).resolves.toEqual({
      status: "skipped",
      reason: "occurrence-in-progress",
    });
    expect(await countSnapshots(storage)).toBe(0);
  });

  test("an expired lease does not change a fresh claim: the occurrence is still in progress, not interrupted", async () => {
    const storage = createFilesystemStorage(join(dir, "lease-expired"));
    const occurrenceKey = "schedule:2026-12-05T02:00:00.000Z";
    // The holder's lease has lapsed, but its claim is inside the window, so the claim governs.
    await acquireLease({ storage, namespace: NS }, "lapsed-holder", 1);
    await Bun.sleep(5);
    await putMarker(storage, markerKey(occurrenceKey), claimedAt(MINUTE));
    const options = { storage, namespace: NS, occurrenceKey } as never;

    await expect(runBackup(payloadFor(source), options)).resolves.toEqual({
      status: "skipped",
      reason: "occurrence-in-progress",
    });
  });

  test("a duplicate delivery while the first run is in progress is skipped, and writes no snapshot", async () => {
    const storage = createFilesystemStorage(join(dir, "duplicate-in-progress"));
    const occurrenceKey = "schedule:2026-12-06T02:00:00.000Z";
    await putMarker(storage, markerKey(occurrenceKey), claimedAt(MINUTE));
    const options = { storage, namespace: NS, occurrenceKey } as never;

    const duplicate = await runBackup(payloadFor(source), options);
    expect(duplicate).toEqual({ status: "skipped", reason: "occurrence-in-progress" });
    expect(await countSnapshots(storage)).toBe(0);
  });

  test("two overlapping runs of one occurrence in one process produce exactly one snapshot", async () => {
    const storage = createFilesystemStorage(join(dir, "overlap"));
    const occurrenceKey = "schedule:2026-12-07T02:00:00.000Z";
    const options = { storage, namespace: NS, occurrenceKey } as never;

    const outcomes = await Promise.all([
      runBackup(payloadFor(source), options),
      runBackup(payloadFor(source), options),
    ]);
    expect(outcomes.filter((item) => item.status === "completed")).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === "skipped")).toHaveLength(1);
    expect(await countSnapshots(storage)).toBe(1);
  });

  test("concurrent retries from two processes produce exactly one committed snapshot", async () => {
    const root = join(dir, "two-processes");
    const occurrenceKey = "schedule:2026-12-08T02:00:00.000Z";
    const operations = join(import.meta.dir, "..", "src", "plugin", "operations.ts");
    const storageModule = join(import.meta.dir, "..", "src", "storage", "filesystem.ts");
    const child = join(dir, "retry-child.ts");
    await writeFile(
      child,
      [
        `import { runBackup } from ${JSON.stringify(operations)};`,
        `import { createFilesystemStorage } from ${JSON.stringify(storageModule)};`,
        "const [root, namespace, occurrenceKey, url] = process.argv.slice(2);",
        "try {",
        "  const result = await runBackup(",
        "    { db: { poolOptions: { connectionString: url } } } as never,",
        "    { storage: createFilesystemStorage(root), namespace, occurrenceKey } as never,",
        "  );",
        "  console.log(JSON.stringify({ result }));",
        "} catch (error) {",
        "  console.log(JSON.stringify({ error: (error as Error).message }));",
        "}",
      ].join("\n"),
    );
    const attempt = async () => {
      const { stdout } = await run(process.execPath, [child, root, NS, occurrenceKey, source]);
      return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as {
        result?: { status: string; reason?: string };
        error?: string;
      };
    };

    const [first, second] = await Promise.all([attempt(), attempt()]);
    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    const statuses = [first.result?.status, second.result?.status].sort();
    expect(statuses).toEqual(["completed", "skipped"]);
    expect(await countSnapshots(createFilesystemStorage(root))).toBe(1);
  });

  test("a completed backup followed by a lost response is skipped, with one snapshot", async () => {
    const storage = createFilesystemStorage(join(dir, "lost-response"));
    const occurrenceKey = "schedule:2026-12-09T02:00:00.000Z";
    const options = { storage, namespace: NS, occurrenceKey } as never;

    expect((await runBackup(payloadFor(source), options)).status).toBe("completed");
    // The scheduler never saw the response, so it delivers the same occurrence again.
    expect(await runBackup(payloadFor(source), options)).toEqual({
      status: "skipped",
      reason: "occurrence-already-handled",
    });
    expect(await countSnapshots(storage)).toBe(1);
  });

  test("an interrupted occurrence does not block later occurrences, which run normally", async () => {
    const storage = createFilesystemStorage(join(dir, "recovery"));
    const stuck = "schedule:2026-12-10T02:00:00.000Z";
    await putMarker(storage, markerKey(stuck), claimedAt(CLAIM_WINDOW_MS + MINUTE));

    await expect(
      runBackup(payloadFor(source), { storage, namespace: NS, occurrenceKey: stuck } as never),
    ).rejects.toThrow(/interrupted/);
    const next = await runBackup(payloadFor(source), {
      storage,
      namespace: NS,
      occurrenceKey: "schedule:2026-12-11T02:00:00.000Z",
    } as never);
    expect(next.status).toBe("completed");
    expect(await countSnapshots(storage)).toBe(1);
  });
});
