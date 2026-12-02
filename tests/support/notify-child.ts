/**
 * Child process for notification tests. Runs real notification calls against filesystem storage and a
 * stub Payload. Arguments: storage root, namespace, mode, count, instant, hang point, mailbox file,
 * and hang marker file. Each email is appended to the mailbox before the send returns.
 *
 * Hang points model a SIGKILL window: "settings" stops after the pending record is written and before
 * the send; "send" stops after the email is recorded as sent and before the settle record. The marker
 * file tells the parent the child has reached the point.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import type { Payload } from "payload";
import { reportIncident, resolveIncident } from "../../src/notifications/send.js";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";

const [root, namespace, mode, countArg, atArg, hang, mailbox, marker] = process.argv.slice(2) as [
  string,
  string,
  "report" | "resolve",
  string,
  string,
  string,
  string,
  string,
];

const settings = { recipients: [{ email: "ops@example.test" }] };
const stallForever = async () => {
  writeFileSync(marker, "reached");
  // An interval keeps the process alive until the parent kills it.
  setInterval(() => undefined, 1_000);
  await new Promise(() => undefined);
};

const payload = {
  logger: { error: () => undefined },
  findGlobal: async () => {
    if (hang === "settings") await stallForever();
    return settings;
  },
  updateGlobal: async () => undefined,
  sendEmail: async (message: { subject: string; to: string[] }) => {
    appendFileSync(mailbox, `${JSON.stringify({ subject: message.subject, to: message.to })}\n`);
    if (hang === "send") await stallForever();
  },
} as unknown as Payload;

const storage = createFilesystemStorage(root, namespace);
const at = Number(atArg);
const count = Number(countArg);
for (let i = 0; i < count; i++) {
  if (mode === "report") {
    await reportIncident(payload, storage, namespace, "backup-failed", "pg_dump failed", at);
  } else {
    await resolveIncident(payload, storage, namespace, "backup-failed", "fixed", at);
  }
}
process.stdout.write("done\n");
