import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { BSON, Binary, Decimal128, Long, MongoClient, ObjectId } from "mongodb";
import { mongoAdapter } from "../src/adapters/database/mongodb.js";

/**
 * Opt-in: needs a real mongod and MongoDB Database Tools (see docs/database-compatibility.md).
 * PAYLOAD_BACKUPS_MONGO_TOOLS is the tools bin directory. PAYLOAD_BACKUPS_MONGO_URI is a disposable
 * server URI without a database path. Databases this file creates are prefixed "b_live_".
 */
const toolsDir = process.env.PAYLOAD_BACKUPS_MONGO_TOOLS;
const serverUri = process.env.PAYLOAD_BACKUPS_MONGO_URI;
const enabled = Boolean(toolsDir && serverUri);
if (!enabled) {
  console.log(
    "SKIPPED db-mongodb-live: set PAYLOAD_BACKUPS_MONGO_TOOLS and PAYLOAD_BACKUPS_MONGO_URI to run it.",
  );
}

const run = promisify(execFile);

/** Name, indexes, counts, and a type map per document, so BSON types are compared, not just values. */
const typeMap = (doc: Record<string, unknown>, prefix = "", out: Record<string, string> = {}) => {
  for (const [key, value] of Object.entries(doc)) {
    const path = prefix + key;
    out[path] =
      value instanceof Date
        ? "Date"
        : Array.isArray(value)
          ? "array"
          : value === null
            ? "null"
            : ((value as { _bsontype?: string })._bsontype ?? typeof value);
    if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
      if (!(value as { _bsontype?: string })._bsontype) {
        typeMap(value as Record<string, unknown>, `${path}.`, out);
      }
    }
  }
  return out;
};

const normalizeIndexes = (indexes: Record<string, unknown>[]) =>
  indexes
    .map(({ v: _v, ns: _ns, ...rest }) => rest)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

