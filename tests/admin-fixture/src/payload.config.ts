import { backups } from "@klnap/payload-backups";
import { postgresAdapter } from "@payloadcms/db-postgres";
import { buildConfig, type PayloadRequest } from "payload";
import { fixtureStorage } from "./storage";
import { spyEmail } from "./spy-email";

const hasRole =
  (role: string) =>
  ({ req }: { req: PayloadRequest }) =>
    (req.user as { roles?: string[] } | null)?.roles?.includes(role) === true;

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required for the admin fixture.");

export default buildConfig({
  secret: process.env.PAYLOAD_SECRET ?? "fixture-secret-do-not-use-in-production",
  db: postgresAdapter({ pool: { connectionString: databaseUrl } }),
  email: spyEmail(),
  collections: [
    {
      slug: "users",
      auth: true,
      access: { read: () => true },
      fields: [{ name: "roles", type: "json", defaultValue: ["editor"] }],
    },
  ],
  plugins: [
    backups({
      storage: fixtureStorage(
        process.env.BACKUP_DIR ?? "/tmp/payload-backups-fixture",
        "fixture/admin",
      ),
      access: { manage: hasRole("admin"), download: hasRole("admin") },
    }),
  ],
  // Processes queued backup jobs. The Admin view reports the run, so the browser test waits for it.
  jobs: { autoRun: [{ cron: "* * * * *", queue: "payload-backups", limit: 10 }] },
  typescript: { autoGenerate: false },
});
