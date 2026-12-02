import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotIdAt, writeSyntheticSnapshot } from "../../support/synthetic.js";
import { createFilesystemStorage } from "../../../src/storage/filesystem.js";

/**
 * E2E-only seeding. Commits 25 older synthetic snapshots into the fixture namespace, one of them
 * pinned, and prints their IDs newest first as JSON. Artifacts are not real dumps, so they are not
 * verified. Run once per fresh fixture database, after the browser test has made its real backup.
 */
const NAMESPACE = "fixture/admin";
const PINNED_DAY = 12;
const COUNT = 25;

// The package filesystem adapter has the same on-disk layout as the fixture storage and declares
// the coordination safety that lease writes require.
const storage = createFilesystemStorage(
  process.env.BACKUP_DIR ?? "/tmp/payload-backups-fixture",
  NAMESPACE,
);
const dir = await mkdtemp(join(tmpdir(), "payload-backups-seed-"));
try {
  for (let day = 0; day < COUNT; day += 1) {
    const createdAt = new Date(Date.UTC(2026, 9, 1 + day)).toISOString();
    await writeSyntheticSnapshot(storage, dir, {
      namespace: NAMESPACE,
      id: snapshotIdAt(createdAt),
      createdAt,
      bytes: 1024 + day,
      pinned: day === PINNED_DAY,
    });
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}

const ids = Array.from({ length: COUNT }, (_, day) =>
  snapshotIdAt(new Date(Date.UTC(2026, 9, 1 + day)).toISOString()),
);
console.log(JSON.stringify({ ids: ids.reverse() }));
