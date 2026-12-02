import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createLocalReq, getPayload, type Payload, type PayloadRequest } from "payload";
import { libpqEnvironment } from "../../src/adapters/database/postgres.js";
import { listSnapshots, restoreSnapshot, verifySnapshot } from "../../src/core/snapshots.js";
import { verifySnapshotRestore } from "../../src/index.js";
import { backups } from "../../src/plugin/backups.js";
import { listBackups, queueBackup } from "../../src/plugin/operations.js";
import { BACKUP_QUEUE, BACKUP_TASK_SLUG } from "../../src/plugin/options.js";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";
import { missingPrerequisites, suiteWith } from "../support/prerequisites.js";
import { buildTestConfig } from "./app/config.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const NAMESPACE = "test/app";
const PASSWORD = "correct-horse-battery-1";

const psql = async (url: string, sql: string): Promise<string> => {
  const { stdout } = await run(
    "psql",
    ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql],
    {
      env: { ...process.env, ...libpqEnvironment(url) },
    },
  );
  return stdout.trim();
};

const withDatabase = (url: string, name: string) => {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
};

const isAdmin = ({ req }: { req: PayloadRequest }) =>
  (req.user as { roles?: string[] } | null | undefined)?.roles?.includes("admin") === true;

/** Every comparison made by the restore check, recorded for the report. */
const comparisons: string[] = [];
const compareEqual = (label: string, expected: unknown, actual: unknown) => {
  expect(actual).toEqual(expected);
  comparisons.push(label);
};

const readState = async (payload: Payload) => {
  const all = { overrideAccess: true, pagination: false, sort: "id" } as const;
  return {
    users: (await payload.find({ collection: "users", depth: 0, ...all })).docs,
    authors: (await payload.find({ collection: "authors", depth: 0, ...all })).docs,
    posts: (
      await payload.find({ collection: "posts", depth: 1, draft: true, locale: "all", ...all })
    ).docs,
    postVersions: (
      await payload.findVersions({
        collection: "posts",
        depth: 0,
        locale: "all",
        overrideAccess: true,
        pagination: false,
        sort: "id",
      })
    ).docs,
    notes: (await payload.find({ collection: "notes", depth: 0, ...all })).docs,
    siteSettings: await payload.findGlobal({
      slug: "site-settings",
      locale: "all",
      overrideAccess: true,
    }),
  };
};

const SCHEMA_SQL =
  "select table_name || '.' || column_name || ':' || data_type || ':' || is_nullable " +
  "from information_schema.columns where table_schema = 'public' order by 1";

const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);

