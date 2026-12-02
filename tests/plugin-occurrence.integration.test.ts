import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import { listSnapshots } from "../src/core/snapshots.js";
import { runBackup } from "../src/plugin/operations.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);

suite("occurrence markers (real PostgreSQL)", () => {
  let dir: string;
  let source: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-occ-"));
    const u = new URL(ADMIN_URL!);
    u.pathname = "/o_occ_src";
    source = u.toString();
    await run(
      "psql",
      [
        "-v",
        "ON_ERROR_STOP=1",
        "-tAX",
        "-c",
        'drop database if exists "o_occ_src" with (force)',
        ADMIN_URL!,
      ],
      {
        env: { ...process.env, ...libpqEnvironment(ADMIN_URL!) },
      },
    );
    await run(
      "psql",
      ["-v", "ON_ERROR_STOP=1", "-tAX", "-c", 'create database "o_occ_src"', ADMIN_URL!],
      {
        env: { ...process.env, ...libpqEnvironment(ADMIN_URL!) },
      },
    );
    await run("psql", ["-tAX", "-c", "create table t (id int)", source], {
      env: { ...process.env, ...libpqEnvironment(source) },
    });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  // Minimal stand-in for the Payload instance: runBackup reads only payload.db for discovery.
  const fakePayload = () => ({ db: { poolOptions: { connectionString: source } } }) as never;

  test("a completed occurrence is skipped on repeat and produces exactly one snapshot", async () => {
    const storage = createFilesystemStorage(join(dir, "once"), "occ/prod");
    const options = {
      storage,
      occurrenceKey: "schedule:2026-11-28T02:00:00.000Z",
    } as never;
    const first = await runBackup(fakePayload(), options);
    expect(first.status).toBe("completed");
    const second = await runBackup(fakePayload(), options);
    expect(second).toEqual({ status: "skipped", reason: "occurrence-already-handled" });
    expect(
      (await listSnapshots({ storage: { ...storage, namespace: "occ/prod" } })).completed,
    ).toHaveLength(1);
  });

  test("an interrupted occurrence (claim without done marker) is never skipped silently", async () => {
    const storage = createFilesystemStorage(join(dir, "interrupted"), "occ/prod");
    const occurrenceKey = "schedule:2026-11-29T02:00:00.000Z";
    const digest = createHash("sha256").update(occurrenceKey).digest("hex");
    // Simulate a crash after the claim: write only the claim marker.
    const markerDir = await mkdtemp(join(dir, "m-"));
    const { writeFile } = await import("node:fs/promises");
    const marker = join(markerDir, "marker");
    await writeFile(marker, "");
    await storage.put(`occ/prod/occurrences/${digest}`, marker, { overwrite: false });

    const options = { storage, occurrenceKey } as never;
    await expect(runBackup(fakePayload(), options)).rejects.toThrow(/not retried automatically/);
    expect(
      (await listSnapshots({ storage: { ...storage, namespace: "occ/prod" } })).completed,
    ).toEqual([]);
  });

  test("a claim younger than the run window is a skip (concurrent duplicate), not a failure", async () => {
    const storage = createFilesystemStorage(join(dir, "in-progress"), "occ/prod");
    const occurrenceKey = "schedule:2026-11-30T02:00:00.000Z";
    const digest = createHash("sha256").update(occurrenceKey).digest("hex");
    const { writeFile } = await import("node:fs/promises");
    const markerDir = await mkdtemp(join(dir, "ip-"));
    const marker = join(markerDir, "marker");
    await writeFile(marker, JSON.stringify({ claimedAt: new Date().toISOString() }));
    await storage.put(`occ/prod/occurrences/${digest}`, marker, { overwrite: false });
    const options = { storage, occurrenceKey } as never;
    await expect(runBackup(fakePayload(), options)).resolves.toEqual({
      status: "skipped",
      reason: "occurrence-in-progress",
    });
  });
});
