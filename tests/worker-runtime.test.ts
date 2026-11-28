/**
 * Runs the reference Worker in Wrangler's local runtime (workerd) with real alarms and the
 * scheduled trigger. Node runs this file, not Bun: Wrangler's dev server returns 503 under Bun.
 * The Payload dispatch endpoint is a plain HTTP fake (boundary test), not the Payload lifecycle.
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_startWorker } from "wrangler";
import { signRequest, verifyRequest } from "../src/scheduler/signing.js";

const SECRET = "worker-runtime-test-secret-0123456789abcdef";
const DISPATCH_PATH = "/api/payload-backups/dispatch";
const configPath = fileURLToPath(new URL("../workers/backups/wrangler.jsonc", import.meta.url));

type Received = { key: string; scheduledFor: string; verdict: string; status: number };

const received: Received[] = [];
/** Status codes for the next dispatches, consumed in order. Default: 202 first time, 200 after. */
const queuedStatuses: number[] = [];
const acceptedKeys = new Set<string>();

const readBody = async (request: AsyncIterable<Buffer>): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate: () => boolean, timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the Worker.");
    }
    await sleep(250);
  }
};

const fakePayload: Server = createServer(async (request, response) => {
  const body = await readBody(request);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  const verdict = await verifyRequest({
    secret: SECRET,
    method: request.method ?? "",
    target: request.url ?? "",
    body,
    headers,
  });
  if (verdict !== "ok") {
    response.writeHead(401).end();
    return;
  }

  const { key, scheduledFor } = JSON.parse(body) as { key: string; scheduledFor: string };
  const status = queuedStatuses.shift() ?? (acceptedKeys.has(key) ? 200 : 202);
  if (status === 202 || status === 200) {
    acceptedKeys.add(key);
  }
  received.push({ key, scheduledFor, verdict, status });
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ key }));
});

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;
let workerUrl: URL;

const call = async (method: string, path: string, body?: unknown, secret = SECRET) => {
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = await signRequest({ secret, method, target: path, body: text });
  return fetch(new URL(path, workerUrl), {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: method === "GET" ? undefined : text,
  });
};

type Health = {
  status: string;
  lastDispatchAt?: string;
  lastError?: { category: string; at: string };
  nextRunAt?: string;
  skippedCount: number;
  retry?: { attempts: number; nextAttemptAt: string };
};

const health = async (): Promise<Health> =>
  (await call("GET", "/health")).json() as Promise<Health>;

before(async () => {
  fakePayload.listen(0, "127.0.0.1");
  await new Promise((resolve) => fakePayload.once("listening", resolve));
  const { port } = fakePayload.address() as AddressInfo;

  worker = await unstable_startWorker({
    config: configPath,
    bindings: {
      BACKUP_SCHEDULER_SECRET: { type: "secret_text", value: SECRET },
      BACKUP_DISPATCH_URL: {
        type: "plain_text",
        value: `http://127.0.0.1:${port}${DISPATCH_PATH}`,
      },
    },
    dev: { persist: false, server: { port: 0 }, inspector: false, logLevel: "error" },
  });
  await worker.ready;
  workerUrl = await worker.url;
});

after(async () => {
  await worker?.dispose();
  await new Promise((resolve) => fakePayload.close(resolve));
});

