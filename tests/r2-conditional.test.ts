import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BackupStorageError } from "../src/core/storage.js";
import { createR2BackupStorageForTesting } from "../src/storage/r2/adapter.js";

// Fake SDK client: proves the conditional-write mapping and the request count only. Live R2 behavior is
// covered by tests/storage-contract/r2.test.ts, which does not run without credentials.

type Command = { constructor: { name: string }; input: Record<string, unknown> };

const sdkError = (name: string, status?: number) =>
  Object.assign(new Error(name), {
    name,
    $metadata: status === undefined ? {} : { httpStatusCode: status },
  });

describe("R2 conditional replacement of coordination state", () => {
  let dir: string;
  let source: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-r2-conditional-"));
    source = join(dir, "state.json");
    await writeFile(source, "{}\n");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const adapterWith = (respond: (command: Command) => unknown) => {
    const sent: Command[] = [];
    const storage = createR2BackupStorageForTesting({
      accountId: "account",
      bucket: "bucket",
      accessKeyId: "key",
      secretAccessKey: "secret",
      client: {
        send: async (command: object) => {
          sent.push(command as Command);
          return respond(command as Command);
        },
      },
      namespace: "test/migrated",
    });
    return { storage, sent };
  };

  test("R2 conditional replacement sends If-Match once and maps a 412 to changed", async () => {
    const { storage, sent } = adapterWith(() => {
      throw sdkError("PreconditionFailed", 412);
    });
    const error = await storage
      .put("ns/coordination/state.json", source, { ifMatch: '"abc"' })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BackupStorageError);
    expect((error as BackupStorageError).code).toBe("changed");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.input.IfMatch).toBe('"abc"');
  });

  test("R2 conditional replacement maps a bucket lock to locked", async () => {
    const { storage } = adapterWith(() => {
      throw sdkError("ObjectLockedByBucketPolicy", 409);
    });
    const error = await storage
      .put("ns/coordination/state.json", source, { ifMatch: '"abc"' })
      .catch((caught: unknown) => caught);
    expect((error as BackupStorageError).code).toBe("locked");
  });

  test("R2 conditional replacement with no HTTP status is left unknown: one request, raw error", async () => {
    const { storage, sent } = adapterWith(() => {
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    });
    const error = await storage
      .put("ns/coordination/state.json", source, { ifMatch: '"abc"' })
      .catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(BackupStorageError);
    expect(sent).toHaveLength(1);
  });

  test("R2 get returns the object ETag that conditional replacement compares", async () => {
    const { storage } = adapterWith(() => ({
      Body: { transformToWebStream: () => new Response("{}\n").body },
      ContentLength: 3,
      ETag: '"abc"',
    }));
    const info = await storage.get("ns/coordination/state.json", join(dir, "read.json"));
    expect(info).toMatchObject({ size: 3, etag: '"abc"' });
  });
});
