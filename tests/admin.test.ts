import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Forbidden, getPayload, type Payload, type PayloadRequest } from "payload";
import { backupEndpoints } from "../src/admin/endpoints.js";
import { backupStatus, snapshotPage } from "../src/admin/status.js";
import { backups } from "../src/plugin/backups.js";
import {
  deleteBackup,
  openBackupArtifact,
  previewCleanup,
  queueBackup,
  setBackupPinned,
  verifyBackup,
} from "../src/plugin/operations.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";
import { sendTestEmail } from "../src/notifications/send.js";
import { buildTestConfig } from "./payload/app/config.js";

// Payload skips the dev schema push when a previous init in this process had the same schema. Each test
// database needs its own tables, so force the push.
process.env.PAYLOAD_FORCE_DRIZZLE_PUSH = "true";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL ?? "";
const suite = ADMIN_URL ? describe : describe.skip;

const isAdmin = ({ req }: { req: PayloadRequest }) =>
  (req.user as { roles?: string[] } | null)?.roles?.includes("admin") === true;

suite("admin endpoints enforce access in every operation", () => {
  const suffix = randomBytes(4).toString("hex");
  const databaseName = `c_admin_${suffix}`;
  let payload: Payload;
  let workDir: string;
  const reqFor = (roles: string[]) =>
    ({
      payload,
      t: ((key: string) => key) as never,
      user: { roles, collection: "users" },
      routeParams: { id: "2026-11-28T02-00-00Z_deadbeef" },
    }) as unknown as PayloadRequest;

  beforeAll(async () => {
    const admin = (sql: string) =>
      run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, ADMIN_URL]);
    await admin(`drop database if exists "${databaseName}" with (force)`);
    await admin(`create database "${databaseName}"`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${databaseName}`;
    workDir = await mkdtemp(join(tmpdir(), "payload-backups-admin-"));
    payload = await getPayload({
      config: buildTestConfig({
        connectionString: url.toString(),
        plugins: [
          backups({
            storage: createFilesystemStorage(join(workDir, "storage")),
            namespace: "test/admin",
            access: { manage: isAdmin, download: isAdmin },
          }),
        ],
      }),
      key: `admin-${suffix}`,
    });
  });

  afterAll(async () => {
    if (!ADMIN_URL) return;
    await payload?.destroy();
    (
      payload?.db as unknown as { pool?: { on(event: "error", listener: () => void): unknown } }
    )?.pool?.on("error", () => undefined);
    await run("psql", [
      "--no-password",
      "-tAX",
      "-c",
      `drop database if exists "${databaseName}" with (force)`,
      ADMIN_URL,
    ]);
    await rm(workDir, { recursive: true, force: true });
  });

  test("every endpoint is registered under /payload-backups", () => {
    const paths = backupEndpoints().map((endpoint) => `${endpoint.method} ${endpoint.path}`);
    expect(paths).toContain("get /payload-backups/status");
    expect(paths).toContain("get /payload-backups/snapshots/:id/download");
    expect(paths).toContain("post /payload-backups/snapshots/:id/delete");
    expect(paths.some((path) => path.includes("restore"))).toBe(false);
  });

  test("an editor is denied by every operation that touches backups", async () => {
    const editor = reqFor(["editor"]);
    const id = "2026-11-28T02-00-00Z_deadbeef";
    await expect(backupStatus(editor)).rejects.toBeInstanceOf(Forbidden);
    await expect(snapshotPage(editor, 1, 10)).rejects.toBeInstanceOf(Forbidden);
    await expect(previewCleanup(payload, { req: editor })).rejects.toBeInstanceOf(Forbidden);
    await expect(openBackupArtifact(payload, { req: editor, id })).rejects.toBeInstanceOf(
      Forbidden,
    );
    await expect(verifyBackup(payload, { req: editor, id })).rejects.toBeInstanceOf(Forbidden);
    await expect(deleteBackup(payload, { req: editor, id })).rejects.toBeInstanceOf(Forbidden);
    await expect(queueBackup(payload, { req: editor })).rejects.toBeInstanceOf(Forbidden);
    await expect(
      setBackupPinned(payload, { req: editor, id, pinned: true }),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(
      sendTestEmail(payload, {
        req: editor,
        namespace: "test/admin",
        manage: isAdmin,
      }),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  test("an admin reads the status with every field present and truthful", async () => {
    const status = await backupStatus(reqFor(["admin"]));
    expect(status.health).toBe("unknown");
    expect(status.lastSuccessfulSnapshot).toBeNull();
    expect(status.nextRun).toBeNull();
    expect(status.storage.engine).toBe("postgres");
    expect(status.usage.maxBytes).toBeNull();
    expect(status.encryption).toBe("not configured");
    expect(status.access).toEqual({ manage: true, download: true });
  });

  test("the delete endpoint denies an editor, and refuses a floor snapshot for an admin with 409", async () => {
    const endpoint = backupEndpoints().find(
      (item) => item.path === "/payload-backups/snapshots/:id/delete",
    );
    const id = snapshotIdAt("2026-11-28T02:00:00Z");
    const withId = (roles: string[]) => ({ ...reqFor(roles), routeParams: { id } }) as never;
    await expect(endpoint!.handler(withId(["editor"]))).rejects.toBeInstanceOf(Forbidden);

    await writeSyntheticSnapshot(createFilesystemStorage(join(workDir, "storage")), workDir, {
      namespace: "test/admin",
      id,
      createdAt: "2026-11-28T02:00:00.000Z",
      bytes: 100,
    });
    const refused = await endpoint!.handler(withId(["admin"]));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "retention-floor" });
  });
});
