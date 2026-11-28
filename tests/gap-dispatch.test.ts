import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { getPayload, type Payload, type PayloadRequest } from "payload";
import { listSnapshots } from "../src/core/snapshots.js";
import { backups } from "../src/plugin/backups.js";
import { BACKUP_QUEUE, BACKUP_TASK_SLUG } from "../src/plugin/options.js";
import { DISPATCH_PATH, occurrenceKey } from "../src/scheduler/protocol.js";
import { signRequest } from "../src/scheduler/signing.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { buildTestConfig } from "./payload/app/config.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

/**
 * Gap 2: the Cloudflare Worker dispatches each scheduled occurrence to a signed Payload route. The route
 * authenticates the request, queues one job per occurrence, and answers 202 once, then 200 for a duplicate.
 */
const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const SECRET = "gap-dispatch-test-secret-0123456789abcdef";
const NS = "test/dispatch";
const SCHEDULED_FOR = "2026-11-28T02:00:00.000Z";
const suite = suiteWith(
  missingPrerequisites(["pg_dump", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);

suite("signed scheduler dispatch queues one occurrence on the Payload route", () => {
  const suffix = randomBytes(4).toString("hex");
  const databaseName = `h_gap_dispatch_${suffix}`;
  let payload: Payload;
  let workDir: string;
  let handler: (req: PayloadRequest) => Promise<Response>;

  const admin = (sql: string) =>
    run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, ADMIN_URL ?? ""]);

  /** Sends one dispatch through the registered endpoint, in process. */
  const dispatch = async (options: { signed: boolean; nowMs?: number }): Promise<Response> => {
    const occurrence = {
      key: occurrenceKey(NS, Date.parse(SCHEDULED_FOR)),
      namespace: NS,
      scheduledFor: SCHEDULED_FOR,
    };
    const body = JSON.stringify(occurrence);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (options.signed) {
      Object.assign(
        headers,
        await signRequest({
          secret: SECRET,
          method: "POST",
          target: DISPATCH_PATH,
          body,
          nowMs: options.nowMs,
        }),
      );
    }
    const request = Object.assign(
      new Request(`http://localhost${DISPATCH_PATH}`, { method: "POST", headers, body }),
      { payload },
    );
    return handler(request as unknown as PayloadRequest);
  };

  const queuedJobs = async (): Promise<number> => {
    const found = await payload.find({
      collection: "payload-jobs" as never,
      overrideAccess: true,
      pagination: false,
      where: { taskSlug: { equals: BACKUP_TASK_SLUG } } as never,
    });
    return found.totalDocs;
  };

  beforeAll(async () => {
    await admin(`drop database if exists "${databaseName}" with (force)`);
    await admin(`create database "${databaseName}"`);
    const url = new URL(ADMIN_URL ?? "");
    url.pathname = `/${databaseName}`;
    workDir = await mkdtemp(join(tmpdir(), "payload-backups-dispatch-"));
    payload = await getPayload({
      config: buildTestConfig({
        connectionString: url.toString(),
        plugins: [
          backups({
            storage: createFilesystemStorage(join(workDir, "storage")),
            namespace: NS,
            scheduler: { secret: SECRET },
          }),
        ],
      }),
      key: `dispatch-${suffix}`,
    });
    const endpoint = payload.config.endpoints.find(
      (item) => item.path === "/payload-backups/dispatch",
    );
    if (!endpoint) throw new Error("dispatch endpoint is not registered");
    handler = endpoint.handler as (req: PayloadRequest) => Promise<Response>;
  });

  afterAll(async () => {
    if (!ADMIN_URL) return;
    await payload?.destroy();
    (
      payload?.db as unknown as { pool?: { on(event: "error", listener: () => void): unknown } }
    )?.pool?.on("error", () => undefined);
    await admin(`drop database if exists "${databaseName}" with (force)`);
    await rm(workDir, { recursive: true, force: true });
  });

  test("the route is registered at the documented path", () => {
    expect(DISPATCH_PATH).toBe("/api/payload-backups/dispatch");
    expect(payload.config.endpoints.map((item) => item.path)).toContain(
      "/payload-backups/dispatch",
    );
  });

  test("an unsigned request is refused with 401 and queues nothing", async () => {
    const response = await dispatch({ signed: false });
    expect(response.status).toBe(401);
    expect(await queuedJobs()).toBe(0);
  });

  test("a signature older than the window is refused with 401", async () => {
    const response = await dispatch({ signed: true, nowMs: Date.now() - 10 * 60 * 1000 });
    expect(response.status).toBe(401);
    expect(await queuedJobs()).toBe(0);
  });

  test("a signed occurrence is accepted with 202, and its duplicate gets 200 without a second job", async () => {
    const first = await dispatch({ signed: true });
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ key: occurrenceKey(NS, Date.parse(SCHEDULED_FOR)) });
    expect(await queuedJobs()).toBe(1);
    // The same instant maps to the Payload schedule key, so a schedule run and a dispatch cannot both run it.
    const queued = await payload.find({
      collection: "payload-jobs" as never,
      overrideAccess: true,
      pagination: false,
      where: { taskSlug: { equals: BACKUP_TASK_SLUG } } as never,
    });
    const input = (queued.docs[0] as unknown as { input: { occurrenceKey: string } }).input;
    expect(input.occurrenceKey).toBe(`schedule:${new Date(SCHEDULED_FOR).toISOString()}`);

    const duplicate = await dispatch({ signed: true });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({
      key: occurrenceKey(NS, Date.parse(SCHEDULED_FOR)),
      duplicate: true,
    });
    expect(await queuedJobs()).toBe(1);
  });

  test("the queued job runs through the occurrence claim: one snapshot, and later deliveries stay duplicates", async () => {
    await payload.jobs.run({ queue: BACKUP_QUEUE });
    expect(
      (
        await listSnapshots({
          storage: createFilesystemStorage(join(workDir, "storage")),
          namespace: NS,
        })
      ).completed,
    ).toHaveLength(1);

    const later = await dispatch({ signed: true });
    expect(later.status).toBe(200);
    expect(
      (
        await listSnapshots({
          storage: createFilesystemStorage(join(workDir, "storage")),
          namespace: NS,
        })
      ).completed,
    ).toHaveLength(1);
  });
});
