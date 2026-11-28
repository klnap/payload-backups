import { expect, test } from "@playwright/test";

/** Server-side checks over HTTP. These need no browser: the request fixture talks to the server. */

const ADMIN = { email: "admin@fixture.test", password: "fixture-admin-password-1" };
const EDITOR = { email: "editor@fixture.test", password: "fixture-editor-password-1" };
const SNAPSHOT = "2026-11-28T02-00-00Z_deadbeef";

const login = async (request: import("@playwright/test").APIRequestContext, user: typeof ADMIN) => {
  const response = await request.post("/api/users/login", { data: user });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { token: string }).token;
};

const auth = (token: string) => ({ Authorization: `JWT ${token}` });

test.describe.configure({ mode: "serial" });

test("an unauthenticated request is denied on every backup endpoint", async ({ request }) => {
  const status = await request.get("/api/payload-backups/status");
  expect(status.status()).toBe(403);
  const create = await request.post("/api/payload-backups/create");
  expect(create.status()).toBe(403);
  const download = await request.get(`/api/payload-backups/snapshots/${SNAPSHOT}/download`);
  expect(download.status()).toBe(403);
  const testEmail = await request.post("/api/payload-backups/test-email");
  expect(testEmail.status()).toBe(403);
});

test("an editor is denied on every backup endpoint", async ({ request }) => {
  const token = await login(request, EDITOR);
  const checks = [
    request.get("/api/payload-backups/status", { headers: auth(token) }),
    request.get("/api/payload-backups/snapshots", { headers: auth(token) }),
    request.get("/api/payload-backups/cleanup-preview", { headers: auth(token) }),
    request.get(`/api/payload-backups/snapshots/${SNAPSHOT}/download`, { headers: auth(token) }),
    request.post(`/api/payload-backups/snapshots/${SNAPSHOT}/verify`, { headers: auth(token) }),
    request.post(`/api/payload-backups/snapshots/${SNAPSHOT}/pin`, { headers: auth(token) }),
    request.post(`/api/payload-backups/snapshots/${SNAPSHOT}/unpin`, { headers: auth(token) }),
    request.post("/api/payload-backups/create", { headers: auth(token) }),
    request.post("/api/payload-backups/test-email", { headers: auth(token) }),
  ];
  for (const response of await Promise.all(checks)) {
    expect(response.status()).toBe(403);
  }
});

test("an editor cannot read the notification settings global", async ({ request }) => {
  const token = await login(request, EDITOR);
  const response = await request.get("/api/globals/backup-settings", { headers: auth(token) });
  expect([403, 401]).toContain(response.status());
});

test("an admin reads status with every required field", async ({ request }) => {
  const token = await login(request, ADMIN);
  const response = await request.get("/api/payload-backups/status", { headers: auth(token) });
  expect(response.status()).toBe(200);
  const status = (await response.json()) as Record<string, unknown>;
  for (const key of [
    "health",
    "lastSuccessfulSnapshot",
    "lastAttempt",
    "nextRun",
    "storage",
    "usage",
    "retention",
    "scheduler",
    "runner",
    "activeRun",
    "encryption",
  ]) {
    expect(status).toHaveProperty(key);
  }
  expect(status.encryption).toBe("not configured");
  expect(status.nextRun).toBeNull();
});

test("a snapshot download of an unknown ID returns 404 for an admin", async ({ request }) => {
  const token = await login(request, ADMIN);
  const response = await request.get(`/api/payload-backups/snapshots/${SNAPSHOT}/download`, {
    headers: auth(token),
  });
  expect(response.status()).toBe(404);
});
