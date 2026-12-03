import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  libpqEnvironment,
  postgresSourceFromPayloadAdapter,
  restorePostgres,
} from "../src/adapters/database/postgres.js";
import {
  createSnapshot,
  listSnapshots,
  pinSnapshot,
  pruneSnapshots,
  restoreSnapshot,
  type SnapshotContext,
  SnapshotError,
  verifySnapshot,
} from "../src/core/snapshots.js";
import { localBackupExecutor } from "../src/core/executor.js";
import { runBackupWithProviders } from "../src/core/configuration.js";
import { defineBackupTriggerProvider } from "../src/core/scheduler.js";
import { verifySnapshotRestore } from "../src/index.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;

const psql = (url: string, sql: string) =>
  run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql], {
    env: { ...process.env, ...libpqEnvironment(url) },
  });

const withDatabase = (url: string, name: string) => {
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
};

/** Creates a disposable database, returns its URL, and registers cleanup. */
const createDatabase = async (name: string): Promise<string> => {
  await psql(ADMIN_URL!, `drop database if exists "${name}" with (force)`);
  await psql(ADMIN_URL!, `create database "${name}"`);
  return withDatabase(ADMIN_URL!, name);
};

/** A Payload-like schema: serial and uuid IDs, sequences, FKs, versions, JSON, a trigger, and a non-public schema. */
const FIXTURE_SQL = `
  create table users (id serial primary key, email text unique not null, roles jsonb not null default '[]');
  create table posts (
    id uuid primary key default gen_random_uuid(),
    title text not null,
    author_id integer references users(id),
    _status text default 'draft',
    updated_at timestamptz not null default now()
  );
  create index posts_author_idx on posts(author_id);
  create table posts_locales (id serial primary key, _parent_id uuid references posts(id) on delete cascade, _locale text not null, title text);
  create table _posts_v (id serial primary key, parent_id uuid references posts(id), version jsonb not null);
  create table payload_jobs (id serial primary key, task_slug text not null, input jsonb);
  create or replace function touch_updated() returns trigger language plpgsql as $$
    begin new.updated_at = now(); return new; end $$;
  create trigger posts_touch before update on posts for each row execute function touch_updated();
  create schema app_private;
  create table app_private.secrets (k text primary key, v text);
  insert into users (email, roles) values ('a@example.test', '["admin"]'), ('b@example.test', '[]');
  insert into posts (id, title, author_id) values ('00000000-0000-4000-8000-000000000001', 'Hello', 1);
  insert into posts_locales (_parent_id, _locale, title) values ('00000000-0000-4000-8000-000000000001', 'pl', 'Witaj');
  insert into _posts_v (parent_id, version) values ('00000000-0000-4000-8000-000000000001', '{"title":"v1"}');
  insert into payload_jobs (task_slug, input) values ('schedulePublish', '{"doc":"x"}');
  insert into app_private.secrets values ('k', 'v');
`;

const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);

