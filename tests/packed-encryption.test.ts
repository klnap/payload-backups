import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { SETUP_BUDGET_MS, setupExec } from "./support/setup-exec.js";
import { generateIdentity, type TestIdentity } from "./support/age-keys.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

// Packed-artifact encryption check. Packs this package, installs the tarball into a fresh Payload
// consumer using the repository's pinned Payload host peers, and drives encryption only through
// the installed public API and CLI: the
// plugin's queue path, verifySnapshotRestore, and payload-backups. Row counts and checksums are computed here,
// from the rows the test seeds, never from the implementation's output.
const run = promisify(execFile);
const REPO = join(import.meta.dir, "..");
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const ENV = { ...process.env, CI: "1" };
const SECRET = "packed-consumer-test-secret-not-for-production";
const ENCRYPTED_NS = "packed/enc";
const PLAIN_NS = "packed/plain";
const SUFFIX = randomBytes(4).toString("hex");

const suite = suiteWith(
  missingPrerequisites(
    ["age", "age-keygen", "pg_dump", "pg_restore", "psql"],
    ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"],
  ),
);

/** Rows seeded through the consumer's Payload instance. Zero-padded names keep sort order stable. */
const ROWS = Array.from({ length: 40 }, (_, index) => ({
  name: `item-${String(index + 1).padStart(3, "0")}`,
  qty: ((index * 37) % 101) + 1,
}));
const EXPECTED_LINES = ROWS.map((row) => `${row.name}|${row.qty}`).sort();
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const EXPECTED_CHECKSUM = sha256(EXPECTED_LINES.join("\n"));

type Captured = { code: number; stdout: string; stderr: string };
type FlowResult = {
  ok: boolean;
  snapshotId?: string;
  level?: string;
  snapshots?: string[];
  code?: string;
  message?: string;
};

/**
 * Consumer application, written into the installed consumer. It uses only the package's exports and
 * payload. The filesystem adapter is not exported by the package, so the consumer defines its own
 * directory adapter that implements the exported BackupStorageAdapter contract.
 */
