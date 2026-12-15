import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { listPostgresArchive } from "../src/adapters/database/postgres.js";
import { readState } from "../src/core/coordination.js";
import {
  createSnapshot,
  listSnapshots,
  restoreSnapshot,
  type SnapshotContext,
  SnapshotError,
  verifySnapshot,
} from "../src/core/snapshots.js";
import { recipientFingerprint } from "../src/encryption/age.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { ageSupportsPostQuantum, generateIdentity, type TestIdentity } from "./support/age-keys.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

const run = promisify(execFile);
const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const suite = suiteWith(
  missingPrerequisites(["age", "age-keygen", "psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]),
);
// Post-quantum keys need age 1.3 or later; without it that test is skipped, which is not a pass.
const postQuantum =
  missingPrerequisites(["age", "age-keygen"]).length === 0 && (await ageSupportsPostQuantum());
const CHILD = join(import.meta.dir, "support", "encryption-child.ts");
const CLI = join(import.meta.dir, "..", "src", "cli", "index.ts");
const NAMESPACE = "enc/pg";
const START = Date.parse("2026-11-28T02:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const psql = (url: string, sql: string) =>
  run("psql", ["--no-password", "-v", "ON_ERROR_STOP=1", "-tAX", "-c", sql, url]);

const withDb = (name: string) => {
  const url = new URL(ADMIN_URL!);
  url.pathname = `/${name}`;
  return url.toString();
};

const countItems = async (url: string) =>
  Number((await psql(url, "select count(*) from items")).stdout.trim());

const isEmpty = async (url: string) =>
  (
    await psql(
      url,
      "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace " +
        "where c.relkind in ('r','p') and n.nspname not in ('pg_catalog','information_schema')",
    )
  ).stdout.trim() === "0";

/** Runs the CLI as a separate process. Returns the exit code and both streams. */
const cli = (args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env }, (error, stdout, stderr) => {
      resolve({
        code: error ? Number((error as { code?: unknown }).code ?? 1) : 0,
        stdout,
        stderr,
      });
    });
  });

