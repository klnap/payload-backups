import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupDatabaseAdapter } from "../src/core/database.js";
import { sha256Text } from "../src/core/manifest.js";
import { createSnapshot, verifySnapshot } from "../src/core/snapshots.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

test("the verification key authenticates a backup independently of storage and coordination", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "pb-signed-manifest-"));
  const root = join(tmp, "storage");
  const storage = createFilesystemStorage(root, "signed/fixture");
  const namespace = "signed/fixture";
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const databaseAdapter: BackupDatabaseAdapter = {
    engine: "fixture",
    consistency: "transaction-snapshot",
    async dump(_source, file) {
      await writeFile(file, "sample snapshot");
      return {
        engine: "fixture",
        format: "fixture",
        consistency: "transaction-snapshot",
        serverVersion: "1",
        toolVersion: "1",
      };
    },
    async verifyArchive() {},
    async restore() {},
    async isEmpty() {
      return true;
    },
  };
  const ctx = { storage, namespace, databaseAdapter };
  const reader = { ...ctx, manifestSigning: { publicKey: keys.publicKey } };
  try {
    const legacy = {
      ...ctx,
      storage: { ...ctx.storage, namespace: "signed/legacy" },
    };
    const unsigned = await createSnapshot(legacy, { connectionString: "unused" });
    await expect(
      verifySnapshot(
        { ...reader, storage: { ...reader.storage, namespace: legacy.storage.namespace } },
        unsigned.snapshotId,
      ),
    ).rejects.toThrow(/signature/i);

    const signed = await createSnapshot(
      { ...ctx, manifestSigning: keys },
      { connectionString: "unused" },
    );
    await expect(verifySnapshot(reader, signed.snapshotId)).resolves.toMatchObject({
      snapshotId: signed.snapshotId,
    });
    const rotated = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const rotationReader = {
      ...ctx,
      manifestSigning: { publicKey: rotated.publicKey, trustedPublicKeys: [keys.publicKey] },
    };
    const afterRotation = await createSnapshot(
      {
        ...ctx,
        manifestSigning: rotated,
        storage: { ...ctx.storage, namespace: "signed/rotated" },
      },
      { connectionString: "unused" },
    );
    await expect(verifySnapshot(rotationReader, signed.snapshotId)).resolves.toMatchObject({
      snapshotId: signed.snapshotId,
    });
    await expect(
      verifySnapshot(
        { ...rotationReader, storage: { ...rotationReader.storage, namespace: "signed/rotated" } },
        afterRotation.snapshotId,
      ),
    ).resolves.toMatchObject({
      snapshotId: afterRotation.snapshotId,
    });
    await expect(
      verifySnapshot(
        { ...ctx, manifestSigning: { publicKey: rotated.publicKey } },
        signed.snapshotId,
      ),
    ).rejects.toThrow(/signature/i);
    const wrongKey = generateKeyPairSync("ed25519").publicKey.export({
      type: "spki",
      format: "pem",
    });
    await expect(
      verifySnapshot(
        { ...reader, manifestSigning: { publicKey: String(wrongKey) } },
        signed.snapshotId,
      ),
    ).rejects.toThrow(/signature/i);

    // Replace both the artifact and the hashes in storage, leaving the trusted public key alone.
    const manifestKey = `${namespace}/snapshots/${signed.snapshotId}/manifest.json`;
    const stateKey = `${namespace}/coordination/state.json`;
    const artifact = "replacement";
    const manifest = JSON.parse(await readFile(join(root, manifestKey), "utf8"));
    manifest.artifact.sha256 = sha256Text(artifact);
    manifest.artifact.size = Buffer.byteLength(artifact);
    const manifestText = JSON.stringify(manifest);
    const state = JSON.parse(await readFile(join(root, stateKey), "utf8"));
    state.snapshots[signed.snapshotId].manifestSha256 = sha256Text(manifestText);
    await writeFile(join(root, signed.artifact.key), artifact);
    await writeFile(join(root, manifestKey), manifestText);
    await writeFile(join(root, stateKey), JSON.stringify(state));
    await expect(verifySnapshot(ctx, signed.snapshotId)).resolves.toMatchObject({
      snapshotId: signed.snapshotId,
    });
    await expect(verifySnapshot(reader, signed.snapshotId)).rejects.toThrow(/signature/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
