import { assertCron, assertUtcProcess, resolveBackupsOptions } from "../src/plugin/options.js";
import { libpqEnvironment } from "../src/adapters/database/postgres.js";
import type { BackupDatabaseAdapter } from "../src/core/database.js";
import { githubActionsBackupExecutor } from "../src/executor/github-actions.js";
import { describe, expect, test } from "bun:test";
import type { Config, Payload, PayloadRequest } from "payload";
import { backups } from "../src/plugin/backups.js";
import { assertAllowed, resolveDatabaseSource } from "../src/plugin/operations.js";
import { BACKUP_QUEUE, BACKUP_TASK_SLUG } from "../src/plugin/options.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

const processIsUtc = (): boolean => {
  try {
    assertUtcProcess();
    return true;
  } catch {
    return false;
  }
};
const storage = createFilesystemStorage("/tmp/payload-backups-plugin-unit", "acme/production");
const req = { t: undefined } as unknown as PayloadRequest;
const baseConfig = { secret: "x" } as unknown as Config;
const options = { storage };

describe("backups() plugin config", () => {
  test("merges its task without replacing host tasks or jobs settings", () => {
    const hostTask = { slug: "host-task", handler: () => ({ output: {} }) };
    const config = backups(options)({
      ...baseConfig,
      jobs: { deleteJobOnComplete: false, tasks: [hostTask] },
    } as Config) as Config;
    expect(config.jobs?.deleteJobOnComplete).toBe(false);
    expect(config.jobs?.tasks?.map((t) => t.slug)).toEqual(["host-task", BACKUP_TASK_SLUG]);
  });

  test("registers no backup Admin UI, routes, or globals", () => {
    const admin = {
      components: {
        afterNavLinks: ["host/navigation"],
        views: { dashboard: { Component: "host/dashboard" } },
      },
    };
    const global = { slug: "host-global", fields: [] };
    const input = {
      ...baseConfig,
      admin,
      endpoints: [{ path: "/host", method: "get", handler: () => new Response() }],
      globals: [global],
    } as unknown as Config;
    const result = backups(options)(input) as Config;
    expect(result.admin).toBe(admin);
    expect(result.endpoints?.map((endpoint) => endpoint.path)).toEqual(["/host"]);
    expect(result.globals).toEqual([global]);
  });

  test("returns the config unchanged when disabled", () => {
    const input = { ...baseConfig } as Config;
    expect(backups({ enabled: false })(input)).toBe(input);
  });

  test("requires storage when enabled", () => {
    expect(() => backups({} as never)(baseConfig)).toThrow(/storage is required/);
  });

  test("validates the storage provider namespace", () => {
    expect(() => backups({ storage: { ...storage, namespace: "Bad Name" } })(baseConfig)).toThrow(
      /Invalid namespace/,
    );
    expect(() =>
      backups({ storage: { ...storage, namespace: undefined } as never })(baseConfig),
    ).toThrow(/namespace/i);
  });

  test("normalizes partial retention settings and rejects unknown policy fields", () => {
    expect(
      resolveBackupsOptions({ ...options, retention: { weekly: 0 } }, baseConfig).retention,
    ).toEqual({ daily: 14, weekly: 0, monthly: 6 });
    expect(
      resolveBackupsOptions(
        { ...options, retention: { daily: 0, weekly: 0, monthly: 0 } },
        baseConfig,
      ).retention,
    ).toEqual({ daily: 0, weekly: 0, monthly: 0 });
    expect(() =>
      resolveBackupsOptions(
        { ...options, retention: { daily: 1, yearly: 2 } as never },
        baseConfig,
      ),
    ).toThrow(/Unknown retention option/);
  });

  test("custom database adapters require an explicit source and are retained in resolved options", () => {
    const adapter: BackupDatabaseAdapter = {
      engine: "customdb",
      consistency: "provider-export",
      dump: async () => ({
        engine: "customdb",
        format: "custom-v1",
        consistency: "provider-export",
        serverVersion: "1",
        toolVersion: "1",
      }),
      verifyArchive: async () => undefined,
      restore: async () => undefined,
      isEmpty: async () => true,
    };
    expect(() => backups({ ...options, databaseAdapter: adapter })(baseConfig)).toThrow(
      /database.connectionString is required/,
    );

    const config = backups({
      ...options,
      databaseAdapter: adapter,
      database: { connectionString: "customdb://synthetic/source" },
    })(baseConfig) as Config;
    expect(config.custom).toBeDefined();
    expect(
      (
        (config.custom as Record<string, unknown>).payloadBackups as {
          databaseAdapter?: BackupDatabaseAdapter;
        }
      ).databaseAdapter,
    ).toBe(adapter);
  });

  test("first-party remote executors reject database engines they do not implement", () => {
    const adapter = {
      engine: "customdb",
      consistency: "provider-export",
      dump: async () => ({
        engine: "customdb",
        format: "custom-v1",
        consistency: "provider-export",
        serverVersion: "1",
        toolVersion: "1",
      }),
      verifyArchive: async () => undefined,
      restore: async () => undefined,
      isEmpty: async () => true,
    } satisfies BackupDatabaseAdapter;
    expect(() =>
      backups({
        ...options,
        databaseAdapter: adapter,
        database: { connectionString: "customdb://synthetic/source" },
        executor: githubActionsBackupExecutor({
          owner: "acme",
          repository: "cms",
          workflow: "backup.yml",
          ref: "main",
          token: "ghp_testtoken",
        }),
      })(baseConfig),
    ).toThrow(/does not support the customdb database adapter/);
  });

  test("rejects the removed Cloudflare Worker schedule source at runtime", () => {
    expect(() =>
      resolveBackupsOptions(
        { ...options, scheduleSource: "cloudflare-worker" as never },
        baseConfig,
      ),
    ).toThrow(/scheduleSource must be/);
  });

  test("rejects a schedule without a scheduler and a non five-field cron", () => {
    const schedule = { cron: "0 2 * * *" };
    expect(() => backups({ ...options, schedule })(baseConfig)).toThrow(/jobs.autoRun/);
    const withAutorun = { ...baseConfig, jobs: { autoRun: [] } } as unknown as Config;
    expect(() => backups({ ...options, schedule: { cron: "0 0 2 * * *" } })(withAutorun)).toThrow(
      /must have five fields/,
    );
    // Scheduling requires a UTC process; the scheduled-config assertion runs only where that holds.
    if (processIsUtc()) {
      const scheduled = backups({ ...options, schedule })(withAutorun) as Config;
      const task = scheduled.jobs?.tasks?.find((t) => t.slug === BACKUP_TASK_SLUG);
      expect(task?.schedule?.[0]?.queue).toBe(BACKUP_QUEUE);
    }
  });

  test("scheduling is refused unless the process timezone is UTC", () => {
    expect(() => assertUtcProcess("Europe/Warsaw")).toThrow(/TZ=UTC/);
    expect(() => assertUtcProcess("UTC")).not.toThrow();
    expect(() => assertUtcProcess("Etc/UTC")).not.toThrow();
  });

  test("cron fields are checked against their ranges and reversed ranges are rejected", () => {
    for (const bad of [
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 8",
      "5-1 * * * *",
      "*/0 * * * *",
      "JAN * * * *",
    ]) {
      expect(() => assertCron(bad)).toThrow(/payload-backups/);
    }
    for (const good of ["0 2 * * *", "*/15 0-23 1,15 * 0-7", "0 0 29 2 *"]) {
      expect(() => assertCron(good)).not.toThrow();
    }
  });

  test("PostgreSQL connection URLs reject routing overrides and accept explicit TLS files", () => {
    expect(() => libpqEnvironment("postgres://u:p@h:5432/d?host=/var/run/pg")).toThrow(
      /parameter "host"/,
    );
    expect(() => libpqEnvironment("postgres://u:p@h:5432/d?port=9999")).toThrow(/parameter "port"/);
    expect(libpqEnvironment("postgres://u:p@h:5432/d?sslmode=require").PGSSLMODE).toBe("require");
    expect(
      libpqEnvironment(
        "postgres://u:p@h:5432/d?sslmode=verify-full&channel_binding=require" +
          "&sslrootcert=%2Ftls%2Fca.pem&sslcert=%2Ftls%2Fclient.pem&sslkey=%2Ftls%2Fclient.key" +
          "&sslcrl=%2Ftls%2Froot.crl&sslcrldir=%2Ftls%2Fcrls&passfile=%2Fsecrets%2Fpgpass",
      ),
    ).toMatchObject({
      PGSSLMODE: "verify-full",
      PGCHANNELBINDING: "require",
      PGSSLROOTCERT: "/tls/ca.pem",
      PGSSLCERT: "/tls/client.pem",
      PGSSLKEY: "/tls/client.key",
      PGSSLCRL: "/tls/root.crl",
      PGSSLCRLDIR: "/tls/crls",
      PGPASSFILE: "/secrets/pgpass",
    });
  });

  test("refuses a host task with the same slug", () => {
    const config = {
      ...baseConfig,
      jobs: { tasks: [{ slug: BACKUP_TASK_SLUG, handler: () => ({ output: {} }) }] },
    } as unknown as Config;
    expect(() => backups(options)(config)).toThrow(/already exists/);
  });
});

