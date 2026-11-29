import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  isDatabaseConsistency,
  isDatabaseEngine,
  type DatabaseConsistency,
  type DatabaseEngine,
} from "./database.js";

/** Independent of the npm version. Bump only for incompatible changes to the stored format. */
export const MANIFEST_FORMAT_VERSION = 1;

export type BackupManifest = {
  formatVersion: 1;
  snapshotId: string;
  namespace: string;
  /** When the backup run created the snapshot. Not the database's recovery point. */
  createdAt: string;
  engine: DatabaseEngine;
  /** Server version reported by the database at dump time, e.g. "18.6". */
  serverVersion: string;
  /** Native tool version that produced the artifact, e.g. "pg_dump 18.6". */
  toolVersion: string;
  format: string;
  /** How the database adapter relates the artifact to database state. */
  consistency: DatabaseConsistency;
  /** Set when the artifact is encrypted. `artifact.size` and `sha256` then describe the ciphertext. */
  artifact: { key: string; size: number; sha256: string };
  encryption?: ManifestEncryption;
};

/** Public metadata only. Old manifests without this field stay valid; no format bump is needed. */
export type ManifestEncryption = {
  format: "age-v1";
  recipientCount: number;
  /** SHA-256 hex of each recipient public key, in configured order. */
  recipientFingerprints: string[];
};

/** Written last. A snapshot without a valid commit marker is not advertised. */
export type SnapshotCommit = {
  formatVersion: 1;
  snapshotId: string;
  manifestSha256: string;
  committedAt: string;
};

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const requireString = (record: Record<string, unknown>, field: string): string => {
  const value = record[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new ManifestError(`Manifest field "${field}" must be a non-empty string.`);
  }
  return value;
};

/** Parses and validates a manifest. Unknown formats are rejected, never guessed. */
export const parseManifest = (text: string): BackupManifest => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ManifestError("Manifest is not valid JSON.");
  }
  if (!isRecord(value)) {
    throw new ManifestError("Manifest must be a JSON object.");
  }
  if (value.formatVersion !== MANIFEST_FORMAT_VERSION) {
    throw new ManifestError(
      `Unsupported manifest formatVersion ${String(value.formatVersion)}; this build reads ${MANIFEST_FORMAT_VERSION}.`,
    );
  }
  if (
    !isDatabaseEngine(value.engine) ||
    typeof value.format !== "string" ||
    value.format.length === 0 ||
    value.format.length > 128 ||
    !isDatabaseConsistency(value.consistency)
  ) {
    throw new ManifestError(
      "Manifest engine, format, or consistency is not supported by this build.",
    );
  }
  const artifact = value.artifact;
  if (
    !isRecord(artifact) ||
    typeof artifact.size !== "number" ||
    !Number.isSafeInteger(artifact.size) ||
    artifact.size < 0
  ) {
    throw new ManifestError("Manifest artifact.size must be a non-negative integer.");
  }
  const sha256 = requireString(artifact, "sha256");
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new ManifestError("Manifest artifact.sha256 must be a lowercase hex SHA-256 digest.");
  }
  const encryption = value.encryption === undefined ? undefined : parseEncryption(value.encryption);
  return {
    formatVersion: 1,
    snapshotId: requireString(value, "snapshotId"),
    namespace: requireString(value, "namespace"),
    createdAt: requireString(value, "createdAt"),
    engine: value.engine,
    serverVersion: requireString(value, "serverVersion"),
    toolVersion: requireString(value, "toolVersion"),
    format: value.format,
    consistency: value.consistency,
    artifact: { key: requireString(artifact, "key"), size: artifact.size, sha256 },
    ...(encryption && { encryption }),
  };
};

const parseEncryption = (value: unknown): ManifestEncryption => {
  const fingerprints = isRecord(value) ? value.recipientFingerprints : undefined;
  if (
    !isRecord(value) ||
    value.format !== "age-v1" ||
    !Array.isArray(fingerprints) ||
    fingerprints.length === 0 ||
    value.recipientCount !== fingerprints.length ||
    !fingerprints.every((item) => typeof item === "string" && /^[a-f0-9]{64}$/.test(item))
  ) {
    throw new ManifestError(
      "Manifest encryption metadata is invalid or not supported by this build.",
    );
  }
  return {
    format: "age-v1",
    recipientCount: fingerprints.length,
    recipientFingerprints: fingerprints as string[],
  };
};

export const parseCommit = (text: string): SnapshotCommit => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ManifestError("Commit marker is not valid JSON.");
  }
  if (!isRecord(value) || value.formatVersion !== MANIFEST_FORMAT_VERSION) {
    throw new ManifestError("Commit marker has an unsupported format.");
  }
  return {
    formatVersion: 1,
    snapshotId: requireString(value, "snapshotId"),
    manifestSha256: requireString(value, "manifestSha256"),
    committedAt: requireString(value, "committedAt"),
  };
};

/** Streams a file through SHA-256. Memory use is constant regardless of file size. */
export const sha256File = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });

export const sha256Text = (text: string): string => createHash("sha256").update(text).digest("hex");
