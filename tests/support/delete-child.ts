/**
 * Child process for the delete concurrency test. Arguments: storage root, namespace, snapshot ID,
 * restore target URL. It prints "ready", then one restore and repeated verifications of the snapshot.
 * Each line is the outcome: "ok", or the SnapshotError code, or "error" for anything else.
 */
import {
  restoreSnapshot,
  type SnapshotContext,
  SnapshotError,
  verifySnapshot,
} from "../../src/core/snapshots.js";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";

const [root, namespace, id, targetUrl, rounds] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
];
const ctx: SnapshotContext = { storage: createFilesystemStorage(root), namespace };

const outcome = async (work: () => Promise<unknown>): Promise<string> => {
  try {
    await work();
    return "ok";
  } catch (error) {
    return error instanceof SnapshotError ? error.code : "error";
  }
};

process.stdout.write("ready\n");
process.stdout.write(
  `restore ${await outcome(() => restoreSnapshot(ctx, id, { connectionString: targetUrl }))}\n`,
);
for (let i = 0; i < Number(rounds); i++) {
  process.stdout.write(`verify ${await outcome(() => verifySnapshot(ctx, id))}\n`);
}
