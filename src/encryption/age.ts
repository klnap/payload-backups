import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { rm } from "node:fs/promises";

/**
 * Artifact encryption with the reference `age` CLI (https://age-encryption.org/v1, C2SP age.md).
 * The CLI streams in 64 KiB chunks, so memory does not grow with the artifact. Tested with age
 * v1.3.2; any v1.x release reads the same format. Install age on the host and keep it on PATH.
 */
const AGE_TESTED_VERSION = "v1.3.2";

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
/** A 32-byte X25519 public key: 52 five-bit groups followed by a 6-group checksum. */
const RECIPIENT_PATTERN = /^age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}$/;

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

/** BIP173 expansion of the HRP `age`. */
const HRP_EXPANDED = [3, 3, 3, 0, 1, 7, 5];

/** BIP173 checksum over the HRP `age`, then 32 decoded key bytes with zero padding. */
const isValidAgeRecipient = (value: string): boolean => {
  if (!RECIPIENT_PATTERN.test(value)) return false;
  const data = [...value.slice(4)].map((char) => BECH32_CHARSET.indexOf(char));
  if (bech32Polymod([...HRP_EXPANDED, ...data]) !== 1) return false;
  let accumulator = 0;
  let bits = 0;
  let bytes = 0;
  for (const group of data.slice(0, -6)) {
    accumulator = ((accumulator << 5) | group) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes += 1;
    }
  }
  return bytes === 32 && bits < 5 && (accumulator & ((1 << bits) - 1)) === 0;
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
        `payload-backups: encryption.recipients[${index}] is not a valid age public key. Expected a 62-character X25519 key starting with age1. With age 1.4 or later, generate it with age-keygen -pq=false; post-quantum age1pq1 keys are not supported. The value is not shown.`,
      );
    }
  });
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
