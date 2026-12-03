import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "bun:test";
import { parseManifest } from "../src/core/manifest.js";
import {
  decryptFile,
  EncryptionError,
  encryptFile,
  parseRecipients,
  recipientFingerprint,
} from "../src/encryption/age.js";
import { ageSupportsPostQuantum, generateIdentity } from "./support/age-keys.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

const run = promisify(execFile);
// The reference age CLI is the implementation under test: skip the suite where it is not installed.
const suite = suiteWith(missingPrerequisites(["age", "age-keygen"]));

/** A valid X25519 recipient from the C2SP age specification. Used only for syntax checks. */
const SPEC_RECIPIENT = "age1zvkyg2lqzraa2lnjvqej32nkuu0ues2s82hzrye869xeexvn73equnujwj";

// Post-quantum keys need age 1.3 or later. Where age-keygen has no -pq option these tests are
// skipped, which is not a pass.
const postQuantum =
  missingPrerequisites(["age", "age-keygen"]).length === 0 && (await ageSupportsPostQuantum());
const postQuantumSuite = (name: string, body: () => void) => {
  if (postQuantum) return describe(name, body);
  console.warn(`payload-backups: skipped "${name}": needs age 1.3 or later (age-keygen -pq).`);
  return describe.skip(name, body);
};

const sha256 = (buffer: Buffer) => createHash("sha256").update(buffer).digest("hex");

