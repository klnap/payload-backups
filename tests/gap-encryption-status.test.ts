import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getPayload, type Payload, type PayloadRequest } from "payload";
import { backupStatus, snapshotPage } from "../src/admin/status.js";
import { createSnapshot } from "../src/core/snapshots.js";
import { backups } from "../src/plugin/backups.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { buildTestConfig } from "./payload/app/config.js";
import { generateIdentity, type TestIdentity } from "./support/age-keys.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

/**
 * Gap 3: the Admin status reports the configured encryption and each snapshot's encryption, read from
 * the plugin options and the manifest. It no longer reports "not configured" for every row.
 */
const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const NS = "test/encryption-status";
const suite = suiteWith(
  missingPrerequisites(
    ["age", "age-keygen", "pg_dump", "psql"],
    ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"],
  ),
);

suite("admin status reports configured and per-snapshot encryption", () => {
  const suffix = randomBytes(4).toString("hex");
  const databaseName = `h_gap_enc_${suffix}`;
  let payload: Payload;
  let workDir: string;
  let identity: TestIdentity;
  let encryptedId: string;

  const admin = (sql: string) =>
    run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, ADMIN_URL ?? ""]);

  const adminReq = () =>
    ({
      payload,
      t: ((key: string) => key) as never,
      user: { roles: ["admin"], collection: "users" },
      routeParams: {},
    }) as unknown as PayloadRequest;

  beforeAll(async () => {
    await admin(`drop database if exists "${databaseName}" with (force)`);
    await admin(`create database "${databaseName}"`);
    const url = new URL(ADMIN_URL ?? "");
    url.pathname = `/${databaseName}`;
    workDir = await mkdtemp(join(tmpdir(), "payload-backups-enc-status-"));
    identity = await generateIdentity(workDir, "recovery");
    const isAdmin = ({ req }: { req: PayloadRequest }) =>
      (req.user as { roles?: string[] } | null)?.roles?.includes("admin") === true;
    const storage = createFilesystemStorage(join(workDir, "storage"), NS);
    payload = await getPayload({
      config: buildTestConfig({
        connectionString: url.toString(),
        plugins: [
          backups({
            storage: { ...storage, namespace: NS },

            encryption: { recipients: [identity.recipient] },
            access: { manage: isAdmin, download: isAdmin },
          }),
        ],
      }),
      key: `enc-status-${suffix}`,
    });
    // An encrypted snapshot, created with the same recipient the plugin is configured with.
    const manifest = await createSnapshot(
      { storage: { ...storage, namespace: NS }, encryption: { recipients: [identity.recipient] } },
      { connectionString: url.toString() },
    );
    encryptedId = manifest.snapshotId;
  });

  afterAll(async () => {
    if (!ADMIN_URL) return;
    await payload?.destroy();
    (
      payload?.db as unknown as { pool?: { on(event: "error", listener: () => void): unknown } }
    )?.pool?.on("error", () => undefined);
    await admin(`drop database if exists "${databaseName}" with (force)`);
    await rm(workDir, { recursive: true, force: true });
  });

  test("the status reports the configured encryption and its recipient count", async () => {
    const status = await backupStatus(adminReq());
    expect(status.encryption).toBe("enabled, 1 recipient(s)");
  });

  test("each row reports whether its manifest records encryption", async () => {
    const page = await snapshotPage(adminReq(), null, 10);
    const row = page.items.find((item) => item.id === encryptedId);
    expect(row?.encryption).toBe("encrypted");
  });
});