const CONSUMER_FLOW = `
import { createHash, randomBytes } from "node:crypto";
import { copyFile, link, mkdir, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { postgresAdapter } from "@payloadcms/db-postgres";
import {
  BACKUP_JOB_QUEUE,
  BackupStorageError,
  backups,
  listBackups,
  queueBackup,
  verifySnapshotRestore,
} from "@klnap/payload-backups";
import { buildConfig, createLocalReq, getPayload } from "payload";

const KEY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._=-]*$/;
const notFound = (error) => error.code === "ENOENT";

const directoryStorage = (root, namespace) => {
  const pathOf = (key) => {
    const segments = key.split("/");
    if (!segments.every((segment) => KEY_SEGMENT.test(segment))) {
      throw new BackupStorageError("invalid-key", "Invalid storage key.");
    }
    return join(root, ...segments);
  };
  // The ETag is the content hash. A coordination read needs it to make a compare-and-swap.
  const infoOf = async (key) => {
    const bytes = await readFile(pathOf(key));
    return { key, size: bytes.length, etag: createHash("sha256").update(bytes).digest("hex") };
  };
  return {
    name: "consumer-directory",
    namespace,
    coordinationSafe: true,
    async put(key, sourceFile, options = {}) {
      const target = pathOf(key);
      await mkdir(dirname(target), { recursive: true });
      const temp = join(dirname(target), ".tmp-" + randomBytes(8).toString("hex"));
      await copyFile(sourceFile, temp);
      if (options.ifMatch !== undefined) {
        // Compare-and-swap: replace only when the current content hash equals the base ETag.
        try {
          const current = (await infoOf(key)).etag;
          if (current !== options.ifMatch) throw new BackupStorageError("changed", "Key changed.");
          await rename(temp, target);
          return infoOf(key);
        } catch (error) {
          await rm(temp, { force: true });
          if (error.code === "ENOENT") throw new BackupStorageError("changed", "Key changed.");
          throw error;
        }
      }
      try {
        await link(temp, target);
      } catch (error) {
        if (error.code === "EEXIST") throw new BackupStorageError("exists", "Key already exists.");
        throw error;
      } finally {
        await rm(temp, { force: true });
      }
      return infoOf(key);
    },
    async get(key, destinationFile) {
      // Storage contract: an absent key is not-found, never a raw filesystem error.
      await copyFile(pathOf(key), destinationFile).catch((error: unknown) => {
        if (notFound(error)) throw new BackupStorageError("not-found", "Storage key " + key + " does not exist.");
        throw error;
      });
      return infoOf(key);
    },
    async stat(key) {
      try {
        return await infoOf(key);
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async *list(prefix) {
      const walk = async function* (dir) {
        for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) yield* walk(path);
          else if (!entry.name.startsWith(".tmp-")) yield path;
        }
      };
      for await (const file of walk(pathOf(prefix.replace(/\\/$/, "")))) {
        yield { key: relative(root, file).split(sep).join("/"), size: (await stat(file)).size };
      }
    },
    async delete(key) {
      await rm(pathOf(key), { force: true });
    },
  };
};

const emit = (result) => process.stdout.write("RESULT " + JSON.stringify(result) + "\\n");
const [command, root, namespace, ...args] = process.argv.slice(2);
const storage = directoryStorage(root, namespace);

if (command === "verify-restore") {
  const [id, connectionString, identityFile] = args;
  const identity = identityFile === "-" ? undefined : await readFile(identityFile, "utf8");
  try {
    const verification = await verifySnapshotRestore({ storage }, id, {
      server: { connectionString },
      identity,
    });
    emit({ ok: true, ...verification });
  } catch (error) {
    emit({ ok: false, code: error.code ?? "unknown", message: error.message });
  }
  process.exit(0);
}

const sourceUrl = args[0];
// Recipients are public keys, passed only by the backup command.
const recipients = command === "backup" ? args.slice(1) : [];
const payload = await getPayload({
  config: await buildConfig({
    secret: "${SECRET}",
    telemetry: false,
    db: postgresAdapter({ pool: { connectionString: sourceUrl }, push: true }),
    collections: [
      {
        slug: "items",
        fields: [
          { name: "name", type: "text", required: true },
          { name: "qty", type: "number", required: true },
        ],
      },
    ],
    plugins: [
      backups({
        storage,
        access: { manage: () => true, download: () => true },
        encryption: recipients.length > 0 ? { recipients } : undefined,
      }),
    ],
  }),
});

if (command === "seed") {
  for (const row of JSON.parse(args[1] ?? "[]")) {
    await payload.create({ collection: "items", data: row, overrideAccess: true });
  }
  emit({ ok: true });
} else if (command === "backup") {
  const req = await createLocalReq({}, payload);
  await queueBackup(payload, { req });
  await payload.jobs.run({ queue: BACKUP_JOB_QUEUE, overrideAccess: true });
  const jobs = await payload.find({ collection: "payload-jobs", overrideAccess: true, depth: 0 });
  const records = await listBackups(payload, { req });
  emit({
    ok: jobs.docs.every((job) => !job.hasError),
    snapshots: records.map((record) => record.manifest.snapshotId),
    jobErrors: jobs.docs.filter((job) => job.hasError).length,
    jobError: JSON.stringify(jobs.docs.filter((job) => job.hasError).map((job) => job.log ?? null)).slice(0, 1500),
  });
}
process.exit(0);
`;

/** Runs a command and resolves with its exit code and streams. Never rejects on a non-zero exit. */
const capture = (
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = ENV,
): Promise<Captured> =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { cwd, env, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });

const psql = async (url: string, sql: string): Promise<string> => {
  const { stdout } = await run(
    "psql",
    ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, url],
    { env: ENV },
  );
  return stdout;
};

const withDatabase = (name: string) => {
  const url = new URL(ADMIN_URL!);
  url.pathname = `/${name}`;
  return url.toString();
};

