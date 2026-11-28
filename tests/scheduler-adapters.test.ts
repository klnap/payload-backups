import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cloudflareBackupScheduler } from "../src/cloudflare/client.js";
import type { BackupSchedulerAdapter } from "../src/core/scheduler.js";
import { defineBackupScheduler } from "../src/scheduler/define.js";
import { handleBackupDispatch } from "../src/scheduler/dispatch.js";
import {
  BACKUP_JOB_QUEUE,
  payloadBackupSchedule,
  payloadBackupScheduler,
} from "../src/scheduler/payload.js";
import { signRequest, verifyRequest } from "../src/scheduler/signing.js";

const SECRET = "adapter-test-secret-of-32-bytes-min!";
const OTHER = "another-secret-that-is-32-bytes-long!";
const KEY = "site-a@2026-11-28T12:10:00.000Z";

const dispatchRequest = async (body: string, secret = SECRET, method = "POST") => {
  const headers = await signRequest({
    secret,
    method,
    target: "/api/payload-backups/dispatch",
    body,
  });
  return new Request("https://payload.example.com/api/payload-backups/dispatch", {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: method === "POST" ? body : undefined,
  });
};

const occurrenceBody = JSON.stringify({
  key: KEY,
  namespace: "site-a",
  scheduledFor: "2026-11-28T12:10:00.000Z",
});

describe("defineBackupScheduler", () => {
  const valid: BackupSchedulerAdapter = {
    name: "custom",
    kind: "custom",
    syncSchedule: async () => {},
    health: async () => ({ status: "unknown" }),
  };

  test("returns a valid adapter unchanged", () => {
    expect(defineBackupScheduler(valid)).toBe(valid);
  });

  test("rejects an empty name, an unknown kind and missing functions", () => {
    expect(() => defineBackupScheduler({ ...valid, name: "  " })).toThrow(/name/);
    expect(() => defineBackupScheduler({ ...valid, kind: "lambda" as "custom" })).toThrow(/kind/);
    expect(() =>
      defineBackupScheduler({
        ...valid,
        syncSchedule: undefined as unknown as () => Promise<void>,
      }),
    ).toThrow(/syncSchedule/);
    expect(() =>
      defineBackupScheduler({ ...valid, health: "no" as unknown as () => Promise<never> }),
    ).toThrow(/health/);
    expect(() => defineBackupScheduler(null as unknown as BackupSchedulerAdapter)).toThrow(
      TypeError,
    );
  });
});

describe("payloadBackupScheduler", () => {
  test("declares native schedule entries on the dedicated queue", () => {
    expect(BACKUP_JOB_QUEUE).toBe("payload-backups");
    expect(payloadBackupSchedule("0 2 * * *")).toEqual([
      { cron: "0 2 * * *", queue: "payload-backups" },
    ]);
    expect(() => payloadBackupSchedule("0 0 2 * * *")).toThrow();
  });

  test("validates sync input and reports unknown health", async () => {
    const adapter = payloadBackupScheduler();
    expect(adapter.kind).toBe("payload-jobs");
    await adapter.syncSchedule({ cron: "0 2 * * *", namespace: "site-a" });
    await expect(adapter.syncSchedule({ cron: "bad", namespace: "site-a" })).rejects.toThrow();
    await expect(
      adapter.syncSchedule({ cron: "0 2 * * *", namespace: "Site A" }),
    ).rejects.toThrow();
    expect(await adapter.health()).toEqual({ status: "unknown" });
  });
});

describe("handleBackupDispatch (Payload-side boundary)", () => {
  const accepted = async (): Promise<"accepted"> => "accepted";

  test("202 for a new occurrence, 200 for a duplicate", async () => {
    const first = await handleBackupDispatch(await dispatchRequest(occurrenceBody), {
      secret: SECRET,
      accept: accepted,
    });
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ key: KEY });

    const duplicate = await handleBackupDispatch(await dispatchRequest(occurrenceBody), {
      secret: SECRET,
      accept: async () => "duplicate",
    });
    expect(duplicate.status).toBe(200);
  });

  test("401 for unsigned, wrong-secret and tampered requests; the lifecycle is not called", async () => {
    let calls = 0;
    const accept = async () => {
      calls++;
      return "accepted" as const;
    };
    const unsigned = new Request("https://payload.example.com/api/payload-backups/dispatch", {
      method: "POST",
      body: occurrenceBody,
    });
    expect((await handleBackupDispatch(unsigned, { secret: SECRET, accept })).status).toBe(401);
    expect(
      (
        await handleBackupDispatch(await dispatchRequest(occurrenceBody, OTHER), {
          secret: SECRET,
          accept,
        })
      ).status,
    ).toBe(401);
    const tampered = await dispatchRequest(occurrenceBody);
    const tamperedRequest = new Request(tampered.url, {
      method: "POST",
      headers: tampered.headers,
      body: occurrenceBody.replace("site-a", "site-b"),
    });
    expect((await handleBackupDispatch(tamperedRequest, { secret: SECRET, accept })).status).toBe(
      401,
    );
    expect(calls).toBe(0);
  });

  test("400 when the key does not match the namespace and instant", async () => {
    const body = JSON.stringify({
      key: "other@2026-11-28T12:10:00.000Z",
      namespace: "site-a",
      scheduledFor: "2026-11-28T12:10:00.000Z",
    });
    const response = await handleBackupDispatch(await dispatchRequest(body), {
      secret: SECRET,
      accept: async () => "accepted",
    });
    expect(response.status).toBe(400);
  });

  test("405 for non-POST methods", async () => {
    const response = await handleBackupDispatch(await dispatchRequest("", SECRET, "GET"), {
      secret: SECRET,
      accept: accepted,
    });
    expect(response.status).toBe(405);
  });
});