suite("PostgreSQL vertical slice (real database)", () => {
  let workDir: string;
  let storageRoot: string;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), "pb-int-"));
    storageRoot = join(workDir, "storage");
  });

  afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const ctxFor = (overrides: Partial<SnapshotContext> = {}): SnapshotContext => ({
    storage: createFilesystemStorage(storageRoot, "test/production"),

    ...overrides,
  });

  test("backup reads the configured server even when PGHOSTADDR points elsewhere", async () => {
    if (!ADMIN_URL) throw new Error("Missing test PostgreSQL URL.");
    const suffix = randomUUID().replaceAll("-", "");
    const database = `pb_src_libpq_${suffix}`;
    const targetDatabase = `pb_dst_libpq_${suffix}`;
    const sourceUrl = await createDatabase(database);
    const otherHost = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_OTHER_HOST;
    const otherAdmin = new URL(ADMIN_URL);
    let otherCreated = false;

    try {
      const target = await createDatabase(targetDatabase);
      await psql(
        sourceUrl,
        "create table origin (marker text); insert into origin values ('source')",
      );
      if (otherHost) {
        otherAdmin.hostname = otherHost;
        await psql(otherAdmin.href, `create database "${database}"`);
        otherCreated = true;
        await psql(
          withDatabase(otherAdmin.href, database),
          "create table origin (marker text); insert into origin values ('other')",
        );
      }

      const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "rt/libpq-environment") });
      const previousAddress = process.env.PGHOSTADDR;
      process.env.PGHOSTADDR = otherHost ?? "invalid-numeric-address";
      const manifest = await createSnapshot(ctx, { connectionString: sourceUrl }).finally(() => {
        if (previousAddress === undefined) delete process.env.PGHOSTADDR;
        else process.env.PGHOSTADDR = previousAddress;
      });

      await restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target });
      expect((await psql(target, "select marker from origin")).stdout.trim()).toBe("source");
    } finally {
      await psql(ADMIN_URL, `drop database if exists "${database}"`);
      await psql(ADMIN_URL, `drop database if exists "${targetDatabase}"`);
      if (otherCreated) await psql(otherAdmin.href, `drop database "${database}"`);
    }
  });

  test("backup, list, verify, and restore into an empty database reproduce data and sequences", async () => {
    const sourceUrl = await createDatabase("pb_src_roundtrip");
    await psql(sourceUrl, FIXTURE_SQL);
    const target = await createDatabase("pb_dst_roundtrip");

    const manifest = await createSnapshot(
      { ...ctxFor(), storage: createFilesystemStorage(storageRoot, "rt/prod") },
      { connectionString: sourceUrl },
    );
    expect(manifest.engine).toBe("postgres");
    expect(manifest.artifact.size).toBeGreaterThan(0);

    const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "rt/prod") });
    const { completed, incomplete } = await listSnapshots(ctx);
    expect(completed.map((r) => r.manifest.snapshotId)).toEqual([manifest.snapshotId]);
    expect(incomplete).toEqual([]);

    expect((await verifySnapshot(ctx, manifest.snapshotId)).artifact.sha256).toBe(
      manifest.artifact.sha256,
    );
    await restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target });

    const rows = await psql(
      target,
      "select (select count(*) from users) || '|' || (select count(*) from posts) || '|' || " +
        "(select count(*) from posts_locales) || '|' || (select count(*) from _posts_v) || '|' || " +
        "(select count(*) from payload_jobs) || '|' || (select count(*) from app_private.secrets) || '|' || " +
        "(select title from posts_locales where _locale='pl') || '|' || " +
        "(select count(*) from pg_trigger where tgname='posts_touch') || '|' || " +
        "(select count(*) from pg_indexes where indexname='posts_author_idx')",
    );
    expect(rows.stdout.trim()).toBe("2|1|1|1|1|1|Witaj|1|1");

    const sequence = await psql(target, "select nextval(pg_get_serial_sequence('users', 'id'))");
    expect(Number(sequence.stdout.trim())).toBe(3);
    const fk = await psql(
      target,
      "select count(*) from information_schema.table_constraints where constraint_type='FOREIGN KEY' and table_name='posts'",
    );
    expect(fk.stdout.trim()).toBe("1");
  });

  test("a verification restore uses a disposable database and runs application checks", async () => {
    if (!ADMIN_URL) throw new Error("Missing test PostgreSQL URL.");
    const source = await createDatabase("pb_src_restore_verify");
    await psql(source, FIXTURE_SQL);
    await psql(source, "create extension pg_trgm");
    const ctx = ctxFor({
      storage: createFilesystemStorage(storageRoot, "rt/restore-verification"),
    });
    const manifest = await createSnapshot(ctx, { connectionString: source });
    const server = { connectionString: ADMIN_URL };

    await expect(verifySnapshotRestore(ctx, manifest.snapshotId, { server })).resolves.toEqual({
      snapshotId: manifest.snapshotId,
      level: "restore-verified",
    });

    const restoredDatabases: string[] = [];
    const result = await verifySnapshotRestore(ctx, manifest.snapshotId, {
      server,
      async checkApplication({ connectionString }) {
        const name = new URL(connectionString).pathname.slice(1);
        expect(name).toMatch(/^pb_verify_[a-f0-9]{32}$/);
        restoredDatabases.push(name);
        const { stdout } = await psql(
          connectionString,
          "select posts.title, users.email, posts_locales.title, _posts_v.version->>'title' " +
            "from posts join users on author_id = users.id " +
            "join posts_locales on posts_locales._parent_id = posts.id " +
            "join _posts_v on _posts_v.parent_id = posts.id",
        );
        expect(stdout.trim()).toBe("Hello|a@example.test|Witaj|v1");
        expect((await psql(connectionString, "select nextval('users_id_seq')")).stdout.trim()).toBe(
          "3",
        );
        expect(
          (await psql(connectionString, "select similarity('same', 'same')")).stdout.trim(),
        ).toBe("1");
      },
    });
    expect(result).toEqual({ snapshotId: manifest.snapshotId, level: "application-verified" });
    const rejected = new Error("Application check failed");
    await expect(
      verifySnapshotRestore(ctx, manifest.snapshotId, {
        server,
        async checkApplication({ connectionString }) {
          restoredDatabases.push(new URL(connectionString).pathname.slice(1));
          throw rejected;
        },
      }),
    ).rejects.toBe(rejected);
    expect(new Set(restoredDatabases).size).toBe(2);
    const { stdout } = await psql(
      ADMIN_URL,
      "select datname from pg_database where starts_with(datname, 'pb_verify_')",
    );
    for (const name of restoredDatabases) expect(stdout).not.toContain(name);
  });

  test("a blocked pg_dump excludes a concurrent backup and an interrupted dump can retry", async () => {
    if (!ADMIN_URL) throw new Error("Missing test PostgreSQL URL.");
    const database = `pb_dump_interrupt_${randomUUID().replaceAll("-", "")}`;
    const source = await createDatabase(database);
    const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "rt/interrupted-dump") });
    const connection = { connectionString: source };

    try {
      await psql(source, "create table items (name text); insert into items values ('example')");
      const blocker = spawn("psql", ["--no-password", "-qtAX", "-v", "ON_ERROR_STOP=1"], {
        env: { ...process.env, ...libpqEnvironment(source) },
        stdio: ["pipe", "pipe", "inherit"],
      });
      const exited = once(blocker, "close");
      try {
        const locked = once(blocker.stdout, "data").then(([chunk]) => String(chunk).trim());
        blocker.stdin.write("begin; lock table items in access exclusive mode; select 'locked';\n");
        expect(await Promise.race([locked, exited.then(() => "exited")])).toBe("locked");

        const result = createSnapshot(ctx, connection).catch((error: unknown) => error);
        const deadline = Date.now() + 5_000;
        const blockedDump =
          "from pg_stat_activity where datname = current_database() " +
          "and application_name = 'pg_dump' and wait_event_type = 'Lock'";
        let blocked = false;
        while (Date.now() < deadline && !blocked) {
          const { stdout } = await psql(source, `select exists (select 1 ${blockedDump})`);
          blocked = stdout.trim() === "t";
          if (!blocked) await Bun.sleep(25);
        }
        expect(blocked).toBe(true);
        await expect(createSnapshot(ctx, connection)).rejects.toMatchObject({ code: "busy" });
        const { stdout } = await psql(source, `select pg_terminate_backend(pid) ${blockedDump}`);
        expect(stdout.trim()).toBe("t");
        expect(await result).toMatchObject({
          code: "tool-failed",
          message: expect.stringMatching(/^pg_dump failed/),
        });
        expect(await listSnapshots(ctx)).toMatchObject({ completed: [], incomplete: [] });
      } finally {
        blocker.stdin.end();
        await exited;
      }

      const saved = await createSnapshot(ctx, connection);
      expect(
        (await listSnapshots(ctx)).completed.map(({ manifest }) => manifest.snapshotId),
      ).toEqual([saved.snapshotId]);
    } finally {
      await psql(ADMIN_URL, `drop database "${database}" with (force)`);
    }
  });

  test("a missing coordination state refuses listing when an uncommitted artifact exists", async () => {
    const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "partial/prod") });
    const partial = join(workDir, "partial.dump");
    await writeFile(partial, "not really a dump");
    await ctx.storage.put(
      "partial/prod/snapshots/2026-01-01T00-00-00Z_deadbeef/database.dump",
      partial,
      {
        overwrite: false,
      },
    );
    await expect(listSnapshots(ctx)).rejects.toMatchObject({ code: "missing-state" });
    await expect(
      ctx.storage.stat("partial/prod/snapshots/2026-01-01T00-00-00Z_deadbeef/database.dump"),
    ).resolves.toMatchObject({ size: Buffer.byteLength("not really a dump") });
  });

  test("a corrupted artifact fails verification and restore", async () => {
    const sourceUrl = await createDatabase("pb_src_corrupt");
    await psql(sourceUrl, FIXTURE_SQL);
    const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "corrupt/prod") });
    const manifest = await createSnapshot(ctx, { connectionString: sourceUrl });

    const artifactPath = join(storageRoot, ...manifest.artifact.key.split("/"));
    const bytes = await readFile(artifactPath);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    await writeFile(artifactPath, bytes);

    await expect(verifySnapshot(ctx, manifest.snapshotId)).rejects.toMatchObject({
      code: "artifact-mismatch",
    });
    const target = await createDatabase("pb_dst_corrupt");
    await expect(
      restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target }),
    ).rejects.toBeInstanceOf(SnapshotError);
  });

  test("restore refuses a target database that already has user tables", async () => {
    const sourceUrl = await createDatabase("pb_src_nonempty");
    await psql(sourceUrl, FIXTURE_SQL);
    const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "nonempty/prod") });
    const manifest = await createSnapshot(ctx, { connectionString: sourceUrl });
    const target = await createDatabase("pb_dst_nonempty");
    await psql(target, "create table existing (id int)");

    await expect(
      restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target }),
    ).rejects.toMatchObject({ code: "restore-target-not-empty" });
    // Retain the adapter's last-moment guard if the target changes after the core preflight.
    await expect(
      restorePostgres({ connectionString: target }, "unused.dump"),
    ).rejects.toMatchObject({
      name: "PostgresBackupError",
      code: "target-not-empty",
    });
  });

  test("restore refuses an empty target with a connected client and succeeds after disconnect", async () => {
    const source = await createDatabase("pb_src_restore_connected");
    const target = await createDatabase("pb_dst_restore_connected");
    await psql(source, "create table restored (marker text); insert into restored values ('ok')");
    const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "rt/restore-connected") });
    const manifest = await createSnapshot(ctx, { connectionString: source });
    const client = spawn("psql", ["--no-password", "-qtAX", "-v", "ON_ERROR_STOP=1"], {
      env: { ...process.env, ...libpqEnvironment(target) },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const exited = once(client, "close");
    try {
      const connected = once(client.stdout, "data").then(([chunk]) => String(chunk).trim());
      client.stdin.write("select 'connected';\n");
      expect(await Promise.race([connected, exited.then(() => "exited")])).toBe("connected");
      await expect(
        restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target }),
      ).rejects.toMatchObject({ code: "target-in-use" });
    } finally {
      client.stdin.end();
      await exited;
    }

    await restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target });
    expect((await psql(target, "select marker from restored")).stdout.trim()).toBe("ok");
  });

  test("restore treats connection-string punctuation in database names literally", async () => {
    const source = await createDatabase("pb_src_restore_literal");
    const target = await createDatabase("pb_restore='literal");
    await psql(source, "create table restored (marker text); insert into restored values ('ok')");
    const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "rt/restore-literal") });
    const manifest = await createSnapshot(ctx, { connectionString: source });
    await restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target });
    expect((await psql(target, "select marker from restored")).stdout.trim()).toBe("ok");
  });

  test("restore refuses a target with non-table user objects before reading the archive", async () => {
    const sourceUrl = await createDatabase("pb_src_non_table");
    await psql(sourceUrl, "create table source_data (id integer)");
    const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "non-table/prod") });
    const manifest = await createSnapshot(ctx, { connectionString: sourceUrl });
    const target = await createDatabase("pb_dst_non_table");
    await psql(
      target,
      "create view existing_view as select 1 as value; " +
        "create function existing_function() returns integer language sql as 'select 1'; " +
        "create schema existing_empty_schema; " +
        "create function existing_event_handler() returns event_trigger language plpgsql as " +
        "$$begin null; end$$; " +
        "create event trigger existing_event on ddl_command_start execute function existing_event_handler()",
    );

    await expect(
      restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target }),
    ).rejects.toMatchObject({ code: "restore-target-not-empty" });
  });

  test("restore refuses database-level objects even when they are outside a schema", async () => {
    const sourceUrl = await createDatabase("pb_src_database_object");
    await psql(sourceUrl, "create table source_data (id integer)");
    const ctx = ctxFor({ storage: createFilesystemStorage(storageRoot, "database-object/prod") });
    const manifest = await createSnapshot(ctx, { connectionString: sourceUrl });
    const target = await createDatabase("pb_dst_database_object");
    await psql(target, "select lo_create(0)");

    await expect(
      restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target }),
    ).rejects.toMatchObject({ code: "restore-target-not-empty" });
  });

  test("retention prunes expired snapshots, keeps pinned ones, and never prunes the newest three", async () => {
    const sourceUrl = await createDatabase("pb_src_retention");
    await psql(sourceUrl, "create table t (id int)");
    const ctx = ctxFor({
      retention: { daily: 1, weekly: 0, monthly: 0 },
      storage: createFilesystemStorage(storageRoot, "retain/prod"),
    });
    const first = (await createSnapshot(ctx, { connectionString: sourceUrl })).snapshotId;
    await pinSnapshot(ctx, first);
    const ids = [first];
    for (let i = 0; i < 4; i++) {
      ids.push((await createSnapshot(ctx, { connectionString: sourceUrl })).snapshotId);
    }
    // Same UTC day, daily:1, floor of 3. Survivors: the pinned oldest plus the three newest.
    const survivors = (await listSnapshots(ctx)).completed.map((r) => r.manifest.snapshotId);
    expect(survivors).toHaveLength(4);
    expect(survivors).toContain(first);
    expect(survivors).toEqual(expect.arrayContaining(ids.slice(-3)));
    expect(survivors.filter((id) => id !== first)).toHaveLength(3);
    expect(await pruneSnapshots(ctx)).toEqual([]);
  });

  test("headless provider execution applies its configured zero-retention policy", async () => {
    const sourceUrl = await createDatabase("pb_src_headless_retention");
    await psql(sourceUrl, "create table retained_data (id serial primary key, value text)");
    await psql(sourceUrl, "insert into retained_data (value) values ('verified')");
    const storage = createFilesystemStorage(
      join(workDir, "headless-retention"),
      "headless/retention",
    );
    const trigger = defineBackupTriggerProvider({
      name: "integration-trigger",
      capabilities: [],
      generate: () => ({ configuration: "", instructions: [] }),
    });
    for (let i = 0; i < 5; i++) {
      const result = await runBackupWithProviders(
        {
          trigger,
          executor: localBackupExecutor(),
          storage,
          retention: { daily: 0, weekly: 0, monthly: 0 },
        },
        { connectionString: sourceUrl },
        { requestId: `headless-retention-${i}`, trigger: "manual" },
      );
      expect(result.state).toBe("completed");
    }
    const retained = await listSnapshots({ storage });
    expect(retained.completed).toHaveLength(3);
    const restored = await createDatabase("pb_dst_headless_retention");
    await restoreSnapshot({ storage }, retained.completed[0]!.manifest.snapshotId, {
      connectionString: restored,
    });
    expect(
      (await psql(restored, "select value from retained_data order by id")).stdout.trim(),
    ).toBe("verified");
  });

  test("capacity: an over-budget backup fails closed and leaves committed snapshots intact", async () => {
    const sourceUrl = await createDatabase("pb_src_capacity");
    await psql(sourceUrl, FIXTURE_SQL);
    const storage = createFilesystemStorage(join(workDir, "cap-storage"), "cap/prod");
    const base = { storage };
    const first = await createSnapshot(base, { connectionString: sourceUrl });
    const used = (await listSnapshots(base)).completed[0]?.storedBytes ?? 0;

    await expect(
      createSnapshot({ ...base, maxBytes: used }, { connectionString: sourceUrl }),
    ).rejects.toMatchObject({ code: "capacity-exceeded" });

    const { completed } = await listSnapshots(base);
    expect(completed.map((r) => r.manifest.snapshotId)).toEqual([first.snapshotId]);
  });

  test("source database connection string comes from the Payload adapter when present", () => {
    expect(
      postgresSourceFromPayloadAdapter({
        poolOptions: { connectionString: "postgres://u:p@h/db" },
      }),
    ).toEqual({
      connectionString: "postgres://u:p@h/db",
    });
    expect(postgresSourceFromPayloadAdapter({ poolOptions: {} })).toBeUndefined();
  });
});