describe("access matrix", () => {
  test("denies when no function is configured", async () => {
    await expect(assertAllowed(req, undefined)).rejects.toThrow();
  });

  test("denial is Payload's Forbidden (403) error, preserved by the lazy import", async () => {
    const { Forbidden } = await import("payload");
    const error = await assertAllowed(req, () => false).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Forbidden);
    expect((error as { status: number }).status).toBe(403);
  });

  test("grants only a strict true", async () => {
    await expect(assertAllowed(req, () => true)).resolves.toBeUndefined();
    for (const value of [false, undefined, null, 1, "true", {}] as unknown[]) {
      await expect(assertAllowed(req, (() => value) as never)).rejects.toThrow();
    }
  });

  test("fails closed when the access function throws or rejects", async () => {
    await expect(
      assertAllowed(req, () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow();
    await expect(
      assertAllowed(req, async () => Promise.reject(new Error("boom"))),
    ).rejects.toThrow();
  });

  test("passes the request to the access function", async () => {
    let seen: unknown;
    await assertAllowed(req, ({ req: r }) => {
      seen = r;
      return true;
    });
    expect(seen).toBe(req);
  });
});

describe("database discovery", () => {
  const payloadWith = (connectionString?: string) =>
    ({
      db: connectionString ? { poolOptions: { connectionString } } : {},
    }) as unknown as Payload;

  test("uses the adapter connection string when present", () => {
    expect(
      resolveDatabaseSource(payloadWith("postgres://u:p@localhost:5432/c_app"), undefined),
    ).toEqual({ connectionString: "postgres://u:p@localhost:5432/c_app" });
  });

  test("an override must name the adapter database", () => {
    expect(() =>
      resolveDatabaseSource(payloadWith("postgres://u:p@localhost:5432/c_app"), {
        connectionString: "postgres://u:p@localhost:5432/c_other",
      }),
    ).toThrow(/points to localhost:5432\/c_other, but Payload uses localhost:5432\/c_app/);
  });

  test("without an adapter connection string, the override is required", () => {
    expect(() => resolveDatabaseSource(payloadWith(), undefined)).toThrow(
      /does not expose a connection string/,
    );
    expect(
      resolveDatabaseSource(payloadWith(), { connectionString: "postgres://u:p@h:5432/c_app" }),
    ).toEqual({ connectionString: "postgres://u:p@h:5432/c_app" });
  });

  test("error messages never contain the password", () => {
    try {
      resolveDatabaseSource(payloadWith("postgres://u:hunter2@localhost:5432/c_app"), {
        connectionString: "postgres://u:hunter2@localhost:5432/c_other",
      });
      throw new Error("expected a mismatch error");
    } catch (error) {
      expect(String(error)).not.toContain("hunter2");
    }
  });
});