const createDatabase = async (name: string) => {
  await psql(ADMIN_URL!, `drop database if exists "${name}" with (force)`);
  await psql(ADMIN_URL!, `create database "${name}"`);
  return withDatabase(name);
};

const dropDatabase = (name: string) =>
  psql(ADMIN_URL!, `drop database if exists "${name}" with (force)`);

/** True when the database has no user relations. */
const isEmpty = async (url: string) =>
  (
    await psql(
      url,
      "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace " +
        "where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema')",
    )
  ).trim() === "0";

/** Row count and checksum of the seeded table, computed from the database's own rows. */
const readItems = async (url: string) => {
  const count = Number((await psql(url, "select count(*) from items")).trim());
  const lines = (await psql(url, "select name || '|' || qty from items order by name"))
    .split("\n")
    .filter((line) => line.length > 0);
  return { count, checksum: sha256(lines.join("\n")) };
};

const result = (captured: Captured): FlowResult => {
  const line = captured.stdout
    .split("\n")
    .filter((text) => text.startsWith("RESULT "))
    .pop();
  if (!line)
    throw new Error(`consumer printed no RESULT line. stderr: ${captured.stderr.slice(0, 2000)}`);
  return JSON.parse(line.slice("RESULT ".length)) as FlowResult;
};

