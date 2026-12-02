import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Config, Forbidden, getPayload, type Payload, type PayloadRequest } from "payload";
import {
  notifyBackupCompleted,
  reportIncident,
  resolveIncident,
  sendTestEmail,
} from "../src/notifications/send.js";
import { BACKUP_SETTINGS_SLUG, backupSettingsGlobal } from "../src/notifications/settings.js";
import { REMINDER_INTERVAL_MS } from "../src/notifications/state.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { buildTestConfig } from "./payload/app/config.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);
const NAMESPACE = "test/notify";
const RECIPIENT = "ops@example.test";
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-11-28T02:00:00Z");

type SentEmail = { to: string[]; subject: string; text: string; html: string };

const isAdmin = ({ req }: { req: PayloadRequest }) =>
  (req.user as { roles?: string[] } | null)?.roles?.includes("admin") === true;

/** Adds the backup-settings global, as the plugin will once it is wired. */
const settingsPlugin = (config: Config): Config => ({
  ...config,
  globals: [...(config.globals ?? []), backupSettingsGlobal(isAdmin)],
});

suite("backup notifications through the Payload email path", () => {
  const suffix = randomBytes(4).toString("hex");
  const databaseName = `c_notify_${suffix}`;
  let payload: Payload;
  const storage = createFilesystemStorage(mkdtempSync(join(tmpdir(), "pb-notify-")), "test/notify");
  let sent: SentEmail[];
  let failNext: boolean;
  const adminReq = { user: { roles: ["admin"], collection: "users" } } as unknown as PayloadRequest;
  const editorReq = {
    user: { roles: ["editor"], collection: "users" },
  } as unknown as PayloadRequest;

  const setSettings = (data: Record<string, unknown>) =>
    payload.updateGlobal({
      slug: BACKUP_SETTINGS_SLUG as never,
      overrideAccess: true,
      data: data as never,
    });

  beforeAll(async () => {
    await run("psql", [
      "--no-password",
      "-tAX",
      "-c",
      `drop database if exists "${databaseName}" with (force)`,
      ADMIN_URL!,
    ]);
    await run("psql", [
      "--no-password",
      "-tAX",
      "-c",
      `create database "${databaseName}"`,
      ADMIN_URL!,
    ]);
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${databaseName}`;

    payload = await getPayload({
      config: buildTestConfig({ connectionString: url.toString(), plugins: [settingsPlugin] }),
      key: `notify-${suffix}`,
    });
    sent = [];
    failNext = false;
    payload.sendEmail = (async (message: SentEmail) => {
      if (failNext) throw new Error("smtp refused ops@example.test");
      sent.push(message);
      return undefined;
    }) as unknown as Payload["sendEmail"];
    await setSettings({ recipients: [{ email: RECIPIENT }] });
  });

  afterAll(async () => {
    if (!ADMIN_URL) return;
    await payload.destroy();
    // Payload keeps one pinned connection after destroy. Dropping the database terminates it, so
    // the pool's error event is handled here instead of surfacing as an unhandled error.
    (
      payload.db as unknown as { pool?: { on(event: "error", listener: () => void): unknown } }
    ).pool?.on("error", () => undefined);
    await run("psql", [
      "--no-password",
      "-tAX",
      "-c",
      `drop database if exists "${databaseName}" with (force)`,
      ADMIN_URL,
    ]);
  });

  test("open, reminder, and recovery reach the Payload email path with the expected arguments", async () => {
    await reportIncident(payload, storage, NAMESPACE, "backup-failed", "pg_dump failed", T0);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([RECIPIENT]);
    expect(sent[0]!.subject).toBe(`[payload-backups] Backup failed (${NAMESPACE})`);
    expect(sent[0]!.text).toContain("pg_dump failed");
    expect(sent[0]!.html).toContain("Backup failed");

    await reportIncident(payload, storage, NAMESPACE, "backup-failed", "again", T0 + HOUR);
    expect(sent).toHaveLength(1);

    await reportIncident(
      payload,
      storage,
      NAMESPACE,
      "backup-failed",
      "again",
      T0 + REMINDER_INTERVAL_MS,
    );
    expect(sent).toHaveLength(2);
    expect(sent[1]!.subject).toContain("still open");

    await resolveIncident(payload, storage, NAMESPACE, "backup-failed", "fixed", T0 + 30 * HOUR);
    expect(sent).toHaveLength(3);
    expect(sent[2]!.subject).toBe(
      `[payload-backups] Backup service recovered: Backup failed (${NAMESPACE})`,
    );
    await resolveIncident(payload, storage, NAMESPACE, "backup-failed", "fixed", T0 + 31 * HOUR);
    expect(sent).toHaveLength(3);
  });

  test("a delivery failure is logged and never thrown to the caller", async () => {
    failNext = true;
    try {
      await expect(
        reportIncident(payload, storage, NAMESPACE, "cleanup-failed", "lease busy", T0),
      ).resolves.toBeUndefined();
    } finally {
      failNext = false;
    }
    // The failed send left its action pending, so the next observation delivers it once. Later
    // observations of the same open incident send nothing.
    const cleanupOpens = () => sent.filter((m) => m.subject.includes("Backup cleanup failed"));
    expect(cleanupOpens()).toHaveLength(0);
    await reportIncident(payload, storage, NAMESPACE, "cleanup-failed", "lease busy", T0 + HOUR);
    expect(cleanupOpens()).toHaveLength(1);
    await reportIncident(
      payload,
      storage,
      NAMESPACE,
      "cleanup-failed",
      "lease busy",
      T0 + 2 * HOUR,
    );
    expect(cleanupOpens()).toHaveLength(1);
  });

  test("backup-completed is off by default and sends when enabled", async () => {
    await notifyBackupCompleted(payload, NAMESPACE, "2026-11-28T02-00-00Z_abcdef12", T0);
    expect(sent.some((m) => m.subject.includes("Backup completed"))).toBe(false);

    await setSettings({ events: { backupCompleted: true } });
    await notifyBackupCompleted(payload, NAMESPACE, "2026-11-28T02-00-00Z_abcdef12", T0);
    const completed = sent.filter((m) => m.subject.includes("Backup completed"));
    expect(completed).toHaveLength(1);
    expect(completed[0]!.text).toContain("2026-11-28T02-00-00Z_abcdef12");
    await setSettings({ events: { backupCompleted: false } });
  });

  test("test email is authorized by access.manage and rate-limited per namespace", async () => {
    await expect(
      sendTestEmail(payload, {
        req: editorReq,
        namespace: NAMESPACE,
        manage: isAdmin,
        now: T0,
      }),
    ).rejects.toBeInstanceOf(Forbidden);

    const first = await sendTestEmail(payload, {
      req: adminReq,
      namespace: NAMESPACE,
      manage: isAdmin,
      now: T0 + 2 * HOUR,
    });
    expect(first).toEqual({ sent: true });
    const last = sent.at(-1)!;
    expect(last.to).toEqual([RECIPIENT]);
    expect(last.subject).toContain("Backup notification test");

    const limited = await sendTestEmail(payload, {
      req: adminReq,
      namespace: NAMESPACE,
      manage: isAdmin,
      now: T0 + 2 * HOUR + 9 * 60 * 1000,
    });
    expect(limited).toEqual({ sent: false, reason: "rate-limited" });
    const allowed = await sendTestEmail(payload, {
      req: adminReq,
      namespace: NAMESPACE,
      manage: isAdmin,
      now: T0 + 2 * HOUR + 10 * 60 * 1000,
    });
    expect(allowed.sent).toBe(true);
  });

  test("the settings global is not readable without access.manage", async () => {
    await expect(
      payload.findGlobal({
        slug: BACKUP_SETTINGS_SLUG as never,
        overrideAccess: false,
        user: { id: 2, collection: "users", roles: ["editor"] } as never,
      }),
    ).rejects.toBeInstanceOf(Forbidden);
    const readable = await payload.findGlobal({
      slug: BACKUP_SETTINGS_SLUG as never,
      overrideAccess: false,
      user: { id: 1, collection: "users", roles: ["admin"] } as never,
    });
    expect(readable).toMatchObject({ recipients: [{ email: RECIPIENT }] });
  });
});
