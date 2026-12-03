import { getPayload } from "payload";
import { backups } from "../../src/index.js";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";
import { buildTestConfig } from "../payload/app/config.js";

// Opt-in load target for tests/perf. Runs the Payload Local API under Bun (the runtime the test
// suite uses) with the backups plugin installed, so the baseline and the backup runs use the same
// configuration. Environment: PERF_DATABASE_URL, PERF_STORAGE_DIR, PERF_NAMESPACE, PERF_PORT.
const connectionString = process.env.PERF_DATABASE_URL;
const storageDir = process.env.PERF_STORAGE_DIR;
const namespace = process.env.PERF_NAMESPACE ?? "perf/app";
const port = Number(process.env.PERF_PORT ?? 3300);
if (!connectionString || !storageDir)
  throw new Error("PERF_DATABASE_URL and PERF_STORAGE_DIR are required.");

const config = buildTestConfig({
  connectionString,
  push: false,
  plugins: [backups({ storage: createFilesystemStorage(storageDir, namespace) })],
});
const payload = await getPayload({ config });

Bun.serve({
  port,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    if (url.pathname === "/read" && request.method === "GET") {
      const result = await payload.find({
        collection: "notes",
        limit: 20,
        depth: 0,
        overrideAccess: true,
      });
      return Response.json({ docs: result.docs.length });
    }
    if (url.pathname === "/write" && request.method === "POST") {
      const doc = await payload.create({
        collection: "notes",
        data: { body: `perf ${crypto.randomUUID()}` },
        overrideAccess: true,
      });
      return Response.json({ id: doc.id });
    }
    return new Response("not found", { status: 404 });
  },
});
console.log(`listening ${port}`);
