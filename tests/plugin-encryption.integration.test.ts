import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import { listSnapshots, verifySnapshot } from "../src/core/snapshots.js";
import { runBackup } from "../src/plugin/operations.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { generateIdentity } from "./support/age-keys.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const suite = suiteWith(
  missingPrerequisites(
    ["age", "age-keygen", "pg_dump", "psql"],
    ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"],
  ),
);

/**
 * Regression: the plugin runner must pass the configured encryption to createSnapshot. Before the fix,
 * a configured backups({ encryption }) still stored plaintext dumps.
 */
suite("plugin runner encrypts when encryption is configured (real PostgreSQL)", () => {
  let dir: string;
  let source: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-plugin-enc-"));
    const u = new URL(ADMIN_URL!);
    u.pathname = "/p_enc_src";
    source = u.toString();
    const env = { ...process.env, ...libpqEnvironment(ADMIN_URL!) };
    await run(
      "psql",
      [
        "-v",
        "ON_ERROR_STOP=1",
        "-tAX",
        "-c",
        'drop database if exists "p_enc_src" with (force)',
        ADMIN_URL!,
      ],
      { env },
    );
    await run(
      "psql",
      ["-v", "ON_ERROR_STOP=1", "-tAX", "-c", 'create database "p_enc_src"', ADMIN_URL!],
      { env },
    );
    await run("psql", ["-tAX", "-c", "create table t (id int)", source], {
      env: { ...process.env, ...libpqEnvironment(source) },
    });
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("the stored artifact is ciphertext and its manifest records the encryption", async () => {
    const storage = createFilesystemStorage(join(dir, "enc"), "enc/prod");
    const identity = await generateIdentity(dir, "ops");
    const payload = { db: { poolOptions: { connectionString: source } } } as never;
    const result = await runBackup(payload, {
      storage,
      namespace: "enc/prod",
      database: undefined,
      encryption: { recipients: [identity.recipient] },
      occurrenceKey: "manual:encrypted-plugin-run",
    } as never);
    expect(result.status).toBe("completed");

    const listing = await listSnapshots({ storage: { ...storage, namespace: "enc/prod" } });
    expect(listing.completed).toHaveLength(1);
    const record = listing.completed[0]!;
    expect(record.manifest.encryption?.recipientCount).toBe(1);

    const artifact = join(
      dir,
      "enc",
      "enc",
      "prod",
      "snapshots",
      record.manifest.snapshotId,
      "database.dump",
    );
    const head = (await readFile(artifact)).subarray(0, 24).toString("utf8");
    expect(head.startsWith("age-encryption.org/v1")).toBe(true);
    // Verification of the encrypted artifact checks its hash without any identity.
    await expect(
      verifySnapshot(
        { storage: { ...storage, namespace: "enc/prod" } },
        record.manifest.snapshotId,
      ),
    ).resolves.toBeDefined();
  });
});
