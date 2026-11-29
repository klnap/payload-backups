import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { d1Adapter } from "../src/adapters/database/d1.js";

/**
 * Opt-in: runs `wrangler d1 export --remote` against a disposable D1 database. Requires an
 * authenticated Wrangler session (OAuth or CLOUDFLARE_API_TOKEN) and
 * PAYLOAD_BACKUPS_D1_LIVE_DATABASE, a database created only for this test. Never runs by default.
 * Cloudflare documents that a running export blocks other requests to the database, so do not point
 * this at a database that serves traffic.
 */
const database = process.env.PAYLOAD_BACKUPS_D1_LIVE_DATABASE;
const enabled = Boolean(database);
if (!enabled) {
  console.log(
    "SKIPPED db-d1-live: set PAYLOAD_BACKUPS_D1_LIVE_DATABASE and authenticate Wrangler with OAuth or CLOUDFLARE_API_TOKEN.",
  );
}

describe.skipIf(!enabled)("D1 remote export (live)", () => {
  test("a remote export replays, passes integrity_check, and needs the acknowledgement", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pb-d1-live-"));
    try {
      const adapter = d1Adapter({ cwd: dir, location: "remote" });
      const artifact = join(dir, "export.sql");
      // Runtime guard: refused before wrangler runs, so no export request is made.
      await expect(
        adapter.dump({ connectionString: database as string }, artifact, {} as never),
      ).rejects.toMatchObject({ code: "acknowledgement-required" });

      const result = await adapter.dump({ connectionString: database as string }, artifact, {
        acknowledgeImpact: "blocks-writes-during-export",
      });
      expect(result.consistency).toBe("provider-export");
      expect(result.engine).toBe("d1");
      await adapter.verifyArchive(artifact);
      expect((await stat(artifact)).size).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
