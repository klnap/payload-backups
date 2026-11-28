import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";
import { runStorageContract } from "./contract.js";

runStorageContract(() => createFilesystemStorage(mkdtempSync(join(tmpdir(), "fs-contract-"))));
