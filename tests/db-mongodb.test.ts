import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MONGO_QUIESCE_IMPACT, mongoAdapter } from "../src/adapters/database/mongodb.js";

// Offline guards only. The dump, restore, and data comparison are NOT EXECUTED: no mongod or
// MongoDB Database Tools were available in the test environment.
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