describe("cloudflareBackupScheduler", () => {
  test("refuses short secrets, plain http for remote hosts, and a path in workerUrl", () => {
    expect(() =>
      cloudflareBackupScheduler({ workerUrl: "https://w.example.com", secret: "short" }),
    ).toThrow(/32 bytes/);
    expect(() =>
      cloudflareBackupScheduler({ workerUrl: "http://w.example.com", secret: SECRET }),
    ).toThrow(/https/);
    expect(() =>
      cloudflareBackupScheduler({ workerUrl: "https://w.example.com/backups", secret: SECRET }),
    ).toThrow(/origin/);
    expect(() =>
      cloudflareBackupScheduler({ workerUrl: "http://127.0.0.1:8787", secret: SECRET }),
    ).not.toThrow();
  });

  describe("against a fake Worker (plain HTTP, Bun)", () => {
    const received: { method: string; path: string; verdict: string }[] = [];
    let server: ReturnType<typeof Bun.serve>;
    let origin: string;
    let healthStatus = 200;

    beforeAll(() => {
      server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const url = new URL(request.url);
          const body = await request.text();
          const verdict = await verifyRequest({
            secret: SECRET,
            method: request.method,
            target: `${url.pathname}${url.search}`,
            body,
            headers: request.headers,
          });
          received.push({ method: request.method, path: url.pathname, verdict });
          if (verdict !== "ok") {
            return new Response("{}", { status: 401 });
          }
          if (url.pathname === "/sync") {
            return Response.json({ status: "synced" });
          }
          return new Response(
            JSON.stringify({
              status: "healthy",
              skippedCount: 2,
              nextRunAt: "2026-11-28T12:10:00.000Z",
            }),
            { status: healthStatus, headers: { "content-type": "application/json" } },
          );
        },
      });
      origin = `http://127.0.0.1:${server.port}`;
    });

    afterAll(() => {
      server.stop(true);
    });

    test("syncSchedule sends a signed sync request the Worker accepts", async () => {
      const adapter = cloudflareBackupScheduler({ workerUrl: origin, secret: SECRET });
      await adapter.syncSchedule({ cron: "10 * * * *", namespace: "site-a" });
      expect(received.at(-1)).toEqual({ method: "POST", path: "/sync", verdict: "ok" });
    });

    test("syncSchedule throws when the Worker rejects the signature", async () => {
      const adapter = cloudflareBackupScheduler({ workerUrl: origin, secret: OTHER });
      await expect(
        adapter.syncSchedule({ cron: "10 * * * *", namespace: "site-a" }),
      ).rejects.toThrow(/HTTP 401/);
    });

    test("health passes through the Worker's report, including skippedCount", async () => {
      const adapter = cloudflareBackupScheduler({ workerUrl: origin, secret: SECRET });
      const health = await adapter.health();
      expect(health.status).toBe("healthy");
      expect(health.nextRunAt).toBe("2026-11-28T12:10:00.000Z");
      expect((health as { skippedCount?: number }).skippedCount).toBe(2);
    });

    test("health reports unavailable with a category when the Worker answers an error", async () => {
      healthStatus = 503;
      const adapter = cloudflareBackupScheduler({ workerUrl: origin, secret: SECRET });
      const health = await adapter.health();
      expect(health.status).toBe("unavailable");
      expect(health.lastError?.category).toBe("http-503");
      expect(health.nextRunAt).toBeUndefined();
      healthStatus = 200;
    });

    test("health reports unavailable and never a nextRunAt when unreachable", async () => {
      const adapter = cloudflareBackupScheduler({
        workerUrl: "http://127.0.0.1:9",
        secret: SECRET,
      });
      const health = await adapter.health();
      expect(health.status).toBe("unavailable");
      expect(health.lastError?.category).toBe("unreachable");
      expect(health.nextRunAt).toBeUndefined();
    });
  });
});
