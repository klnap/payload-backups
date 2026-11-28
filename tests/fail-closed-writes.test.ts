import { expect, test } from "bun:test";
import type { Payload } from "payload";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { reportIncident, resolveIncident } from "../src/notifications/send.js";

const spy = (coordinationSafe: boolean) => {
  const calls: string[] = [];
  const storage = {
    name: "spy",
    coordinationSafe,
    put: async (key: string) => {
      calls.push(`put ${key}`);
      return { key, size: 0 };
    },
    get: async () => {
      throw new Error("unused");
    },
    stat: async () => undefined,
    list: async () => [],
    delete: async (key: string) => {
      calls.push(`delete ${key}`);
    },
  } as unknown as BackupStorageAdapter;
  return { storage, calls };
};

// The Payload instance is never touched on an unsafe adapter: the gate returns first.
const payload = {} as Payload;

test("an incident on storage that fails the coordination gate writes nothing", async () => {
  const { storage, calls } = spy(false);
  await reportIncident(payload, storage, "ns/fail", "backup-failed", "detail");
  await resolveIncident(payload, storage, "ns/fail", "backup-failed", "detail");
  expect(calls).toEqual([]);
});