describe.skipIf(!enabled)("MongoDB live dump and restore", () => {
  let dir: string;
  let client: MongoClient;
  const source = "b_live_src";
  const restored = "b_live_dst";
  const other = "b_live_other";
  const adapter = mongoAdapter();
  const ack = { acknowledgeImpact: "requires-quiesced-writes" } as const;
  const sourceUri = () => `${serverUri}${source}`;

  beforeAll(async () => {
    process.env.PATH = `${toolsDir}:${process.env.PATH}`;
    dir = await mkdtemp(join(tmpdir(), "pb-live-mongo-"));
    client = new MongoClient(serverUri as string, { serverSelectionTimeoutMS: 10_000 });
    await client.connect();
    for (const name of [source, restored, other, "b_live_conc"]) {
      await client.db(name).dropDatabase();
    }

    const db = client.db(source);
    const userIds = [new ObjectId(), new ObjectId()];
    await db.collection("users").insertMany([
      {
        _id: userIds[0],
        email: "a@example.test",
        hash: new Binary(Buffer.from([1, 2, 3]), 0),
        createdAt: new Date("2026-01-02T03:04:05Z"),
      },
      {
        _id: userIds[1],
        email: "b@example.test",
        hash: new Binary(Buffer.from([4]), 0),
        loginAttempts: Long.fromString("3"),
      },
    ]);
    await db.collection("users").createIndex({ email: 1 }, { unique: true, name: "email_unique" });

    const postIds = [new ObjectId(), new ObjectId(), new ObjectId()];
    await db.collection("posts").insertMany([
      {
        _id: postIds[0],
        title: "First",
        author: userIds[0],
        price: Decimal128.fromString("19.99"),
        views: Long.fromString("9007199254740993"),
        publishedAt: new Date("2026-03-01T10:00:00Z"),
        _status: "published",
        meta: {
          tags: ["a"],
          arr: [
            [1, 2],
            [3, { x: null }],
          ],
        },
      },
      {
        _id: postIds[1],
        title: "Second",
        author: userIds[1],
        categories: [],
        price: Decimal128.fromString("0.00"),
        publishedAt: null,
        _status: "draft",
        meta: { tags: [], nested: {} },
      },
      {
        _id: postIds[2],
        title: "Third",
        author: userIds[0],
        categories: [postIds[0]],
        price: Decimal128.fromString("-1E-7"),
        views: Long.fromString("5"),
        publishedAt: new Date("2026-04-01T00:00:00Z"),
        _status: "published",
        meta: { tags: ["z"], n: 1.5 },
      },
    ]);
    await db
      .collection("posts")
      .createIndex({ author: 1, publishedAt: -1 }, { name: "author_published" });

    // Payload-style versions: a relationship to the parent document, a snapshot, and draft flags.
    await db.collection("_posts_versions").insertMany([
      {
        _id: new ObjectId(),
        parent: postIds[1],
        version: { title: "Second (draft)", _status: "draft" },
        autosave: false,
        latest: true,
        snapshot: new Binary(Buffer.from([0, 255]), 0),
      },
    ]);
    await db
      .collection("_posts_versions")
      .createIndex({ parent: 1, latest: 1 }, { name: "parent_latest" });

    await client
      .db(other)
      .collection("secrets")
      .insertOne({ marker: "OTHER-DB-SENSITIVE-MARKER-7731" });
    await dumpAndRestoreOnce();
  });

  afterAll(async () => {
    for (const name of [source, restored, other, "b_live_conc"]) {
      await client
        ?.db(name)
        .dropDatabase()
        .catch(() => undefined);
    }
    await client?.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** Dump the source once and restore into the empty target, shared by the tests below. */
  let archive: string;
  const dumpAndRestoreOnce = async () => {
    archive = join(dir, "source.archive.gz");
    await adapter.dump({ connectionString: sourceUri() }, archive, ack);
    await adapter.restore({ connectionString: `${serverUri}${restored}` }, archive);
  };

  const snapshot = async (name: string) => {
    const db = client.db(name);
    const collections: Record<string, unknown> = {};
    for (const { name: collection } of await db.listCollections({}, { nameOnly: true }).toArray()) {
      const docs = await db.collection(collection).find({}).sort({ _id: 1 }).toArray();
      collections[collection] = {
        count: docs.length,
        docs: docs.map((doc) => BSON.EJSON.stringify(doc, { relaxed: false })),
        types: docs.map((doc) => typeMap(doc)),
        indexes: normalizeIndexes(await db.collection(collection).listIndexes().toArray()),
      };
    }
    return collections;
  };

  test("the dump is maintenance-window and the restored database matches the source", async () => {
    const restoredSnapshot = await snapshot(restored);
    expect(Object.keys(restoredSnapshot).sort()).toEqual(["_posts_versions", "posts", "users"]);
    expect(restoredSnapshot).toEqual(await snapshot(source));
    expect(adapter.consistency).toBe("maintenance-window");
  });

  test("the archive contains only the source database", async () => {
    const config = join(dir, "list.yaml");
    await writeFile(config, `uri: ${JSON.stringify(serverUri)}\n`, { mode: 0o600 });
    const { stderr } = await run("mongorestore", [
      "--config",
      config,
      "--dryRun",
      "--verbose",
      `--archive=${archive}`,
      "--gzip",
    ]);
    const namespaces = [...stderr.matchAll(/archive prelude (\S+)/g)].map((match) => match[1]);
    expect(namespaces.length).toBeGreaterThan(0);
    expect(namespaces.every((ns) => ns?.startsWith(`${source}.`))).toBe(true);
  });

  test("restore refuses a non-empty target, including the live source itself", async () => {
    const before = await snapshot(source);
    for (const target of [restored, source]) {
      await expect(
        adapter.restore({ connectionString: `${serverUri}${target}` }, archive),
      ).rejects.toMatchObject({ code: "target-not-empty" });
    }
    expect(await snapshot(source)).toEqual(before);
  });

  test("writes during the dump never make the archive unreadable (consistency is not guaranteed)", async () => {
    const conc = client.db("b_live_conc");
    await conc.collection("first").insertMany(Array.from({ length: 5000 }, (_, i) => ({ i })));
    await conc.collection("second").insertMany(Array.from({ length: 5000 }, (_, i) => ({ i })));
    let writes = 0;
    let stop = false;
    const writer = (async () => {
      while (!stop) {
        writes += 1;
        await conc.collection("first").insertOne({ seq: writes });
        await conc.collection("second").insertOne({ seq: writes });
      }
    })();
    const concArchive = join(dir, "conc.archive.gz");
    try {
      await adapter.dump({ connectionString: `${serverUri}b_live_conc` }, concArchive, ack);
    } finally {
      stop = true;
      await writer;
    }
    await adapter.verifyArchive(concArchive);
    await adapter.restore({ connectionString: `${serverUri}b_live_conc_r` }, concArchive);
    const first = await client
      .db("b_live_conc_r")
      .collection("first")
      .countDocuments({ seq: { $exists: true } });
    const second = await client
      .db("b_live_conc_r")
      .collection("second")
      .countDocuments({ seq: { $exists: true } });
    // Observation for the compatibility notes; the adapter does not promise pair consistency.
    console.log(
      `concurrent dump: live pairs=${writes}, archive first=${first}, archive second=${second}`,
    );
    await client.db("b_live_conc_r").dropDatabase();
  });
});
