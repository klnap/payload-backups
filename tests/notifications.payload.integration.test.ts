import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getPayload, type Payload } from "payload";
import {
  notifyBackupCompleted,
  reportIncident,
  resolveIncident,
} from "../src/notifications/send.js";
import { parseBackupSettings } from "../src/notifications/settings.js";
import { REMINDER_INTERVAL_MS } from "../src/notifications/state.js";
import { backups } from "../src/plugin/backups.js";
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

test("notification configuration validates addresses and defaults completed messages off", () => {
  expect(parseBackupSettings(undefined).events["backup-completed"]).toBe(false);
  expect(parseBackupSettings({ recipients: [RECIPIENT] }).recipients).toEqual([RECIPIENT]);
  expect(() => parseBackupSettings({ recipients: ["not-an-email"] })).toThrow(/recipients/);
  expect(() => parseBackupSettings({ events: { unknown: true } })).toThrow(
    /unknown notification event/,
  );
});

suite("backup notifications through the Payload email path", () => {
  const suffix = randomBytes(4).toString("hex");
  const databaseName = `c_notify_${suffix}`;
  let payload: Payload;
  const storage = createFilesystemStorage(mkdtempSync(join(tmpdir(), "pb-notify-")), NAMESPACE);
  let sent: SentEmail[];
  let failNext: boolean;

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
      config: buildTestConfig({
        connectionString: url.toString(),
        plugins: [
          backups({
            storage,
            notifications: {
              recipients: [RECIPIENT],
              events: { "backup-completed": true },
            },
          }),
        ],
      }),
      key: `notify-${suffix}`,
    });
    sent = [];
    failNext = false;
    payload.sendEmail = (async (message: SentEmail) => {
      if (failNext) throw new Error("smtp refused ops@example.test");
      sent.push(message);
      return undefined;
    }) as unknown as Payload["sendEmail"];
  });

  afterAll(async () => {
    if (!ADMIN_URL) return;
    await payload.destroy();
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

  test("incident open, reminder and recovery use the configured email recipients", async () => {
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
    const cleanupOpens = () =>
      sent.filter((message) => message.subject.includes("Backup cleanup failed"));
    expect(cleanupOpens()).toHaveLength(0);
    await reportIncident(payload, storage, NAMESPACE, "cleanup-failed", "lease busy", T0 + HOUR);
    expect(cleanupOpens()).toHaveLength(1);
  });

  test("backup-completed delivery follows the configured event switch", async () => {
    await notifyBackupCompleted(payload, NAMESPACE, "2026-11-28T02-00-00Z_abcdef12", T0);
    const completed = sent.filter((message) => message.subject.includes("Backup completed"));
    expect(completed).toHaveLength(1);
    expect(completed[0]!.to).toEqual([RECIPIENT]);
    expect(completed[0]!.text).toContain("2026-11-28T02-00-00Z_abcdef12");
  });
});
