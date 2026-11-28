import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getPayload, type Payload, type PayloadRequest } from "payload";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { BACKUP_SETTINGS_SLUG } from "../src/notifications/settings.js";
import { backups } from "../src/plugin/backups.js";
import { CUSTOM_KEY, runBackupReported } from "../src/plugin/operations.js";
import type { ResolvedBackupsOptions } from "../src/plugin/options.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { buildTestConfig } from "./payload/app/config.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

// Payload skips the dev schema push when a previous init in this process had the same schema. Each test
// database needs its own tables, so force the push.
process.env.PAYLOAD_FORCE_DRIZZLE_PUSH = "true";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL ?? "";
const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);
const NAMESPACE = "test/wiring";
const RECIPIENT = "ops@example.test";

type SentEmail = { to: string[]; subject: string; text: string; html: string };

const isAdmin = ({ req }: { req: PayloadRequest }) =>
  (req.user as { roles?: string[] } | null)?.roles?.includes("admin") === true;

const psqlAdmin = (sql: string) =>
  run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, ADMIN_URL]);

suite("notification wiring through the plugin lifecycle", () => {
  const suffix = randomBytes(4).toString("hex");
  const databaseName = `c_notify_wiring_${suffix}`;
  let payload: Payload;
  let workDir: string;
  let storage: BackupStorageAdapter;
  let resolved: ResolvedBackupsOptions & { occurrenceKey: string };
  let sent: SentEmail[];
  let failSend: boolean;

  beforeAll(async () => {
    await psqlAdmin(`drop database if exists "${databaseName}" with (force)`);
    await psqlAdmin(`create database "${databaseName}"`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${databaseName}`;
    workDir = await mkdtemp(join(tmpdir(), "payload-backups-wiring-"));
    storage = createFilesystemStorage(join(workDir, "storage"));

    payload = await getPayload({
      config: buildTestConfig({
        connectionString: url.toString(),
        plugins: [
          backups({
            storage,
            namespace: NAMESPACE,
            access: { manage: isAdmin, download: isAdmin },
          }),
        ],
      }),
      key: `wiring-${suffix}`,
    });
    resolved = {
      ...(payload.config.custom[CUSTOM_KEY] as ResolvedBackupsOptions),
      occurrenceKey: "manual:wiring-test",
    };
    sent = [];
    failSend = false;
    payload.sendEmail = (async (message: SentEmail) => {
      if (failSend) throw new Error("smtp refused ops@example.test");
      sent.push(message);
      return undefined;
    }) as unknown as Payload["sendEmail"];
    await payload.updateGlobal({
      slug: BACKUP_SETTINGS_SLUG as never,
      overrideAccess: true,
      data: { recipients: [{ email: RECIPIENT }] } as never,
    });
  });

  afterAll(async () => {
    if (!ADMIN_URL) return;
    await payload?.destroy();
    (
      payload?.db as unknown as { pool?: { on(event: "error", listener: () => void): unknown } }
    )?.pool?.on("error", () => undefined);
    await psqlAdmin(`drop database if exists "${databaseName}" with (force)`);
    await rm(workDir, { recursive: true, force: true });
  });

  test("the plugin registers the backup-settings global guarded by access.manage", () => {
    const global = payload.config.globals.find((item) => item.slug === BACKUP_SETTINGS_SLUG);
    expect(global).toBeDefined();
    expect(global!.access?.read).toBeFunction();
    expect(global!.access?.update).toBeFunction();
  });

  test("a failed run reports backup-failed and still throws the original error", async () => {
    const offline: BackupStorageAdapter = {
      ...storage,
      stat: async () => {
        throw new Error("storage offline");
      },
    };
    sent = [];
    await expect(
      runBackupReported(payload, { ...resolved, storage: offline, occurrenceKey: "manual:fail-1" }),
    ).rejects.toThrow("storage offline");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([RECIPIENT]);
    expect(sent[0]!.subject).toBe(`[payload-backups] Backup failed (${NAMESPACE})`);
    expect(sent[0]!.text).not.toContain("storage offline");
  });

  test("a later committed run sends one recovery email and returns the snapshot", async () => {
    sent = [];
    const result = await runBackupReported(payload, {
      ...resolved,
      occurrenceKey: "manual:recover-1",
    });
    expect(result.status).toBe("completed");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe(
      `[payload-backups] Backup service recovered: Backup failed (${NAMESPACE})`,
    );
  });

  test("concurrent reports of one open incident send exactly one email", async () => {
    sent = [];
    const { reportIncident } = await import("../src/notifications/send.js");
    await Promise.all(
      Array.from({ length: 6 }, () =>
        reportIncident(payload, storage, NAMESPACE, "overdue-backup", "overdue"),
      ),
    );
    const opens = sent.filter((m) => m.subject.includes("Backup overdue"));
    expect(opens).toHaveLength(1);
  });

  test("a failing email transport never changes a committed backup result", async () => {
    const offline: BackupStorageAdapter = {
      ...storage,
      stat: async () => {
        throw new Error("storage offline");
      },
    };
    await expect(
      runBackupReported(payload, { ...resolved, storage: offline, occurrenceKey: "manual:fail-2" }),
    ).rejects.toThrow("storage offline");

    failSend = true;
    try {
      const result = await runBackupReported(payload, {
        ...resolved,
        occurrenceKey: "manual:recover-2",
      });
      expect(result.status).toBe("completed");
    } finally {
      failSend = false;
    }
  });
});