describe("reference Worker in Wrangler local runtime", () => {
  it("rejects unsigned, mismatched, tampered and stale requests with 401", async () => {
    const unsigned = await fetch(new URL("/health", workerUrl));
    assert.equal(unsigned.status, 401);
    assert.equal(((await unsigned.json()) as { reason: string }).reason, "unsigned");

    const wrongSecret = await call(
      "GET",
      "/health",
      undefined,
      "another-secret-of-at-least-32-bytes!!",
    );
    assert.equal(wrongSecret.status, 401);

    const signedForOtherPath = await signRequest({
      secret: SECRET,
      method: "GET",
      target: "/other",
      body: "",
    });
    const mismatchedPath = await fetch(new URL("/health", workerUrl), {
      headers: signedForOtherPath,
    });
    assert.equal(mismatchedPath.status, 401);

    const body = JSON.stringify({ cron: "* * * * *", namespace: "site-a" });
    const signed = await signRequest({ secret: SECRET, method: "POST", target: "/sync", body });
    const tampered = await fetch(new URL("/sync", workerUrl), {
      method: "POST",
      headers: { ...signed, "content-type": "application/json" },
      body: body.replace("site-a", "site-b"),
    });
    assert.equal(tampered.status, 401);

    const stale = await signRequest({
      secret: SECRET,
      method: "GET",
      target: "/health",
      body: "",
      nowMs: Date.now() - 600_000,
    });
    const staleResponse = await fetch(new URL("/health", workerUrl), { headers: stale });
    assert.equal(staleResponse.status, 401);
    assert.equal(((await staleResponse.json()) as { reason: string }).reason, "stale");
  });

  it("reports unknown before sync and rejects invalid sync input", async () => {
    const initial = await health();
    assert.equal(initial.status, "unknown");
    assert.equal(initial.nextRunAt, undefined);

    const badCron = await call("POST", "/sync", { cron: "0 0 * * * *", namespace: "site-a" });
    assert.equal(badCron.status, 400);
    const badNamespace = await call("POST", "/sync", { cron: "* * * * *", namespace: "Site A" });
    assert.equal(badNamespace.status, 400);
    assert.equal((await health()).status, "unknown");
  });

  it("sync is idempotent and sets an alarm for the next UTC minute", async () => {
    const startedAt = Date.now();
    const body = { cron: "* * * * *", namespace: "site-a" };
    assert.equal((await call("POST", "/sync", body)).status, 200);
    const first = await health();
    assert.equal((await call("POST", "/sync", body)).status, 200);
    const second = await health();

    assert.equal(first.status, "healthy");
    assert.ok(first.nextRunAt, "nextRunAt is reported for a valid alarm");
    const nextRunMs = Date.parse(first.nextRunAt);
    assert.equal(nextRunMs % 60_000, 0);
    assert.ok(nextRunMs > startedAt && nextRunMs - startedAt <= 60_000);
    assert.equal(second.nextRunAt, first.nextRunAt);
  });

  it("alarm fires, dispatches a signed occurrence, and Payload accepts it", {
    timeout: 150_000,
  }, async () => {
    await waitFor(() => received.length >= 1, 90_000);
    const [first] = received;
    assert.equal(first?.verdict, "ok");
    assert.equal(first?.status, 202);
    assert.match(first?.key ?? "", /^site-a@\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
    assert.equal(first?.key, `site-a@${first?.scheduledFor}`);

    const report = await health();
    assert.equal(report.status, "healthy");
    assert.ok(report.lastDispatchAt, "lastDispatchAt is set after an accepted dispatch");
    assert.ok(report.nextRunAt && Date.parse(report.nextRunAt) > Date.parse(report.lastDispatchAt));
  });

  it("treats a 200 duplicate response as success", { timeout: 150_000 }, async () => {
    const previous = received.length;
    queuedStatuses.push(200);
    await waitFor(() => received.length > previous, 90_000);
    const report = await health();
    assert.equal(report.status, "healthy");
    assert.equal(report.lastError, undefined);
  });

  it("retries a failed dispatch with the same key and never advances silently", {
    timeout: 240_000,
  }, async () => {
    const previous = received.length;
    queuedStatuses.push(500);
    await waitFor(() => received.length > previous, 90_000);
    const failed = received[previous];

    const degraded = await health();
    assert.equal(degraded.status, "degraded");
    assert.equal(degraded.lastError?.category, "http-500");
    assert.equal(degraded.retry?.attempts, 1);
    assert.equal(degraded.nextRunAt, undefined, "no next run is reported while a retry is pending");

    await waitFor(() => received.length > previous + 1, 90_000);
    const retried = received[previous + 1];
    assert.equal(retried?.key, failed?.key, "the retry carries the same occurrence key");
    assert.equal(retried?.status, 202);

    const recovered = await health();
    assert.equal(recovered.status, "healthy");
    assert.equal(recovered.lastError, undefined);
    assert.ok(recovered.nextRunAt);
  });

  it("scheduled reconciliation is a no-op when the alarm is consistent", async () => {
    const previous = await health();
    const response = await fetch(new URL("/cdn-cgi/handler/scheduled?cron=0+*+*+*+*", workerUrl));
    assert.equal(response.status, 200);
    const after = await health();
    assert.equal(after.nextRunAt, previous.nextRunAt);
    assert.equal(after.status, "healthy");
  });
});
