import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";
import { runStorageContract } from "./contract.js";

runStorageContract(() =>
  createFilesystemStorage(mkdtempSync(join(tmpdir(), "fs-contract-")), "contract/filesystem"),
);

test("filesystem storage requires a valid provider namespace", () => {
  const root = mkdtempSync(join(tmpdir(), "fs-namespace-"));
  expect(() => createFilesystemStorage(root, undefined as never)).toThrow(/Invalid namespace/);
  expect(() => createFilesystemStorage(root, "../escape")).toThrow(/Invalid namespace/);
});
