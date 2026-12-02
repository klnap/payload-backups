import { backups } from "@klnap/payload-backups";
import { postgresAdapter } from "@payloadcms/db-postgres";
import { lexicalEditor } from "@payloadcms/richtext-lexical";
import { buildConfig, type PayloadRequest } from "payload";
import { resolve } from "node:path";
import { Authors } from "./collections/Authors";
import { Entries } from "./collections/Entries";
import { Media } from "./collections/Media";
import { Projects } from "./collections/Projects";
import { Users } from "./collections/Users";
import { localEmailOutbox } from "./email";
import { localBackupStorage } from "./storage";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl)
  throw new Error(
    "DATABASE_URL is required. Start the local PostgreSQL service with bun run db:up.",
  );
const isAdmin = ({ req }: { req: PayloadRequest }) =>
  (req.user as { role?: string } | null)?.role === "admin";
const localData = resolve(process.cwd(), "data");

export default buildConfig({
  secret: process.env.PAYLOAD_SECRET ?? "",
  db: postgresAdapter({ pool: { connectionString: databaseUrl } }),
  email: localEmailOutbox(),
  editor: lexicalEditor(),
  admin: {
    user: Users.slug,
    importMap: { baseDir: resolve(process.cwd(), "src/app/(payload)/admin") },
  },
  collections: [Users, Authors, Media, Projects, Entries],
  plugins: [
    backups({
      storage: localBackupStorage(
        process.env.BACKUP_STORAGE_DIR ?? resolve(localData, "backups"),
        "local/playground",
      ),
      encryption:
        process.env.AGE_RECIPIENT && !process.env.AGE_RECIPIENT.startsWith("replace-")
          ? { recipients: [process.env.AGE_RECIPIENT] }
          : undefined,
      access: { manage: isAdmin, download: isAdmin },
    }),
  ],
  jobs: { autoRun: [{ cron: "* * * * *", queue: "payload-backups", limit: 10 }] },
  typescript: { outputFile: resolve(process.cwd(), "src/payload-types.ts") },
});
