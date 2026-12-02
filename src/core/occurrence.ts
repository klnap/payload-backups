import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LeaseError } from "./coordination.js";
import type { BackupManifest } from "./manifest.js";
import { type BackupStorageAdapter, BackupStorageError } from "./storage.js";

export type BackupOccurrenceResult =
  | { status: "completed"; snapshotId: string; warnings: string[] }
  | { status: "skipped"; reason: "occurrence-already-handled" | "occurrence-in-progress" };

const CLAIM_WINDOW_MS = 6 * 60 * 60 * 1000;

const occurrenceKeys = (namespace: string, occurrenceKey: string) => {
  const digest = createHash("sha256").update(occurrenceKey).digest("hex");
  return {
    claim: `${namespace}/occurrences/${digest}`,
    done: `${namespace}/occurrences/${digest}.done`,
    failed: `${namespace}/occurrences/${digest}.failed`,
  };
};

const createMarker = async (storage: BackupStorageAdapter, key: string, content: string) => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-claim-"));
  try {
    const file = join(dir, "marker");
    await writeFile(file, content);
    await storage.put(key, file, { overwrite: false });
    return true;
  } catch (error) {
    if (error instanceof BackupStorageError && error.code === "exists") return false;
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const claimedAtMs = async (storage: BackupStorageAdapter, key: string) => {
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-claim-"));
  try {
    const file = join(dir, "marker");
    await storage.get(key, file);
    const parsed = JSON.parse(await readFile(file, "utf8")) as { claimedAt?: unknown };
    return typeof parsed.claimedAt === "string" ? Date.parse(parsed.claimedAt) : 0;
  } catch {
    return 0;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Runs an occurrence once across independent processes using the namespace's conditional storage writes. */
export const runBackupOccurrence = async (args: {
  storage: BackupStorageAdapter;
  occurrenceKey: string;
  run: (onWarning: (message: string) => void) => Promise<BackupManifest>;
}): Promise<BackupOccurrenceResult> => {
  if (!args.occurrenceKey || args.occurrenceKey.length > 512) {
    throw new Error("payload-backups: occurrenceKey must contain 1 to 512 characters.");
  }
  if (args.storage.coordinationSafe !== true) {
    throw new Error(
      `payload-backups: storage "${args.storage.name}" does not guarantee coordination safety, so backups are refused. See the recovery guide at https://github.com/klnap/payload-backups/blob/main/docs/recovery.md.`,
    );
  }
  const keys = occurrenceKeys(args.storage.namespace, args.occurrenceKey);
  if (await args.storage.stat(keys.done)) {
    return { status: "skipped", reason: "occurrence-already-handled" };
  }
  if (await args.storage.stat(keys.failed)) {
    throw new Error(
      "payload-backups: an earlier run of this occurrence failed. It is not retried automatically; inspect the failure and the namespace before re-running.",
    );
  }
  const claimContent = JSON.stringify({ claimedAt: new Date().toISOString() });
  if (!(await createMarker(args.storage, keys.claim, claimContent))) {
    if (Date.now() - (await claimedAtMs(args.storage, keys.claim)) < CLAIM_WINDOW_MS) {
      return { status: "skipped", reason: "occurrence-in-progress" };
    }
    throw new Error(
      "payload-backups: this occurrence was interrupted before it recorded completion. It is not retried automatically; inspect the namespace before re-running.",
    );
  }
  let manifest: BackupManifest;
  const warnings: string[] = [];
  try {
    manifest = await args.run((message) => warnings.push(message));
  } catch (error) {
    if (
      error instanceof LeaseError &&
      [
        "busy",
        "migration-required",
        "retention-policy-required",
        "retention-policy-conflict",
        "retention-policy-revision",
      ].includes(error.code)
    ) {
      await args.storage.delete(keys.claim).catch(() => undefined);
      throw error;
    }
    await createMarker(
      args.storage,
      keys.failed,
      JSON.stringify({ failedAt: new Date().toISOString() }),
    ).catch(() => undefined);
    throw error;
  }
  await createMarker(args.storage, keys.done, "").catch(() => undefined);
  return { status: "completed", snapshotId: manifest.snapshotId, warnings };
};
