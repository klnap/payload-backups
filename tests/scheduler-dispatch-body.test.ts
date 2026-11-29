import { expect, test } from "bun:test";
import worker from "../src/cloudflare/worker.js";
import { handleBackupDispatch } from "../src/scheduler/dispatch.js";
import { MAX_SCHEDULER_REQUEST_BYTES, readSchedulerRequestBody } from "../src/scheduler/signing.js";

test("scheduler request body limit", async () => {
  const exact = "x".repeat(MAX_SCHEDULER_REQUEST_BYTES);
  expect(
    await readSchedulerRequestBody(
      new Request("https://example.test/", { method: "POST", body: exact }),
    ),
  ).toBe(exact);

  const tooLarge = "x".repeat(MAX_SCHEDULER_REQUEST_BYTES + 1);
  let accepted = false;
  const response = await handleBackupDispatch(
    new Request("https://example.test/api/payload-backups/dispatch", {
      method: "POST",
      body: tooLarge,
    }),
    {
      secret: "dispatch-test-secret-that-is-long-enough-0123456789",
      accept: async () => {
        accepted = true;
        return "accepted";
      },
    },
  );

  expect(response.status).toBe(413);
  expect(accepted).toBe(false);

  let routed = false;
  const workerResponse = await worker.fetch(
    new Request("https://worker.example/sync", { method: "POST", body: tooLarge }),
    {
      BACKUP_SCHEDULER_SECRET: "worker-test-secret-that-is-long-enough-0123456789",
      BACKUP_SCHEDULER: {
        idFromName: () => "test",
        get: () => ({
          fetch: async () => {
            routed = true;
            return new Response();
          },
        }),
      },
    },
  );
  expect(workerResponse.status).toBe(413);
  expect(routed).toBe(false);
});
