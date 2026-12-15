/**
 * Child process for the interrupted-encryption test. Arguments: storage root, namespace, source URL,
 * recipient, simulated time in milliseconds.
 * It prints "ready", then runs one encrypted snapshot. The parent kills it with SIGKILL.
 */
import { createSnapshot } from "../../src/core/snapshots.js";
import { createFilesystemStorage } from "../../src/storage/filesystem.js";

const [root, namespace, sourceUrl, recipient, clock] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
];

process.stdout.write("ready\n");
await createSnapshot(
  {
    storage: createFilesystemStorage(root, namespace),
    now: () => new Date(Number(clock)),
    encryption: { recipients: [recipient] },
  },
  { connectionString: sourceUrl },
);
