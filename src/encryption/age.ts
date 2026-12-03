import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { rm } from "node:fs/promises";

/**
 * Artifact encryption with the reference `age` CLI (https://age-encryption.org/v1, C2SP age.md).
 * The CLI streams in 64 KiB chunks, so memory does not grow with the artifact. Tested with age
 * v1.3.2 and v1.4.0; X25519 recipients work with any v1.x release, post-quantum recipients need v1.3.0 or later. Install age on the host and keep it on PATH.
 */
const AGE_TESTED_VERSION = "v1.4.0";

export class EncryptionError extends Error {
  readonly code:
    | "invalid-recipient"
    | "age-unavailable"
    | "encrypt-failed"
    | "identity-mismatch"
    | "decrypt-failed";

  constructor(code: EncryptionError["code"], message: string) {
    super(message);
    this.name = "EncryptionError";
    this.code = code;
  }
}

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
/**
 * Recipient syntax, checked before age runs so a mistyped secret fails with an index only. age
 * encodes public keys as Bech32: `age1...` is a 32-byte X25519 key; `age1pq1...` is the native
 * post-quantum hybrid ML-KEM-768 + X25519 key (1,216 bytes, age 1.3.0 or later). The age CLI does the
 * cryptography; this only validates the encoding and checksum.
 */
const RECIPIENT_KINDS = [
  { hrp: "age", bytes: 32 },
  { hrp: "age1pq", bytes: 1216 },
] as const;
const RECIPIENT_PATTERN = /^(age|age1pq)1([qpzry9x8gf2tvdw0s3jn54khce6mua7l]+)$/;

const bech32Polymod = (values: number[]): number => {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    BECH32_GENERATORS.forEach((generator, bit) => {
      if ((top >>> bit) & 1) checksum ^= generator;
    });
  }
  return checksum;
};

/** BIP173 expansion of a lowercase human-readable part. */
const expandHrp = (hrp: string): number[] => [
  ...[...hrp].map((char) => char.charCodeAt(0) >> 5),
  0,
  ...[...hrp].map((char) => char.charCodeAt(0) & 31),
];

/** BIP173 checksum (no 90-character limit, as age uses) and the decoded length with zero padding. */
const isValidAgeRecipient = (value: string): boolean => {
  const match = RECIPIENT_PATTERN.exec(value);
  if (!match) return false;
  const kind = RECIPIENT_KINDS.find((candidate) => candidate.hrp === match[1]);
  const data = [...(match[2] ?? "")].map((char) => BECH32_CHARSET.indexOf(char));
  if (!kind || data.length <= 6) return false;
  if (bech32Polymod([...expandHrp(kind.hrp), ...data]) !== 1) return false;
  const groups = data.slice(0, -6);
  const bits = groups.length * 5;
  const padding = bits - kind.bytes * 8;
  if (padding < 0 || padding >= 5) return false;
  const last = groups[groups.length - 1] ?? 0;
  return (last & ((1 << padding) - 1)) === 0;
};

/**
 * Checks the configured recipients. Errors give the index only, never the value, so a mistyped
 * secret such as a private key is not echoed into logs.
 */
export const parseRecipients = (values: unknown): string[] => {
  if (!Array.isArray(values) || values.length === 0) {
    throw new EncryptionError(
      "invalid-recipient",
      "payload-backups: encryption.recipients must be a non-empty array of age public keys.",
    );
  }
  values.forEach((value, index) => {
    if (typeof value !== "string" || !isValidAgeRecipient(value)) {
      throw new EncryptionError(
        "invalid-recipient",
        `payload-backups: encryption.recipients[${index}] is not a valid age public key. Expected an age public key as printed by age-keygen: age1... (X25519) or age1pq1... (post-quantum, age 1.3 or later). The value is not shown.`,
      );
    }
  });
  // age refuses to mix them, so a downgrade of a post-quantum file cannot happen. Fail before dumping.
  const postQuantum = (values as string[]).filter((value) => value.startsWith("age1pq1")).length;
  if (postQuantum > 0 && postQuantum < values.length) {
    throw new EncryptionError(
      "invalid-recipient",
      "payload-backups: encryption.recipients cannot mix post-quantum (age1pq1...) and X25519 (age1...) keys; age refuses to encrypt to both. Use one kind for every recipient.",
    );
  }
  return values as string[];
};

/** SHA-256 of the public key. Public keys are not secret; the digest keeps the manifest short. */
export const recipientFingerprint = (recipient: string): string =>
  createHash("sha256").update(recipient).digest("hex");

/** Runs one age process. Its stderr is never copied into errors: it can contain file paths. */
const runAge = (
  args: string[],
  failure: "encrypt-failed" | "decrypt-failed",
  identity?: string,
): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn("age", args, {
      stdio: [identity === undefined ? "ignore" : "pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", () => {
      reject(
        new EncryptionError(
          "age-unavailable",
          `The age CLI is not available. Install age ${AGE_TESTED_VERSION} and put it on PATH.`,
        ),
      );
    });
    child.stdin?.on("error", () => undefined);
    child.on("close", (code, signal) => {
      if (code === 0) return resolve();
      if (failure === "decrypt-failed" && stderr.includes("no identity matched")) {
        return reject(
          new EncryptionError(
            "identity-mismatch",
            "The identity does not match any recipient of this artifact.",
          ),
        );
      }
      const how = signal ? `was stopped by ${signal}` : `exited with code ${code}`;
      reject(
        new EncryptionError(
          failure,
          failure === "encrypt-failed"
            ? `Encryption failed: age ${how}. No artifact was stored.`
            : `The artifact could not be decrypted: age ${how}. It is corrupted, or the identity does not match.`,
        ),
      );
    });
    if (identity !== undefined) child.stdin?.end(identity);
  });

/** Fails early when the age CLI is missing or not a v1 release. */
const assertAgeAvailable = (): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile("age", ["--version"], { timeout: 10_000 }, (error, stdout) => {
      if (error || !/^v?1\.\d+\.\d+$/.test(stdout.trim())) {
        reject(
          new EncryptionError(
            "age-unavailable",
            `The age CLI is not available or is not a v1 release. Install age ${AGE_TESTED_VERSION} and put it on PATH.`,
          ),
        );
        return;
      }
      resolve();
    });
  });

/** Encrypts a file for every recipient. Reads and writes in streamed chunks. */
export const encryptFile = async (
  input: string,
  output: string,
  recipients: readonly string[],
): Promise<void> => {
  await assertAgeAvailable();
  try {
    await runAge(
      [
        "--encrypt",
        ...recipients.flatMap((recipient) => ["--recipient", recipient]),
        "--output",
        output,
        input,
      ],
      "encrypt-failed",
    );
  } catch (error) {
    await rm(output, { force: true });
    throw error;
  }
};

/**
 * Decrypts with one identity, passed through stdin so it never touches disk or argv. A failed
 * decryption removes any partial output, because age can emit plaintext before the last chunk is checked.
 */
export const decryptFile = async (
  input: string,
  output: string,
  identity: string,
): Promise<void> => {
  await assertAgeAvailable();
  try {
    await runAge(
      ["--decrypt", "--identity", "-", "--output", output, input],
      "decrypt-failed",
      identity,
    );
  } catch (error) {
    await rm(output, { force: true });
    throw error;
  }
};
