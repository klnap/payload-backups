import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Payload } from "payload";
import { reportIncident } from "../src/notifications/send.js";
import { PENDING_RETRY_MS } from "../src/notifications/state.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

const CHILD = join(import.meta.dir, "support", "notify-child.ts");
const NAMESPACE = "dedup/prod";
const T0 = Date.parse("2026-11-28T02:00:00Z");
const HOUR = 60 * 60 * 1000;
const OPEN_SUBJECT = "[payload-backups] Backup failed (dedup/prod)";
const RECOVERY_SUBJECT = "[payload-backups] Backup service recovered: Backup failed (dedup/prod)";

/** Email subjects appended to the mailbox file, one JSON line per send attempt. */
const sentSubjects = (mailbox: string): string[] =>
  existsSync(mailbox)
    ? readFileSync(mailbox, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { subject: string }).subject)
    : [];

/** In-process stub Payload with the same mailbox contract as the child process. */
const stubPayload = (mailbox: string): Payload =>
  ({
    logger: { error: () => undefined },
    findGlobal: async () => ({ recipients: [{ email: "ops@example.test" }] }),
    updateGlobal: async () => undefined,
    sendEmail: async (message: { subject: string; to: string[] }) => {
      appendFileSync(mailbox, `${JSON.stringify({ subject: message.subject, to: message.to })}\n`);
    },
  }) as unknown as Payload;

const runChild = (args: string[]) =>
  Bun.spawn([process.execPath, CHILD, ...args], { stdout: "pipe", stderr: "pipe" });

/** Waits until a child has reached its hang point, then kills it with SIGKILL. */
const killAt = async (proc: ReturnType<typeof runChild>, marker: string) => {
  for (let i = 0; i < 1000 && !existsSync(marker); i++) await Bun.sleep(10);
  expect(existsSync(marker)).toBe(true);
  proc.kill("SIGKILL");
  await proc.exited;
};

describe("incident dedup across processes", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-dedup-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("two processes reporting one incident 50 times each send exactly one open email", async () => {
    const root = join(dir, "storm");
    const mailbox = join(dir, "storm.mailbox");
    const procs = [0, 1].map((n) =>
      runChild([root, NAMESPACE, "report", "50", String(T0), "none", mailbox, join(dir, `m${n}`)]),
    );
    for (const proc of procs) expect(await proc.exited).toBe(0);
    expect(sentSubjects(mailbox).filter((s) => s === OPEN_SUBJECT)).toHaveLength(1);
  });

  test("two processes resolving the open incident 50 times each send exactly one recovery", async () => {
    const root = join(dir, "storm");
    const mailbox = join(dir, "storm.mailbox");
    const procs = [0, 1].map((n) =>
      runChild([
        root,
        NAMESPACE,
        "resolve",
        "50",
        String(T0 + HOUR),
        "none",
        mailbox,
        join(dir, `r${n}`),
      ]),
    );
    for (const proc of procs) expect(await proc.exited).toBe(0);
    const subjects = sentSubjects(mailbox);
    expect(subjects.filter((s) => s === RECOVERY_SUBJECT)).toHaveLength(1);
    expect(subjects).toHaveLength(2);
  });

  test("SIGKILL between the state write and the send: no email yet, and the next observation sends it once", async () => {
    const root = join(dir, "kill-before-send");
    const mailbox = join(dir, "kill-before-send.mailbox");
    const marker = join(dir, "kill-before-send.marker");
    const proc = runChild([
      root,
      NAMESPACE,
      "report",
      "1",
      String(T0),
      "settings",
      mailbox,
      marker,
    ]);
    await killAt(proc, marker);

    expect(sentSubjects(mailbox)).toHaveLength(0);
    const storage = createFilesystemStorage(root, "dedup/prod");
    const versions: string[] = [];
    for await (const object of storage.list(`${NAMESPACE}/notifications/backup-failed/`)) {
      versions.push(object.key);
    }
    expect(versions).toHaveLength(1);

    const payload = stubPayload(mailbox);
    // Inside the retry window a holder may still be sending, so nothing is sent.
    await reportIncident(payload, storage, NAMESPACE, "backup-failed", "pg_dump failed", T0 + 1);
    expect(sentSubjects(mailbox)).toHaveLength(0);
    // After the window the pending open email is sent, and the record is settled.
    await reportIncident(
      payload,
      storage,
      NAMESPACE,
      "backup-failed",
      "pg_dump failed",
      T0 + PENDING_RETRY_MS,
    );
    expect(sentSubjects(mailbox)).toEqual([OPEN_SUBJECT]);
    await reportIncident(
      payload,
      storage,
      NAMESPACE,
      "backup-failed",
      "again",
      T0 + PENDING_RETRY_MS + 1,
    );
    expect(sentSubjects(mailbox)).toEqual([OPEN_SUBJECT]);
  });

  test("at-least-once window: SIGKILL between a successful send and the state confirmation sends the email again", async () => {
    const root = join(dir, "kill-after-send");
    const mailbox = join(dir, "kill-after-send.mailbox");
    const marker = join(dir, "kill-after-send.marker");
    const proc = runChild([root, NAMESPACE, "report", "1", String(T0), "send", mailbox, marker]);
    await killAt(proc, marker);
    expect(sentSubjects(mailbox)).toEqual([OPEN_SUBJECT]);

    const storage = createFilesystemStorage(root, "dedup/prod");
    await reportIncident(
      stubPayload(mailbox),
      storage,
      NAMESPACE,
      "backup-failed",
      "pg_dump failed",
      T0 + PENDING_RETRY_MS,
    );
    // Delivery is at-least-once: the first send already happened, so the retry is a duplicate.
    expect(sentSubjects(mailbox)).toEqual([OPEN_SUBJECT, OPEN_SUBJECT]);
  });
});