suite("packed package: encryption through the public API and installed CLI", () => {
  let tmp: string;
  let consumer: string;
  let cliBin: string;
  let storageRoot: string;
  let source: string;
  let sourceName: string;
  let primary: TestIdentity;
  let recovery: TestIdentity;
  let outsider: TestIdentity;
  let primaryFile: string;
  let recoveryFile: string;
  let outsiderFile: string;
  let encryptedId: string;
  let plainId: string;
  let encryptedArtifact: string;
  const targets: string[] = [];

  const flow = (args: string[]) => capture("bun", ["flow.ts", ...args], consumer);

  const restore = (
    id: string,
    targetUrl: string,
    identityFile?: string,
    namespace = ENCRYPTED_NS,
  ) =>
    capture(
      "node",
      [
        cliBin,
        "restore",
        id,
        "--storage-dir",
        storageRoot,
        "--namespace",
        namespace,
        "--yes",
        "--confirm-target",
        decodeURIComponent(new URL(targetUrl).pathname.slice(1)),
        "--json",
        ...(identityFile ? ["--identity", identityFile] : []),
      ],
      consumer,
      { ...ENV, PAYLOAD_BACKUPS_TARGET_URL: targetUrl },
    );

  const newTarget = async (label: string) => {
    const name = `e_pk_${SUFFIX}_${label}`;
    targets.push(name);
    return createDatabase(name);
  };

  beforeAll(async () => {
    const budget = AbortSignal.timeout(SETUP_BUDGET_MS);
    tmp = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "pb-packed-enc-"));
    let tarball: string;
    if (process.env.PAYLOAD_BACKUPS_TEST_TARBALL) {
      tarball = resolve(process.env.PAYLOAD_BACKUPS_TEST_TARBALL);
    } else {
      await setupExec(budget, "bun", ["run", "build"], { cwd: REPO, env: ENV });
      const pack = join(tmp, "pack");
      await mkdir(pack);
      await setupExec(budget, "bun", ["pm", "pack", "--destination", pack], {
        cwd: REPO,
        env: ENV,
      });
      tarball = join(pack, (await readdir(pack)).find((name) => name.endsWith(".tgz")) ?? "");
    }

    consumer = join(tmp, "consumer");
    await mkdir(consumer);
    await writeFile(
      join(consumer, "package.json"),
      '{"name":"consumer","private":true,"type":"module"}\n',
    );
    await setupExec(
      budget,
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps", tarball],
      { cwd: consumer, env: ENV },
    );
    await symlink(
      join(REPO, "node_modules/payload"),
      join(consumer, "node_modules/payload"),
      "dir",
    );
    const payloadcmsScope = join(consumer, "node_modules/@payloadcms");
    await mkdir(payloadcmsScope, { recursive: true });
    await symlink(
      join(REPO, "node_modules/@payloadcms/db-postgres"),
      join(payloadcmsScope, "db-postgres"),
      "dir",
    );
    await writeFile(join(consumer, "flow.ts"), CONSUMER_FLOW);
    cliBin = join(consumer, "node_modules", ".bin", "payload-backups");

    storageRoot = join(tmp, "storage");
    await mkdir(storageRoot);
    const keys = join(tmp, "keys");
    await mkdir(keys);
    primary = await generateIdentity(keys, "primary");
    recovery = await generateIdentity(keys, "recovery");
    outsider = await generateIdentity(keys, "outsider");
    primaryFile = join(keys, "primary.txt");
    recoveryFile = join(keys, "recovery.txt");
    outsiderFile = join(keys, "outsider.txt");

    sourceName = `e_pk_src_${SUFFIX}`;
    source = await createDatabase(sourceName);
    const seeded = await flow(["seed", storageRoot, ENCRYPTED_NS, source, JSON.stringify(ROWS)]);
    expect(seeded.code).toBe(0);

    const encrypted = result(
      await flow([
        "backup",
        storageRoot,
        ENCRYPTED_NS,
        source,
        primary.recipient,
        recovery.recipient,
      ]),
    );
    expect(encrypted, JSON.stringify(encrypted)).toMatchObject({ ok: true });
    encryptedId = encrypted.snapshots?.[0] ?? "";

    const plain = result(await flow(["backup", storageRoot, PLAIN_NS, source]));
    expect(plain.ok).toBe(true);
    plainId = plain.snapshots?.[0] ?? "";

    // The source is gone before any restore, so every restore reads only from storage.
    await dropDatabase(sourceName);
  }, 900_000);

  afterAll(async () => {
    for (const name of targets) await dropDatabase(name).catch(() => undefined);
    await dropDatabase(sourceName).catch(() => undefined);
    if (tmp) await rm(tmp, { recursive: true, force: true });
  });

  test("the encrypted artifact is age ciphertext and the manifest holds only public metadata", async () => {
    expect(encryptedId).not.toBe("");
    const snapshotDir = join(storageRoot, ENCRYPTED_NS, "snapshots", encryptedId);
    encryptedArtifact = join(snapshotDir, "database.dump");
    const head = (await readFile(encryptedArtifact)).subarray(0, 24).toString("utf8");
    expect(head.split("\n")[0]).toBe("age-encryption.org/v1");

    const manifestText = await readFile(join(snapshotDir, "manifest.json"), "utf8");
    const manifest = JSON.parse(manifestText) as {
      encryption?: { format: string; recipientCount: number; recipientFingerprints: string[] };
    };
    expect(manifest.encryption?.format).toBe("age-v1");
    expect(manifest.encryption?.recipientCount).toBe(2);
    expect(manifest.encryption?.recipientFingerprints).toEqual([
      sha256(primary.recipient),
      sha256(recovery.recipient),
    ]);
    for (const secret of ["AGE-SECRET-KEY", primary.recipient, recovery.recipient]) {
      expect(manifestText).not.toContain(secret);
    }

    // The installed CLI verifies the stored ciphertext against the manifest without an identity.
    const verify = await capture(
      "node",
      [cliBin, "verify", encryptedId, "--storage-dir", storageRoot, "--namespace", ENCRYPTED_NS],
      consumer,
    );
    expect(verify.code).toBe(0);
  });

  test("the primary identity restores into an empty target and rows and checksum match", async () => {
    const target = await newTarget("primary");
    expect(await isEmpty(target)).toBe(true);
    const restored = await restore(encryptedId, target, primaryFile);
    expect(restored.code).toBe(0);
    expect(JSON.parse(restored.stdout)).toMatchObject({ restored: encryptedId });
    const items = await readItems(target);
    expect(items.count).toBe(ROWS.length);
    expect(items.checksum).toBe(EXPECTED_CHECKSUM);
  });

  test("the packed verification API restores an encrypted snapshot after the source is gone", async () => {
    if (!ADMIN_URL) throw new Error("Missing test PostgreSQL URL.");
    const verification = result(
      await flow([
        "verify-restore",
        storageRoot,
        ENCRYPTED_NS,
        encryptedId,
        ADMIN_URL,
        primaryFile,
      ]),
    );
    expect(verification).toEqual({ ok: true, snapshotId: encryptedId, level: "restore-verified" });
  });

  test("a missing identity is refused before the target is touched", async () => {
    const target = await newTarget("missing");
    const refused = await restore(encryptedId, target);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("is encrypted");
    expect(await isEmpty(target)).toBe(true);
  });

  test("a wrong identity is refused before the target is touched", async () => {
    const target = await newTarget("wrong");
    const refused = await restore(encryptedId, target, outsiderFile);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("identity does not match");
    expect(refused.stderr).not.toContain(outsider.identity.trim());
    expect(await isEmpty(target)).toBe(true);
  });

  test("the second recipient (recovery identity) restores into an empty target", async () => {
    const target = await newTarget("recovery");
    expect((await restore(encryptedId, target, recoveryFile)).code).toBe(0);
    expect(await readItems(target)).toEqual({ count: ROWS.length, checksum: EXPECTED_CHECKSUM });
  });

  test("the recovery identity restores after the primary identity is removed", async () => {
    await rm(primaryFile);
    const target = await newTarget("recovery-only");
    expect((await restore(encryptedId, target, recoveryFile)).code).toBe(0);
    expect(await readItems(target)).toEqual({ count: ROWS.length, checksum: EXPECTED_CHECKSUM });
  });

  test("unencrypted control: the plaintext dump restores without an identity and has no encryption field", async () => {
    const head = (
      await readFile(join(storageRoot, PLAIN_NS, "snapshots", plainId, "database.dump"))
    )
      .subarray(0, 5)
      .toString("latin1");
    expect(head).toBe("PGDMP");
    const manifest = JSON.parse(
      await readFile(join(storageRoot, PLAIN_NS, "snapshots", plainId, "manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    expect("encryption" in manifest).toBe(false);

    const target = await createDatabase(`e_pk_${SUFFIX}_plain`);
    targets.push(`e_pk_${SUFFIX}_plain`);
    const restored = await restore(plainId, target, undefined, PLAIN_NS);
    expect(restored.code).toBe(0);
    expect(await readItems(target)).toEqual({ count: ROWS.length, checksum: EXPECTED_CHECKSUM });
  });

  test("the installed CLI restores with the right identity and refuses the wrong one without key material", async () => {
    const good = await newTarget("cli-good");
    const restored = await restore(encryptedId, good, recoveryFile);
    expect(restored.code).toBe(0);
    expect(await readItems(good)).toEqual({ count: ROWS.length, checksum: EXPECTED_CHECKSUM });

    const bad = await newTarget("cli-bad");
    const wrong = await restore(encryptedId, bad, outsiderFile);
    expect(wrong.code).toBe(1);
    expect(await isEmpty(bad)).toBe(true);
    for (const output of [restored.stdout, restored.stderr, wrong.stdout, wrong.stderr]) {
      expect(output).not.toContain("AGE-SECRET-KEY");
    }
  });

  test("corrupted ciphertext is refused with artifact-mismatch and the target stays empty", async () => {
    const bytes = await readFile(encryptedArtifact);
    const middle = Math.floor(bytes.length / 2);
    bytes[middle] = bytes[middle]! ^ 0xff;
    await writeFile(encryptedArtifact, bytes);

    const target = await newTarget("corrupt");
    const refused = await restore(encryptedId, target, recoveryFile);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("artifact does not match its manifest");
    expect(await isEmpty(target)).toBe(true);
  });
});
