import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BackupManifest } from "../../src/core/manifest.js";
import { sha256File, sha256Text } from "../../src/core/manifest.js";
import type { BackupStorageAdapter } from "../../src/core/storage.js";

/**
 * Writes a structurally valid committed snapshot with an artifact of exactly `bytes` bytes.
 * Used for capacity and coordination tests where the artifact content does not matter.
 */
export const writeSyntheticSnapshot = async (
  storage: BackupStorageAdapter,
  workDir: string,
  input: { namespace: string; id: string; createdAt: string; bytes: number; pinned?: boolean },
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
  const commitFile = join(workDir, `${id}.commit.json`);
  await writeFile(
    commitFile,
    JSON.stringify({
      formatVersion: 1,
      snapshotId: id,
      manifestSha256: sha256Text(manifestText),
      committedAt: createdAt,
    }),
  );
  await storage.put(`${base}/database.dump`, artifactFile, { overwrite: false });
  await storage.put(`${base}/manifest.json`, manifestFile, { overwrite: false });
  await storage.put(`${base}/commit.json`, commitFile, { overwrite: false });
  if (input.pinned) {
    const pinFile = join(workDir, `${id}.pin`);
    await writeFile(pinFile, "");
    await storage.put(`${namespace}/pins/${id}`, pinFile, { overwrite: false });
  }
};

/** Deterministic snapshot ID for a UTC instant. Format matches the production ID grammar. */
export const snapshotIdAt = (iso: string, suffix = "00000001"): string => {
  const stamp = iso.replace(/:/g, "-").replace(/\.\d{3}Z$/, "Z");
  return `${stamp}_${suffix}`;
};