suite("age recipients and manifest metadata", () => {
  test("accepts a valid age public key", () => {
    expect(parseRecipients([SPEC_RECIPIENT])).toEqual([SPEC_RECIPIENT]);
  });

  test("rejects malformed recipients without echoing the value", () => {
    const flipped = `${SPEC_RECIPIENT.slice(0, -1)}${SPEC_RECIPIENT.endsWith("j") ? "k" : "j"}`;
    const privateKey =
      "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";
    for (const bad of [flipped, privateKey, "age1short", SPEC_RECIPIENT.toUpperCase(), 42]) {
      let message = "";
      try {
        parseRecipients([bad]);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("encryption.recipients[0]");
      expect(message).not.toContain(String(bad));
    }
  });

  test("rejects an empty recipient list", () => {
    expect(() => parseRecipients([])).toThrow(EncryptionError);
  });

  test("manifests without encryption still parse and carry no encryption field", () => {
    const manifest = parseManifest(JSON.stringify(baseManifest()));
    expect("encryption" in manifest).toBe(false);
  });

  test("encryption metadata parses and must be consistent", () => {
    const fingerprint = recipientFingerprint(SPEC_RECIPIENT);
    const ok = {
      ...baseManifest(),
      encryption: { format: "age-v1", recipientCount: 1, recipientFingerprints: [fingerprint] },
    };
    expect(parseManifest(JSON.stringify(ok)).encryption).toEqual({
      format: "age-v1",
      recipientCount: 1,
      recipientFingerprints: [fingerprint],
    });
    for (const encryption of [
      { format: "age-v2", recipientCount: 1, recipientFingerprints: [fingerprint] },
      { format: "age-v1", recipientCount: 2, recipientFingerprints: [fingerprint] },
      { format: "age-v1", recipientCount: 0, recipientFingerprints: [] },
      { format: "age-v1", recipientCount: 1, recipientFingerprints: ["not-hex"] },
    ]) {
      expect(() => parseManifest(JSON.stringify({ ...baseManifest(), encryption }))).toThrow(
        "Manifest encryption metadata is invalid",
      );
    }
  });
});

suite("age encryption of files", () => {
  const setup = async () => {
    const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "payload-backups-enc-test-"));
    const first = await generateIdentity(dir, "first");
    const second = await generateIdentity(dir, "second");
    const outsider = await generateIdentity(dir, "outsider");
    const plain = join(dir, "plain.bin");
    await writeFile(plain, randomBytes(100_000));
    return { dir, first, second, outsider, plain };
  };

  const decryptError = async (
    input: string,
    identity: string,
  ): Promise<EncryptionError | undefined> => {
    try {
      await decryptFile(input, `${input}.out`, identity);
    } catch (error) {
      return error as EncryptionError;
    }
    return undefined;
  };

  test("output uses the age v1 header and X25519 recipient stanzas", async () => {
    const { dir, first, plain } = await setup();
    try {
      const out = join(dir, "out.age");
      await encryptFile(plain, out, [first.recipient]);
      const head = (await readFile(out)).subarray(0, 40).toString("latin1");
      expect(head.startsWith("age-encryption.org/v1\n-> X25519 ")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("accepts age 1.x version output without a v prefix", async () => {
    const { dir, first, plain } = await setup();
    const age = Bun.which("age");
    if (!age) throw new Error("age must be available for this test.");
    const bin = join(dir, "bin");
    const previousPath = process.env.PATH;
    const previousTestAge = process.env.PAYLOAD_BACKUPS_TEST_AGE_BINARY;
    try {
      await mkdir(bin);
      const wrapper = join(bin, "age");
      await writeFile(
        wrapper,
        '#!/bin/sh\nif [ "$1" = "--version" ]; then printf \'1.2.1\\n\'; else exec "$PAYLOAD_BACKUPS_TEST_AGE_BINARY" "$@"; fi\n',
      );
      await chmod(wrapper, 0o700);
      process.env.PAYLOAD_BACKUPS_TEST_AGE_BINARY = age;
      process.env.PATH = `${bin}:${previousPath ?? ""}`;

      const out = join(dir, "without-v.age");
      await encryptFile(plain, out, [first.recipient]);
      expect(
        (await readFile(out))
          .subarray(0, 40)
          .toString("latin1")
          .startsWith("age-encryption.org/v1\n-> X25519 "),
      ).toBe(true);
    } finally {
      process.env.PATH = previousPath;
      if (previousTestAge === undefined) delete process.env.PAYLOAD_BACKUPS_TEST_AGE_BINARY;
      else process.env.PAYLOAD_BACKUPS_TEST_AGE_BINARY = previousTestAge;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("interoperates with the reference age binary in both directions", async () => {
    const { dir, first, plain } = await setup();
    try {
      const ours = join(dir, "ours.age");
      await encryptFile(plain, ours, [first.recipient]);
      const idFile = join(dir, "first.txt");
      const theirs = join(dir, "theirs.age");
      await run("age", ["--encrypt", "--recipient", first.recipient, "--output", theirs, plain]);

      const fromOurs = join(dir, "from-ours.bin");
      await run("age", ["--decrypt", "--identity", idFile, "--output", fromOurs, ours]);
      expect(sha256(await readFile(fromOurs))).toBe(sha256(await readFile(plain)));

      const fromTheirs = join(dir, "from-theirs.bin");
      await decryptFile(theirs, fromTheirs, first.identity);
      expect(sha256(await readFile(fromTheirs))).toBe(sha256(await readFile(plain)));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("any recipient identity decrypts; an outsider is refused without leaking the secret", async () => {
    const { dir, first, second, outsider, plain } = await setup();
    try {
      const out = join(dir, "multi.age");
      await encryptFile(plain, out, [first.recipient, second.recipient]);
      for (const identity of [first, second]) {
        const dest = join(dir, `dec-${identity.recipient.slice(-6)}.bin`);
        await decryptFile(out, dest, identity.identity);
        expect(sha256(await readFile(dest))).toBe(sha256(await readFile(plain)));
      }
      const error = await decryptError(out, outsider.identity);
      expect(error?.code).toBe("identity-mismatch");
      expect(error?.message).not.toContain("AGE-SECRET-KEY");
      expect(error?.message).not.toContain(outsider.identity.trim());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a flipped ciphertext byte is rejected and leaves no partial output", async () => {
    const { dir, first, plain } = await setup();
    try {
      const out = join(dir, "tamper.age");
      await encryptFile(plain, out, [first.recipient]);
      const bytes = await readFile(out);
      bytes[bytes.length - 5] ^= 0x01;
      await writeFile(out, bytes);
      const dest = join(dir, "tamper.dec");
      const error = await decryptFile(out, dest, first.identity).then(
        () => undefined,
        (e: EncryptionError) => e,
      );
      expect(error?.code).toBe("decrypt-failed");
      expect(await stat(dest).catch(() => undefined)).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("streams a 200 MB file through encryption and back", async () => {
    const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "payload-backups-enc-big-"));
    const first = await generateIdentity(dir, "big");
    try {
      const plain = join(dir, "synthetic.bin");
      const writer = createWriteStream(plain);
      const block = randomBytes(1024 * 1024);
      for (let i = 0; i < 200; i++) {
        if (!writer.write(block))
          await new Promise<void>((resolve) => writer.once("drain", () => resolve()));
      }
      await new Promise<void>((resolve) => writer.end(() => resolve()));
      const out = join(dir, "synthetic.age");
      await encryptFile(plain, out, [first.recipient]);
      const back = join(dir, "synthetic.back");
      await decryptFile(out, back, first.identity);
      expect((await stat(back)).size).toBe(200 * 1024 * 1024);
      const digest = async (file: string) => {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        return hash.digest("hex");
      };
      expect(await digest(back)).toBe(await digest(plain));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 300_000);
});

const baseManifest = () => ({
  formatVersion: 1,
  snapshotId: "2026-11-28T02-00-00Z_1a2b3c4d",
  namespace: "acme/production",
  createdAt: "2026-11-28T02:00:00.000Z",
  engine: "postgres",
  serverVersion: "18.6",
  toolVersion: "pg_dump (PostgreSQL) 18.6",
  format: "pg-custom",
  consistency: "transaction-snapshot",
  artifact: {
    key: "acme/production/snapshots/2026-11-28T02-00-00Z_1a2b3c4d/database.dump",
    size: 10,
    sha256: "a".repeat(64),
  },
});

postQuantumSuite("native post-quantum age keys", () => {
  test("accepts a post-quantum recipient and rejects damaged ones without echoing them", async () => {
    const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "payload-backups-pq-test-"));
    try {
      const { recipient } = await generateIdentity(dir, "pq", { postQuantum: true });
      expect(recipient.startsWith("age1pq1")).toBe(true);
      expect(parseRecipients([recipient])).toEqual([recipient]);
      const flipped = `${recipient.slice(0, -1)}${recipient.endsWith("q") ? "p" : "q"}`;
      for (const bad of [flipped, recipient.slice(0, -10), `${recipient}qqqqq`, "age1pq1qqqqqq"]) {
        let message = "";
        try {
          parseRecipients([bad]);
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toContain("encryption.recipients[0]");
        expect(message).not.toContain(bad);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("encrypts to several post-quantum recipients and refuses to mix kinds", async () => {
    const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "payload-backups-pq-test-"));
    try {
      const first = await generateIdentity(dir, "pq1", { postQuantum: true });
      const second = await generateIdentity(dir, "pq2", { postQuantum: true });
      const classic = await generateIdentity(dir, "classic");
      expect(() => parseRecipients([first.recipient, classic.recipient])).toThrow(
        "cannot mix post-quantum",
      );
      const plain = join(dir, "plain.bin");
      const data = randomBytes(100_000);
      await writeFile(plain, data);
      const out = join(dir, "out.age");
      await encryptFile(plain, out, parseRecipients([first.recipient, second.recipient]));
      for (const [name, key] of [
        ["first", first],
        ["second", second],
      ] as const) {
        const restored = join(dir, `${name}.restored`);
        await decryptFile(out, restored, key.identity);
        expect(sha256(await readFile(restored))).toBe(sha256(data));
      }
      const error = await decryptFile(out, join(dir, "x"), classic.identity).catch((e) => e);
      expect((error as EncryptionError).code).toBe("identity-mismatch");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
