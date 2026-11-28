import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MONGO_QUIESCE_IMPACT, mongoAdapter } from "../src/adapters/database/mongodb.js";

// Offline guards only. The real dump, restore, and namespace checks run in db-mongodb-live.test.ts,
// which is opt-in and needs a mongod and MongoDB Database Tools.
const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

describe("MongoDB adapter guards (offline)", () => {
  let dir: string;
  const adapter = mongoAdapter();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-mongo-"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("declares maintenance-window, never point-in-time", () => {
    expect(adapter.consistency).toBe("maintenance-window");
  });

  test("dump refuses without the quiesce acknowledgement", async () => {
    const artifact = join(dir, "noack.archive");
    const source = { connectionString: "mongodb://127.0.0.1:1/e_src" };
    expect(await codeOf(adapter.dump(source, artifact, {} as never))).toBe(
      "acknowledgement-required",
    );
    expect(
      await codeOf(adapter.dump(source, artifact, { acknowledgeImpact: "yes" } as never)),
    ).toBe("acknowledgement-required");
    expect(await Bun.file(artifact).exists()).toBe(false);
  });

  test("verifyArchive rejects files that are not a gzipped mongodump archive", async () => {
    const plain = join(dir, "plain.gz");
    await Bun.write(plain, "not gzip at all");
    const foreign = join(dir, "foreign.gz");
    await Bun.write(foreign, Bun.gzipSync(Buffer.from("hello world, not an archive")));
    expect(await codeOf(adapter.verifyArchive(plain))).toBe("archive-invalid");
    expect(await codeOf(adapter.verifyArchive(foreign))).toBe("archive-invalid");
  });

  test("a URI without a database name is refused, never widened to all databases", async () => {
    const artifact = join(dir, "nodb.archive");
    expect(
      await codeOf(
        adapter.dump({ connectionString: "mongodb://127.0.0.1:1" }, artifact, {
          acknowledgeImpact: MONGO_QUIESCE_IMPACT,
        }),
      ),
    ).toBe("unsupported-url");
    expect(await codeOf(adapter.isEmpty({ connectionString: "mongodb://127.0.0.1:1/" }))).toBe(
      "unsupported-url",
    );
  });
});
