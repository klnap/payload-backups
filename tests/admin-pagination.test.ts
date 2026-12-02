import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Payload, PayloadRequest } from "payload";
import { backupEndpoints } from "../src/admin/endpoints.js";
import { CUSTOM_KEY } from "../src/plugin/operations.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

/**
 * Snapshot history paging. The fake Payload carries only the resolved options; every snapshot is a
 * synthetic committed artifact, which is enough for listing.
 */
describe("Admin snapshot history pages through the committed listing", () => {
  const NS = "test/admin-pages";
  let dir: string;
  let storage: ReturnType<typeof createFilesystemStorage>;
  const payload = () =>
    ({
      config: {
        custom: {
          [CUSTOM_KEY]: {
            storage,
            namespace: NS,
            access: { download: () => true, manage: () => true },
          },
        },
      },
    }) as unknown as Payload;
  const handler = () =>
    backupEndpoints().find(
      (item) => item.path === "/payload-backups/snapshots" && item.method === "get",
    )!.handler;
  const pageOf = async (query: string) => {
    const req = {
      payload: payload(),
      t: ((key: string) => key) as never,
      user: { roles: ["admin"], collection: "users" },
      searchParams: new URLSearchParams(query),
    } as unknown as PayloadRequest;
    const response = await handler()(req);
    return { status: response.status, body: (await response.json()) as Body };
  };
  type Body = {
    items: { id: string; createdAt: string }[];
    totalDocs: number;
    nextCursor: string | null;
    limit: number;
  };
  const idsOf = (body: Body) => body.items.map((item) => item.id);

  // Hourly, so every ID and creation time is distinct. Expected order is newest first.
  const hours = Array.from({ length: 25 }, (_, index) => index);
  const isoAt = (hour: number) => new Date(Date.UTC(2026, 9, 1) + hour * 3_600_000).toISOString();
  const expected = hours.map((hour) => snapshotIdAt(isoAt(hour))).reverse();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-admin-pages-"));
    storage = createFilesystemStorage(join(dir, "storage"), NS);
    for (const hour of hours) {
      await writeSyntheticSnapshot(storage, dir, {
        namespace: NS,
        id: snapshotIdAt(isoAt(hour)),
        createdAt: isoAt(hour),
        bytes: 64,
      });
    }
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("every snapshot appears exactly once across pages, newest first", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query = `limit=10${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const result = await pageOf(query);
      expect(result.status).toBe(200);
      expect(result.body.totalDocs).toBe(25);
      seen.push(...idsOf(result.body));
      cursor = result.body.nextCursor;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(25);
  });

  test("an invalid cursor is rejected with 400", async () => {
    for (const cursor of [
      "",
      "not-a-cursor",
      Buffer.from("2026-10-01T00:00:00.000Z|bad").toString("base64url"),
    ]) {
      const result = await pageOf(`limit=10&cursor=${encodeURIComponent(cursor)}`);
      expect(result.status).toBe(400);
      expect(result.body).toEqual({ error: "invalid-cursor" } as never);
    }
  });

  test("a backup committed between page requests neither duplicates nor skips entries", async () => {
    const first = await pageOf("limit=10");
    expect(idsOf(first.body)).toEqual(expected.slice(0, 10));
    const newer = "2026-11-01T00:00:00.000Z";
    await writeSyntheticSnapshot(storage, dir, {
      namespace: NS,
      id: snapshotIdAt(newer),
      createdAt: newer,
      bytes: 64,
    });
    const second = await pageOf(
      `limit=10&cursor=${encodeURIComponent(first.body.nextCursor as string)}`,
    );
    expect(idsOf(second.body)).toEqual(expected.slice(10, 20));
    const refreshed = await pageOf("limit=10");
    expect(idsOf(refreshed.body)[0]).toBe(snapshotIdAt(newer));
    expect(idsOf(refreshed.body).slice(1)).toEqual(expected.slice(0, 9));
  });
});
