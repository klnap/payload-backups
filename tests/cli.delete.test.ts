import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { listSnapshots, pinSnapshot } from "../src/core/snapshots.js";
import type { BackupStorageAdapter } from "../src/core/storage.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { snapshotIdAt, writeSyntheticSnapshot } from "./support/synthetic.js";

const run = promisify(execFile);
const CLI = join(import.meta.dir, "..", "src", "cli", "index.ts");
const NAMESPACE = "cli/delete";
const idOf = (day: number) => snapshotIdAt(`2026-11-${String(day).padStart(2, "0")}T02:00:00Z`);

type Result = { code: number; stdout: string; stderr: string };

const settle = (promise: Promise<{ stdout: string; stderr: string }>): Promise<Result> =>
  promise.then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e: { code: number; stdout: string; stderr: string }) => ({
      code: e.code,
      stdout: e.stdout,
      stderr: e.stderr,
    }),
  );

describe("payload-backups delete", () => {
  let dir: string;
  let storageDir: string;
  let storage: BackupStorageAdapter;
  const flags = () => ["--storage-dir", storageDir, "--namespace", NAMESPACE];

  /** Non-interactive: stdin is a pipe, so the prompt is never shown. */
  const cli = (args: string[]): Promise<Result> =>
    settle(run(process.execPath, [CLI, ...args, ...flags()]));

  const listed = async (): Promise<string[]> =>
    (await listSnapshots({ storage: { ...storage, namespace: NAMESPACE } })).completed.map(
      (r) => r.manifest.snapshotId,
    );

  /** Runs the CLI on a pseudo-terminal, so the prompt is shown and answered with `answer`. */
  const interactive = (id: string, answer: string): Promise<Result> =>
    settle(
      new Promise((resolve, reject) => {
        const command = `${process.execPath} ${CLI} delete ${id} ${flags().join(" ")}`;
        const child = execFile(
          "script",
          ["-qefc", command, "/dev/null"],
          (error, stdout, stderr) =>
            error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }),
        );
        child.stdin?.end(answer);
      }),
    );

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-cli-delete-"));
    storageDir = join(dir, "storage");
    storage = createFilesystemStorage(storageDir, NAMESPACE);
    for (const day of [20, 21, 22, 23, 24, 25]) {
      await writeSyntheticSnapshot(storage, dir, {
        namespace: NAMESPACE,
        id: idOf(day),
        createdAt: `2026-11-${String(day).padStart(2, "0")}T02:00:00.000Z`,
        bytes: 1_000,
      });
    }
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("without a terminal and without --yes the delete is refused with exit 2 and nothing changes", async () => {
    const result = await cli(["delete", idOf(21)]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Confirmation required");
    expect(result.stderr).toContain("--yes");
    expect(await listed()).toContain(idOf(21));
  });

  test("the interactive prompt shows the details and an empty answer is No", async () => {
    const result = await interactive(idOf(22), "\n");
    expect(result.stdout).toContain(`Snapshot: ${idOf(22)}`);
    expect(result.stdout).toContain(`Namespace: ${NAMESPACE}`);
    expect(result.stdout).toContain("Created: 2026-11-22T02:00:00.000Z");
    expect(result.stdout).toContain("Pinned: no");
    expect(result.stdout).toContain("This action is irreversible.");
    expect(result.code).toBe(2);
    // A pseudo-terminal merges stderr into stdout.
    expect(result.stdout).toContain("Not confirmed. Nothing changed.");
    expect(await listed()).toContain(idOf(22));
  });

  test("a pinned snapshot is refused with exit 2, even with --yes", async () => {
    await pinSnapshot({ storage: { ...storage, namespace: NAMESPACE } }, idOf(21));
    const result = await cli(["delete", idOf(21), "--yes"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("pinned");
    expect(await listed()).toContain(idOf(21));
  });

  test("one of the three newest completed snapshots is refused with exit 2, even with --yes", async () => {
    const result = await cli(["delete", idOf(25), "--yes"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("3 newest completed");
    expect(await listed()).toContain(idOf(25));
  });

  test("an unknown snapshot is refused with exit 2", async () => {
    const result = await cli(["delete", idOf(1), "--yes"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("No snapshot");
  });

  test("--yes deletes an eligible snapshot and reports it in JSON", async () => {
    const result = await cli(["delete", idOf(22), "--yes", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ deleted: idOf(22) });
    expect(await listed()).not.toContain(idOf(22));
  });

  test("the interactive prompt deletes after an explicit y", async () => {
    const result = await interactive(idOf(20), "y\n");
    expect(result.code).toBe(0);
    expect(await listed()).not.toContain(idOf(20));
  });
});
