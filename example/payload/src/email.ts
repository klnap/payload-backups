import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EmailAdapter } from "payload";

/** Keeps local password-reset messages out of terminal logs and avoids sending mail externally. */
export const localEmailOutbox = (): EmailAdapter<void> =>
  () => ({
    name: "playground-file-outbox",
    defaultFromAddress: "admin@example.local",
    defaultFromName: "Payload Backups Playground",
    async sendEmail(message) {
      const directory = resolve(process.cwd(), "data/email-outbox");
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, `${Date.now()}-${randomUUID()}.json`),
        JSON.stringify({ createdAt: new Date().toISOString(), ...message }, null, 2),
        { mode: 0o600 },
      );
    },
  });
