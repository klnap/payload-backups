import { appendFileSync } from "node:fs";
import type { EmailAdapter } from "payload";

/** Records every message as one JSON line in MAIL_LOG. Nothing is sent over the network. */
export const spyEmail = (): EmailAdapter => () => ({
  name: "spy",
  defaultFromAddress: "backups@example.test",
  defaultFromName: "Backups",
  sendEmail: async (message) => {
    const file = process.env.MAIL_LOG;
    if (file) appendFileSync(file, `${JSON.stringify(message)}\n`);
  },
});
