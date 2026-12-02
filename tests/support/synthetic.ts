import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BackupManifest } from "../../src/core/manifest.js";
import { sha256File, sha256Text } from "../../src/core/manifest.js";
import { withLease } from "../../src/core/coordination.js";
import type { RetentionPolicy } from "../../src/core/retention.js";
import type { BackupStorageAdapter } from "../../src/core/storage.js";

/**
 * Writes a structurally valid, state-committed snapshot whose artifact is exactly `bytes` long.
 * The commit and pin go through the real coordination state, so every test using this helper
 * exercises the same publication authority as production code. Artifact content is not a real dump.
 */
export const writeSyntheticSnapshot = async (
  storage: BackupStorageAdapter,
  workDir: string,
  input: {
    namespace: string;
    id: string;
    createdAt: string;
    bytes: number;
    pinned?: boolean;
    retentionPolicy?: RetentionPolicy;
  },
): Promise<void> => {
  const { namespace, id, createdAt, bytes } = input;
  const base = `${namespace}/snapshots/${id}`;
  const artifactFile = join(workDir, `${id}.dump`);
  await writeFile(artifactFile, Buffer.alloc(bytes, 7));
  const manifest: BackupManifest = {
    formatVersion: 1,
    snapshotId: id,
    namespace,
    createdAt,
    engine: "postgres",
    serverVersion: "18.6",
    toolVersion: "pg_dump (PostgreSQL) 18.6",
    format: "pg-custom",
    consistency: "transaction-snapshot",
    artifact: { key: `${base}/database.dump`, size: bytes, sha256: await sha256File(artifactFile) },
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestFile = join(workDir, `${id}.manifest.json`);
  await writeFile(manifestFile, manifestText);
  await withLease(
    { storage, namespace },
    "synthetic-seeder",
    60_000,
    async (lease) => {
      // Publication requires this holder's reservation, as in the production lifecycle.
      await lease.record({ type: "reserve", snapshotId: id, bytes, reservedUntil: 0 });
      await storage.put(`${base}/database.dump`, artifactFile, { overwrite: false });
      await storage.put(`${base}/manifest.json`, manifestFile, { overwrite: false });
      await lease.record({
        type: "commit",
        snapshotId: id,
        manifestSha256: sha256Text(manifestText),
        bytes,
      });
      if (input.pinned) {
        await lease.record({ type: "pin", snapshotId: id, pinned: true });
      }
    },
    { ...(input.retentionPolicy && { retentionPolicy: input.retentionPolicy }) },
  );
};

/** Deterministic snapshot ID for a UTC instant. Format matches the production ID grammar. */
export const snapshotIdAt = (iso: string, suffix = "00000001"): string => {
  const stamp = iso.replace(/:/g, "-").replace(/\.\d{3}Z$/, "Z");
  return `${stamp}_${suffix}`;
};
