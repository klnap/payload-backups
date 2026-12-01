/**
 * Child process for the delete concurrency test. Arguments: storage root, namespace, snapshot ID,
 * restore target URL. It pauses before reading the restore artifact until its parent closes stdin.
 */
import { restoreSnapshot, type SnapshotContext, SnapshotError } from "../../src/core/snapshots.js";
import { once } from "node:events";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";

const [root, namespace, id, targetUrl] = process.argv.slice(2) as [string, string, string, string];
const storage = createFilesystemStorage(root);
const ctx: SnapshotContext = {
  namespace,
  storage: {
    ...storage,
    async get(key, path) {
      if (key === `${namespace}/snapshots/${id}/database.dump`) {
        process.stdout.write("restoring\n");
        process.stdin.resume();
        await once(process.stdin, "end");
      }
      return storage.get(key, path);
    },
  },
};

const outcome = async (work: () => Promise<unknown>): Promise<string> => {
  try {
    await work();
    return "ok";
  } catch (error) {
    return error instanceof SnapshotError ? error.code : "error";
  }
};

process.stdout.write(
  `restore ${await outcome(() => restoreSnapshot(ctx, id, { connectionString: targetUrl }))}\n`,
);