suite("encrypted snapshots against a real PostgreSQL database", () => {
  const suffix = randomBytes(4).toString("hex");
  const sourceName = `d_enc_src_${suffix}`;
  const targetName = `d_enc_tgt_${suffix}`;
  let root: string;
  let scratch: string;
  let savedTmp: string | undefined;
  let first: TestIdentity;
  let recovery: TestIdentity;
  let outsider: TestIdentity;
  let rotated: TestIdentity;
  let source: string;
  let target: string;
  let clock = START;
  let ctx: SnapshotContext;

  /** One snapshot per day so retention keeps every snapshot the test relies on. */
  const snapshotWith = (recipients?: string[]) => {
    clock += DAY;
    const context: SnapshotContext = {
      storage: createFilesystemStorage(root, NAMESPACE),

      now: () => new Date(clock),
      ...(recipients && { encryption: { recipients } }),
    };
    return createSnapshot(context, { connectionString: source });
  };

  const freshTarget = async () => {
    await psql(ADMIN_URL!, `drop database if exists ${targetName} with (force)`);
    await psql(ADMIN_URL!, `create database ${targetName}`);
  };

  const captureError = async (work: Promise<unknown>): Promise<unknown> =>
    work.then(
      () => undefined,
      (error: unknown) => error,
    );

  beforeAll(async () => {
    savedTmp = process.env.TMPDIR;
    scratch = await mkdtemp(join(savedTmp ?? tmpdir(), "payload-backups-enc-pg-"));
    // Every work directory of this suite lands here, so leftovers can be counted.
    process.env.TMPDIR = scratch;
    root = join(scratch, "storage");
    first = await generateIdentity(scratch, "first");
    recovery = await generateIdentity(scratch, "recovery");
    outsider = await generateIdentity(scratch, "outsider");
    rotated = await generateIdentity(scratch, "rotated");
    await psql(ADMIN_URL!, `drop database if exists ${sourceName} with (force)`);
    await psql(ADMIN_URL!, `create database ${sourceName}`);
    source = withDb(sourceName);
    target = withDb(targetName);
    await psql(
      source,
      "create table items(id int primary key, label text); insert into items values (1,'alpha'),(2,'beta')",
    );
    ctx = { storage: createFilesystemStorage(root, NAMESPACE) };
  });

  afterAll(async () => {
    await psql(ADMIN_URL!, `drop database if exists ${sourceName} with (force)`);
    await psql(ADMIN_URL!, `drop database if exists ${targetName} with (force)`);
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    await rm(scratch, { recursive: true, force: true });
  });

  test("unencrypted snapshots keep the existing manifest and archive format", async () => {
    const manifest = await snapshotWith();
    expect("encryption" in manifest).toBe(false);
    await listPostgresArchive(
      join(root, ...`${NAMESPACE}/snapshots/${manifest.snapshotId}/database.dump`.split("/")),
    );
    expect(
      await readdir(scratch).then((names) =>
        names.filter((n) => n.startsWith("payload-backups-work-")),
      ),
    ).toEqual([]);
  });

  test("the stored artifact is ciphertext with ciphertext size, hash and recipient metadata", async () => {
    const manifest = await snapshotWith([first.recipient, recovery.recipient]);
    expect(manifest.encryption).toEqual({
      format: "age-v1",
      recipientCount: 2,
      recipientFingerprints: [
        recipientFingerprint(first.recipient),
        recipientFingerprint(recovery.recipient),
      ],
    });
    const stored = join(root, ...manifest.artifact.key.split("/"));
    const bytes = await readFile(stored);
    expect(bytes.subarray(0, 24).toString("latin1")).toBe("age-encryption.org/v1\n->");
    expect((await stat(stored)).size).toBe(manifest.artifact.size);
    await expect(listPostgresArchive(stored)).rejects.toThrow("archive");
    // Capacity: the committed bytes and the physical listing both use the stored ciphertext size.
    const { state } = await readState(ctx.storage, NAMESPACE);
    expect(state.snapshots[manifest.snapshotId]?.bytes).toBe(manifest.artifact.size);
    const listing = await listSnapshots(ctx);
    const record = listing.completed.find((r) => r.manifest.snapshotId === manifest.snapshotId);
    expect(record?.storedBytes).toBe(
      manifest.artifact.size +
        (
          await stat(
            join(root, ...`${NAMESPACE}/snapshots/${manifest.snapshotId}/manifest.json`.split("/")),
          )
        ).size,
    );
  });

  test("verify checks the ciphertext hash without an identity", async () => {
    const manifest = await snapshotWith([first.recipient, recovery.recipient]);
    expect((await verifySnapshot(ctx, manifest.snapshotId)).snapshotId).toBe(manifest.snapshotId);
  });

  test("restore without an identity is refused before the target is touched", async () => {
    const manifest = await snapshotWith([first.recipient, recovery.recipient]);
    await freshTarget();
    const error = await captureError(
      restoreSnapshot(ctx, manifest.snapshotId, { connectionString: target }),
    );
    expect(error).toBeInstanceOf(SnapshotError);
    expect((error as SnapshotError).code).toBe("identity-required");
    expect(await isEmpty(target)).toBe(true);
  });

  test("a wrong identity is refused without echoing it", async () => {
    const manifest = await snapshotWith([first.recipient, recovery.recipient]);
    await freshTarget();
    const error = (await captureError(
      restoreSnapshot(
        ctx,
        manifest.snapshotId,
        { connectionString: target },
        { identity: outsider.identity },
      ),
    )) as SnapshotError;
    expect(error.code).toBe("identity-mismatch");
    expect(error.message).not.toContain("AGE-SECRET-KEY");
    expect(await isEmpty(target)).toBe(true);
  });

  test("a corrupted stored artifact fails verification and restore, and restores nothing", async () => {
    const manifest = await snapshotWith([first.recipient]);
    const stored = join(root, ...manifest.artifact.key.split("/"));
    const bytes = await readFile(stored);
    bytes[Math.floor(bytes.length / 2)] ^= 0x01;
    await writeFile(stored, bytes);
    const verifyError = (await captureError(
      verifySnapshot(ctx, manifest.snapshotId),
    )) as SnapshotError;
    expect(verifyError.code).toBe("artifact-mismatch");
    await freshTarget();
    const restoreError = (await captureError(
      restoreSnapshot(
        ctx,
        manifest.snapshotId,
        { connectionString: target },
        { identity: first.identity },
      ),
    )) as SnapshotError;
    expect(restoreError.code).toBe("artifact-mismatch");
    expect(await isEmpty(target)).toBe(true);
  });

  test("the primary recipient and the recovery identity both restore", async () => {
    const manifest = await snapshotWith([first.recipient, recovery.recipient]);
    for (const identity of [first, recovery]) {
      await freshTarget();
      await restoreSnapshot(
        ctx,
        manifest.snapshotId,
        { connectionString: target },
        { identity: identity.identity },
      );
      expect(await countItems(target)).toBe(2);
    }
  });

  test.skipIf(!postQuantum)(
    "a post-quantum recipient backs up and restores real data; X25519 identities cannot restore it",
    async () => {
      const pqPrimary = await generateIdentity(scratch, "pq-primary", { postQuantum: true });
      const pqRecovery = await generateIdentity(scratch, "pq-recovery", { postQuantum: true });
      const manifest = await snapshotWith([pqPrimary.recipient, pqRecovery.recipient]);
      expect(manifest.encryption?.recipientCount).toBe(2);
      await verifySnapshot(ctx, manifest.snapshotId);
      for (const identity of [pqPrimary, pqRecovery]) {
        await freshTarget();
        await restoreSnapshot(
          ctx,
          manifest.snapshotId,
          { connectionString: target },
          { identity: identity.identity },
        );
        expect(await countItems(target)).toBe(2);
      }
      await freshTarget();
      const error = await captureError(
        restoreSnapshot(
          ctx,
          manifest.snapshotId,
          { connectionString: target },
          { identity: first.identity },
        ),
      );
      expect((error as SnapshotError).code).toBe("identity-mismatch");
      expect(await isEmpty(target)).toBe(true);
    },
  );

  test("rotation: a new recipient applies to new backups; old backups are not re-encrypted", async () => {
    const before = await snapshotWith([first.recipient]);
    const after = await snapshotWith([first.recipient, rotated.recipient]);
    // The old artifact and its manifest keep their bytes: nothing re-encrypts history.
    const again = await verifySnapshot(ctx, before.snapshotId);
    expect(again.artifact.sha256).toBe(before.artifact.sha256);
    expect(again.encryption?.recipientFingerprints).toEqual([
      recipientFingerprint(first.recipient),
    ]);
    await freshTarget();
    await restoreSnapshot(
      ctx,
      before.snapshotId,
      { connectionString: target },
      { identity: first.identity },
    );
    expect(await countItems(target)).toBe(2);
    expect(
      (await captureError(
        restoreSnapshot(
          ctx,
          before.snapshotId,
          { connectionString: target },
          { identity: rotated.identity },
        ),
      )) instanceof SnapshotError,
    ).toBe(true);
    await freshTarget();
    await restoreSnapshot(
      ctx,
      after.snapshotId,
      { connectionString: target },
      { identity: rotated.identity },
    );
    expect(await countItems(target)).toBe(2);
  });

  test("interrupted encryption leaves no committed snapshot and the next run sweeps the leftovers", async () => {
    const before = (await listSnapshots(ctx)).completed.length;
    // A small dump finishes before the poll below can see age, so this table makes encryption last.
    await psql(
      source,
      "create table big as select md5(i::text) || md5((i + 1)::text) as v from generate_series(1, 3000000) as i",
    );
    // The interrupted lease and the next simulated day must use the same clock.
    const child = spawn(
      process.execPath,
      [CHILD, root, NAMESPACE, source, first.recipient, String(clock)],
      {
        env: process.env,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const ageEncrypting = await new Promise<number>((resolve, reject) => {
      const deadline = Date.now() + 60_000;
      const poll = async () => {
        if (Date.now() > deadline) return reject(new Error("encryption never started"));
        const found = await run("pgrep", ["-P", String(child.pid), "-x", "age"]).then(
          (r) => Number(r.stdout.trim().split("\n")[0]),
          () => undefined,
        );
        if (found) return resolve(found);
        setTimeout(poll, 5);
      };
      void poll();
    });
    // SIGKILL skips every finally block: the parent dies first, then the orphaned age process.
    child.kill("SIGKILL");
    try {
      process.kill(ageEncrypting, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    await new Promise((resolve) => child.once("exit", resolve));
    await psql(source, "drop table big");

    expect((await listSnapshots(ctx)).completed.length).toBe(before);
    const leftovers = await readdir(scratch).then((n) =>
      n.filter((x) => x.startsWith("payload-backups-work-")),
    );
    expect(leftovers.length).toBe(1);
    const workDir = join(scratch, leftovers[0]!);
    expect((await stat(workDir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(workDir, "database.dump"))).mode & 0o777).toBe(0o600);

    // Age the orphan past the stale threshold, as a later run would see it.
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000);
    await utimes(workDir, old, old);
    await snapshotWith();
    expect(
      await readdir(scratch).then((n) => n.filter((x) => x.startsWith("payload-backups-work-"))),
    ).toEqual([]);
  }, 120_000);

  test("the CLI refuses an encrypted restore without an identity and reads one from an environment variable", async () => {
    const manifest = await snapshotWith([first.recipient]);
    await freshTarget();
    const base: NodeJS.ProcessEnv = { ...process.env, PAYLOAD_BACKUPS_TARGET_URL: target };
    delete base.PAYLOAD_BACKUPS_DATABASE_URL;
    const args = [
      "restore",
      manifest.snapshotId,
      "--storage-dir",
      root,
      "--namespace",
      NAMESPACE,
      "--yes",
      "--confirm-target",
      targetName,
    ];
    const refused = await cli(args, base);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("--identity");
    expect(refused.stdout + refused.stderr).not.toContain("AGE-SECRET-KEY");
    expect(await isEmpty(target)).toBe(true);

    const restored = await cli(["restore", ...args.slice(1), "--identity-env", "D_ENC_IDENTITY"], {
      ...base,
      D_ENC_IDENTITY: first.identity,
    });
    expect(restored.code).toBe(0);
    expect(await countItems(target)).toBe(2);
    expect(restored.stdout + restored.stderr).not.toContain("AGE-SECRET-KEY");
  });

  test("the CLI rejects a wrong identity and leaks nothing", async () => {
    const manifest = await snapshotWith([first.recipient]);
    await freshTarget();
    const identityFile = join(scratch, "outsider.txt");
    await writeFile(identityFile, outsider.identity, { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { ...process.env, PAYLOAD_BACKUPS_TARGET_URL: target };
    delete env.PAYLOAD_BACKUPS_DATABASE_URL;
    const result = await cli(
      [
        "restore",
        manifest.snapshotId,
        "--storage-dir",
        root,
        "--namespace",
        NAMESPACE,
        "--identity",
        identityFile,
        "--yes",
        "--confirm-target",
        targetName,
      ],
      env,
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("does not match");
    expect(result.stdout + result.stderr).not.toContain("AGE-SECRET-KEY");
    expect(await isEmpty(target)).toBe(true);
  });
  test("the CLI restores into a database with the source dropped, given only an identity file", async () => {
    const manifest = await snapshotWith([first.recipient, recovery.recipient]);
    await psql(ADMIN_URL!, `drop database if exists ${sourceName} with (force)`);
    await freshTarget();
    const identityFile = join(scratch, "cli-recovery.txt");
    await writeFile(identityFile, recovery.identity, { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { ...process.env, PAYLOAD_BACKUPS_TARGET_URL: target };
    delete env.PAYLOAD_BACKUPS_DATABASE_URL;
    const result = await cli(
      [
        "restore",
        manifest.snapshotId,
        "--storage-dir",
        root,
        "--namespace",
        NAMESPACE,
        "--identity",
        identityFile,
        "--yes",
        "--confirm-target",
        targetName,
      ],
      env,
    );
    expect(result.code).toBe(0);
    expect(await countItems(target)).toBe(2);
    expect(result.stdout + result.stderr).not.toContain("AGE-SECRET-KEY");
  });
});
