import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Forbidden, getPayload, type Payload, type PayloadRequest } from "payload";
import { backupEndpoints } from "../src/admin/endpoints.js";
import { backupStatus, snapshotPage } from "../src/admin/status.js";
import { withLease } from "../src/core/coordination.js";
import { listSnapshots } from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { sendTestEmail } from "../src/notifications/send.js";
import { backups } from "../src/plugin/backups.js";
import {
  checkBackupDeletion,
  deleteBackup,
  openBackupArtifact,
  previewCleanup,
  queueBackup,
  setBackupPinned,
  verifyBackup,
} from "../src/plugin/operations.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { buildTestConfig } from "./payload/app/config.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

// Payload skips the dev schema push when a previous init in this process had the same schema. Each test
// database needs its own tables, so force the push.
process.env.PAYLOAD_FORCE_DRIZZLE_PUSH = "true";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL ?? "";
const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);

const isAdmin = ({ req }: { req: PayloadRequest }) =>
  (req.user as { roles?: string[] } | null)?.roles?.includes("admin") === true;

suite("admin endpoints enforce access in every operation", () => {
  const suffix = randomBytes(4).toString("hex");
  const databaseName = `c_admin_${suffix}`;
  let payload: Payload;
  let workDir: string;
  let storage: BackupStorageAdapter;
  /** When set, deleting this object key fails, to simulate a partial delete. */
  let failingKey = "";
  const NS = "test/admin";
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
    const fs = createFilesystemStorage(join(workDir, "storage"), NS);
    storage = {
      ...fs,
      delete: (key) =>
        key === failingKey ? Promise.reject(new Error("injected delete failure")) : fs.delete(key),
    };
    payload = await getPayload({
      config: buildTestConfig({
        connectionString: url.toString(),
        plugins: [
          backups({
            storage: { ...storage, namespace: NS },
            retention: { daily: 0, weekly: 0, monthly: 0 },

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
    await expect(snapshotPage(editor, null, 10)).rejects.toBeInstanceOf(Forbidden);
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
    expect(status.retention.policy).toEqual({ daily: 0, weekly: 0, monthly: 0 });
    expect(status.access).toEqual({ manage: true, download: true });
  });

  test("the delete endpoint denies an editor, and refuses a floor snapshot for an admin with 409", async () => {
    const endpoint = backupEndpoints().find(
      (item) => item.path === "/payload-backups/snapshots/:id/delete",
    );
    const id = snapshotIdAt("2026-11-28T02:00:00Z");
    const withId = (roles: string[]) => ({ ...reqFor(roles), routeParams: { id } }) as never;
    await expect(endpoint!.handler(withId(["editor"]))).rejects.toBeInstanceOf(Forbidden);

    await writeSyntheticSnapshot(storage, workDir, {
      namespace: NS,
      id,
      createdAt: "2026-11-28T02:00:00.000Z",
      bytes: 100,
      retentionPolicy: { daily: 0, weekly: 0, monthly: 0 },
    });
    const refused = await endpoint!.handler(withId(["admin"]));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "retention-floor" });
  });

  // Each snapshot below has its own date so the newest-three rule is predictable within this suite.
  const requestFor = (id: string, roles: string[] | null) =>
    ({
      payload,
      t: ((key: string) => key) as never,
      user: roles === null ? null : { roles, collection: "users" },
      routeParams: { id },
    }) as unknown as PayloadRequest;
  const routeOf = (path: string, method: "get" | "post") =>
    backupEndpoints().find((item) => item.path === path && item.method === method)!;
  const deleteRoute = () => routeOf("/payload-backups/snapshots/:id/delete", "post");
  const checkRoute = () => routeOf("/payload-backups/snapshots/:id/delete-check", "get");
  const listedIds = async () =>
    (await listSnapshots({ storage: { ...storage, namespace: NS } })).completed.map(
      (r) => r.manifest.snapshotId,
    );
  const commit = (iso: string, extra: { pinned?: boolean } = {}) =>
    writeSyntheticSnapshot(storage, workDir, {
      namespace: NS,
      id: snapshotIdAt(iso),
      createdAt: iso.replace("Z", ".000Z"),
      bytes: 100,
      retentionPolicy: { daily: 0, weekly: 0, monthly: 0 },
      ...extra,
    });

  test("anonymous and editor requests are denied and change nothing", async () => {
    const id = snapshotIdAt("2028-06-01T00:00:00Z");
    await commit("2028-06-01T00:00:00Z");
    for (const roles of [null, ["editor"]]) {
      await expect(checkRoute().handler(requestFor(id, roles))).rejects.toBeInstanceOf(Forbidden);
      await expect(deleteRoute().handler(requestFor(id, roles))).rejects.toBeInstanceOf(Forbidden);
    }
    await expect(
      checkBackupDeletion(payload, { req: requestFor(id, null), id }),
    ).rejects.toBeInstanceOf(Forbidden);
    expect(await listedIds()).toContain(id);
  });

  test("a pinned snapshot is refused with 409 by the check and the delete", async () => {
    const id = snapshotIdAt("2028-06-02T00:00:00Z");
    await commit("2028-06-02T00:00:00Z", { pinned: true });
    const check = await checkRoute().handler(requestFor(id, ["admin"]));
    expect(check.status).toBe(409);
    expect(await check.json()).toEqual({ error: "pinned" });
    const refused = await deleteRoute().handler(requestFor(id, ["admin"]));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "pinned" });
    expect(await listedIds()).toContain(id);
  });

  test("the three newest completed snapshots are refused for an admin and the fourth is allowed", async () => {
    const [newest, second, third] = [
      "2030-01-01T00:00:00Z",
      "2030-01-02T00:00:00Z",
      "2030-01-03T00:00:00Z",
    ].map((iso) => snapshotIdAt(iso));
    for (const iso of ["2030-01-01T00:00:00Z", "2030-01-02T00:00:00Z", "2030-01-03T00:00:00Z"]) {
      await commit(iso);
    }
    for (const id of [newest, second, third]) {
      const check = await checkRoute().handler(requestFor(id, ["admin"]));
      expect(check.status).toBe(409);
      expect(await check.json()).toEqual({ error: "retention-floor" });
      const refused = await deleteRoute().handler(requestFor(id, ["admin"]));
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: "retention-floor" });
    }
    const fourth = snapshotIdAt("2028-06-04T00:00:00Z");
    await commit("2028-06-04T00:00:00Z");
    const allowed = await checkRoute().handler(requestFor(fourth, ["admin"]));
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ deletable: true });
  });

  test("a snapshot that is not committed is refused with 409", async () => {
    const id = snapshotIdAt("2028-06-05T00:00:00Z");
    await withLease({ storage, namespace: NS }, "admin-test", 60_000, (lease) =>
      lease.record({
        type: "reserve",
        snapshotId: id,
        bytes: 100,
        reservedUntil: Date.now() + 3_600_000,
      }),
    );
    const check = await checkRoute().handler(requestFor(id, ["admin"]));
    expect(check.status).toBe(409);
    expect(await check.json()).toEqual({ error: "not-committed" });
    const refused = await deleteRoute().handler(requestFor(id, ["admin"]));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "not-committed" });
  });

  test("an unknown snapshot ID is not found", async () => {
    const id = snapshotIdAt("2028-06-06T00:00:00Z");
    const check = await checkRoute().handler(requestFor(id, ["admin"]));
    expect(check.status).toBe(404);
    expect(await check.json()).toEqual({ error: "not-found" });
    const deleted = await deleteRoute().handler(requestFor(id, ["admin"]));
    expect(deleted.status).toBe(404);
  });

  test("a partial delete reports the ID and leftovers, unlists the snapshot, and resumes on retry", async () => {
    const id = snapshotIdAt("2028-06-03T00:00:00Z");
    await commit("2028-06-03T00:00:00Z");
    const totalBefore = (await listSnapshots({ storage: { ...storage, namespace: NS } }))
      .totalBytes;

    failingKey = `${NS}/snapshots/${id}/database.dump`;
    const failed = await deleteRoute().handler(requestFor(id, ["admin"]));
    expect(failed.status).toBe(500);
    const body = (await failed.json()) as { error: string };
    expect(body.error).toContain(id);
    expect(body.error).toContain("database.dump");
    expect(body.error).toContain("Run delete");
    expect(await listedIds()).not.toContain(id);
    // Nothing was removed, so the budget total has not dropped yet.
    expect((await listSnapshots({ storage: { ...storage, namespace: NS } })).totalBytes).toBe(
      totalBefore,
    );

    failingKey = "";
    const resumed = await deleteRoute().handler(requestFor(id, ["admin"]));
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toEqual({ deleted: id });
    expect(await listedIds()).not.toContain(id);
    expect(
      (await listSnapshots({ storage: { ...storage, namespace: NS } })).totalBytes,
    ).toBeLessThan(totalBefore);
    expect((await checkRoute().handler(requestFor(id, ["admin"]))).status).toBe(404);
  });

  test("Admin retention preview and snapshot labels use the configured policy", async () => {
    const dates = [
      "2040-01-01T00:00:00Z",
      "2040-01-02T00:00:00Z",
      "2040-01-03T00:00:00Z",
      "2040-01-04T00:00:00Z",
      "2040-01-05T00:00:00Z",
    ];
    for (const date of dates) await commit(date);
    const targetIds = dates.map((date) => snapshotIdAt(date));
    const expectedDeleted = targetIds.slice(0, 2);

    const preview = await previewCleanup(payload, { req: reqFor(["admin"]) });
    expect(
      preview.remove
        .map(({ snapshotId }) => snapshotId)
        .filter((id) => targetIds.includes(id))
        .sort(),
    ).toEqual(expectedDeleted.sort());

    const page = await snapshotPage(reqFor(["admin"]), null, 50);
    for (const item of page.items.filter(({ id }) => targetIds.includes(id))) {
      expect(item.retention).toEqual(
        expectedDeleted.includes(item.id) ? ["removal-candidate"] : ["recent"],
      );
    }
    const status = await backupStatus(reqFor(["admin"]));
    expect(status.retention.policy).toEqual({ daily: 0, weekly: 0, monthly: 0 });
    expect(status.retention.retainedSnapshots).toBe(
      (await listedIds()).length - preview.remove.length,
    );
  });
});