suite("Payload 3.94.2 application: backup, restore, and reopen", () => {
  const suffix = randomBytes(4).toString("hex");
  const sourceName = `c_app_${suffix}`;
  const restoreName = `c_restore_${suffix}`;
  let workDir: string;
  let storage: ReturnType<typeof createFilesystemStorage>;
  let source: Payload;
  let restored: Payload;
  let admin: Awaited<ReturnType<Payload["create"]>>;
  let editor: Awaited<ReturnType<Payload["create"]>>;
  let sourceUrl: string;
  let restoreUrl: string;
  let manualSnapshotId: string;

  const accessPlugin = () =>
    backups({
      storage: { ...storage, namespace: NAMESPACE },
      retention: { daily: 0, weekly: 0, monthly: 0 },

      access: { manage: isAdmin, download: isAdmin },
    });

  const requestAs = (payload: Payload, user?: typeof admin) =>
    user
      ? createLocalReq({ user: { ...user, collection: "users" } }, payload)
      : createLocalReq({}, payload);

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), "pb-app-"));
    storage = createFilesystemStorage(join(workDir, "storage"), NAMESPACE);
    await psql(ADMIN_URL!, `drop database if exists "${sourceName}" with (force)`);
    await psql(ADMIN_URL!, `create database "${sourceName}"`);
    sourceUrl = withDatabase(ADMIN_URL!, sourceName);

    source = await getPayload({
      config: buildTestConfig({ connectionString: sourceUrl, plugins: [accessPlugin()] }),
      key: "source",
    });

    admin = await source.create({
      collection: "users",
      data: { email: "admin@example.test", password: PASSWORD, roles: ["admin"] },
    });
    editor = await source.create({
      collection: "users",
      data: { email: "editor@example.test", password: PASSWORD, roles: ["editor"] },
    });
    const ada = await source.create({ collection: "authors", data: { name: "Ada" } });
    const published = await source.create({
      collection: "posts",
      data: {
        title: "Published",
        summary: "EN summary",
        author: ada.id,
        tags: [{ label: "news" }, { label: "tech" }],
        content: [
          { blockType: "quote", text: "Quote EN" },
          { blockType: "image", alt: "Logo" },
        ],
      },
    });
    await source.update({
      collection: "posts",
      id: published.id,
      locale: "pl",
      data: { summary: "PL summary" },
    });
    await source.update({
      collection: "posts",
      id: published.id,
      draft: true,
      data: { title: "Published v2" },
    });
    await source.create({ collection: "posts", draft: true, data: { title: "Draft only" } });
    await source.updateGlobal({
      slug: "site-settings",
      data: { siteName: "Site EN" },
    });
    await source.updateGlobal({
      slug: "site-settings",
      locale: "pl",
      data: { siteName: "Strona PL" },
    });
    await source.create({ collection: "notes", data: { body: "plugin-managed note" } });
  });

  afterAll(async () => {
    // Payload's destroy() leaves the pg pool open. Ending it first avoids FATAL errors when the
    // databases are dropped below.
    for (const instance of [restored, source]) {
      await (instance?.db as { pool?: { end(): Promise<void> } } | undefined)?.pool?.end();
      await instance?.destroy();
    }
    if (ADMIN_URL) {
      await psql(ADMIN_URL, `drop database if exists "${restoreName}" with (force)`);
      await psql(ADMIN_URL, `drop database if exists "${sourceName}" with (force)`);
    }
    await rm(workDir, { recursive: true, force: true });
  });

  test("queueing requires access.manage and denies unauthenticated or non-admin requests", async () => {
    for (const user of [undefined, editor]) {
      const req = await requestAs(source, user);
      await expect(queueBackup(source, { req })).rejects.toMatchObject({ status: 403 });
    }
    const jobs = await source.find({ collection: "payload-jobs", overrideAccess: true, limit: 0 });
    expect(jobs.totalDocs).toBe(0);
  });

  test("manual run goes through the payload-backups queue and commits a verified snapshot", async () => {
    const adminReq = await requestAs(source, admin);
    const { jobId } = await queueBackup(source, { req: adminReq });

    const job = await source.findByID({
      collection: "payload-jobs",
      id: jobId,
      overrideAccess: true,
    });
    expect(job.queue).toBe(BACKUP_QUEUE);
    expect(job.taskSlug).toBe(BACKUP_TASK_SLUG);

    await source.jobs.run({ queue: BACKUP_QUEUE, overrideAccess: true });
    // Payload deletes a completed job by default, so an empty queue means the job finished without error.
    const pending = await source.find({
      collection: "payload-jobs",
      overrideAccess: true,
      limit: 0,
    });
    expect(pending.totalDocs).toBe(0);

    const listed = await listBackups(source, { req: adminReq });
    manualSnapshotId = listed[0]?.manifest.snapshotId ?? "";
    expect(listed).toHaveLength(1);
    const verified = await verifySnapshot(
      { storage: { ...storage, namespace: NAMESPACE } },
      manualSnapshotId,
    );
    expect(verified.snapshotId).toBe(manualSnapshotId);
  });

  test("a duplicate delivery of one occurrence creates no second snapshot", async () => {
    const input = { occurrenceKey: "schedule:2026-11-28T02:00:00.000Z", trigger: "schedule" };
    const first = await source.jobs.queue({
      input,
      queue: BACKUP_QUEUE,
      task: BACKUP_TASK_SLUG,
      overrideAccess: true,
    });
    const second = await source.jobs.queue({
      input,
      queue: BACKUP_QUEUE,
      task: BACKUP_TASK_SLUG,
      overrideAccess: true,
    });

    await source.jobs.run({ queue: BACKUP_QUEUE, overrideAccess: true });
    const pending = await source.find({
      collection: "payload-jobs",
      overrideAccess: true,
      limit: 0,
    });
    expect(pending.totalDocs).toBe(0);
    const { completed } = await listSnapshots({ storage: { ...storage, namespace: NAMESPACE } });
    expect(completed).toHaveLength(2);
    expect(first.id).not.toBe(second.id);
  });

  test("restore into an empty database, then compare every recorded query with the source", async () => {
    await psql(ADMIN_URL!, `create database "${restoreName}"`);
    restoreUrl = withDatabase(ADMIN_URL!, restoreName);
    await restoreSnapshot({ storage: { ...storage, namespace: NAMESPACE } }, manualSnapshotId, {
      connectionString: restoreUrl,
    });

    restored = await getPayload({
      config: buildTestConfig({
        connectionString: restoreUrl,
        plugins: [accessPlugin()],
        push: false,
      }),
      key: "restored",
    });

    const before = await readState(source);
    const after = await readState(restored);
    compareEqual("users (auth documents, hashes, sessions)", before.users, after.users);
    compareEqual("authors (relationship target)", before.authors, after.authors);
    compareEqual(
      "posts (drafts, relationships, localized, arrays, blocks)",
      before.posts,
      after.posts,
    );
    compareEqual("posts versions", before.postVersions, after.postVersions);
    compareEqual("notes (plugin-managed collection)", before.notes, after.notes);
    compareEqual("site-settings global (localized)", before.siteSettings, after.siteSettings);

    const post = (
      await restored.find({
        collection: "posts",
        where: { title: { equals: "Published v2" } },
        locale: "all",
        draft: true,
        overrideAccess: true,
      })
    ).docs[0];
    expect(post?.summary).toEqual({ en: "EN summary", pl: "PL summary" });
    comparisons.push("localized summary values en/pl");
    expect(post?.content).toEqual(before.posts.find((p) => p.id === post?.id)?.content);
    comparisons.push("blocks content equals source");

    const login = await restored.login({
      collection: "users",
      data: { email: "admin@example.test", password: PASSWORD },
    });
    expect(login.user?.roles).toEqual(["admin"]);
    comparisons.push("auth login with the source password succeeds");
    expect(comparisons).toHaveLength(9);
  });

  test("a verification restore opens a real Payload instance and compares restored state", async () => {
    if (!ADMIN_URL) throw new Error("Missing test PostgreSQL URL.");
    const result = await verifySnapshotRestore(
      { storage: { ...storage, namespace: NAMESPACE } },
      manualSnapshotId,
      {
        server: { connectionString: ADMIN_URL },
        async checkApplication({ connectionString }) {
          const verification = await getPayload({
            config: buildTestConfig({ connectionString, plugins: [accessPlugin()], push: false }),
            key: `verification:${suffix}`,
          });
          try {
            expect(await readState(verification)).toEqual(await readState(source));
          } finally {
            await (verification.db as { pool?: { end(): Promise<void> } }).pool?.end();
            await verification.destroy();
          }
        },
      },
    );
    expect(result).toEqual({ snapshotId: manualSnapshotId, level: "application-verified" });
  });

  test("restored schema matches the source and the Local API can write", async () => {
    const sourceSchema = await psql(sourceUrl, SCHEMA_SQL);
    const restoredSchema = await psql(restoreUrl, SCHEMA_SQL);
    compareEqual("public schema columns", sourceSchema.split("\n"), restoredSchema.split("\n"));
    const migrations = await psql(
      restoreUrl,
      "select to_regclass('public.payload_migrations') is not null",
    );
    expect(migrations).toBe(
      await psql(sourceUrl, "select to_regclass('public.payload_migrations') is not null"),
    );
    comparisons.push("payload_migrations presence matches (push mode, absent on both)");

    const written = await restored.create({
      collection: "posts",
      data: { title: "Written after restore", tags: [{ label: "restore" }] },
    });
    const readBack = await restored.findByID({
      collection: "posts",
      id: written.id,
      overrideAccess: true,
    });
    expect(readBack.title).toBe("Written after restore");
    comparisons.push("restored instance creates and reads a new post");

    const listing = await listSnapshots({ storage: { ...storage, namespace: NAMESPACE } });
    expect(listing.completed.length).toBeGreaterThan(0);
    expect(comparisons).toHaveLength(12);
  });

  test("Payload plugin applies its configured retention policy to completed backup jobs", async () => {
    const adminReq = await requestAs(source, admin);
    for (let i = 0; i < 3; i++) {
      await queueBackup(source, { req: adminReq });
      await source.jobs.run({ queue: BACKUP_QUEUE, overrideAccess: true });
    }
    const retained = await listSnapshots({ storage: { ...storage, namespace: NAMESPACE } });
    expect(retained.completed).toHaveLength(3);
    expect(retained.completed.map((record) => record.manifest.snapshotId)).not.toContain(
      manualSnapshotId,
    );
  });
});
