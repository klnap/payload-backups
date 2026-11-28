#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  libpqEnvironment,
  redactedTarget,
  type PostgresSource,
} from "../adapters/database/postgres.js";
import {
  createSnapshot,
  listSnapshots,
  pinSnapshot,
  planPrune,
  pruneSnapshots,
  restoreSnapshot,
  type SnapshotContext,
  unpinSnapshot,
  verifySnapshot,
} from "../core/snapshots.js";
import { assertNamespace } from "../core/storage.js";
import { createFilesystemStorage } from "../storage/filesystem.js";

const USAGE = `Usage: payload-backups <command> [options]

Commands:
  list                      List completed snapshots
  create                    Create a snapshot of the source database
  verify <id>               Verify a snapshot's integrity and archive readability
  prune [--dry-run]         Apply the retention policy (or only show the plan)
  pin <id> | unpin <id>     Protect or unprotect a snapshot
  restore <id> --confirm-target <database>
                            Restore into an empty target database

Options:
  --storage-dir <path>      Filesystem storage root (env: PAYLOAD_BACKUPS_STORAGE_DIR)
  --namespace <ns>          Installation namespace (env: PAYLOAD_BACKUPS_NAMESPACE)
  --max-bytes <n>           Optional storage budget in decimal bytes (create only)
  --json                    Machine-readable output

Environment:
  PAYLOAD_BACKUPS_DATABASE_URL   Source database for create (restore uses PAYLOAD_BACKUPS_TARGET_URL)
  PAYLOAD_BACKUPS_TARGET_URL     Restore target. Must name an empty database.

Exit codes: 0 success, 1 operation failed, 2 usage error.
`;

class UsageError extends Error {}

const fail = (message: string): never => {
  throw new UsageError(message);
};

const requireEnv = (name: string): string => {
  const value = process.env[name];
  return value && value.length > 0 ? value : fail(`${name} is not set.`);
};

const parsed = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        "storage-dir": { type: "string" },
        namespace: { type: "string" },
        "max-bytes": { type: "string" },
        "confirm-target": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : "Invalid arguments."}\n\n${USAGE}`,
    );
    process.exit(2);
  }
})();

const emit = (json: boolean, value: unknown, text: string) => {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
};

const contextFromOptions = (): SnapshotContext => {
  const root =
    parsed.values["storage-dir"] ??
    process.env.PAYLOAD_BACKUPS_STORAGE_DIR ??
    fail("--storage-dir is required.");
  const namespace =
    parsed.values.namespace ??
    process.env.PAYLOAD_BACKUPS_NAMESPACE ??
    fail("--namespace is required.");
  assertNamespace(namespace);
  const maxBytesRaw = parsed.values["max-bytes"];
  const maxBytes = maxBytesRaw === undefined ? undefined : Number(maxBytesRaw);
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) {
    fail("--max-bytes must be a positive integer.");
  }
  return { storage: createFilesystemStorage(root), namespace, maxBytes };
};

const positional = (index: number, name: string): string =>
  parsed.positionals[index] ?? fail(`Missing <${name}>.`);

const main = async (): Promise<number> => {
  if (parsed.values.help || parsed.positionals.length === 0) {
    process.stdout.write(USAGE);
    return parsed.values.help ? 0 : 2;
  }
  const [command] = parsed.positionals;
  const json = parsed.values.json;
  const ctx = contextFromOptions();

  switch (command) {
    case "list": {
      const { completed, incomplete } = await listSnapshots(ctx);
      const rows = completed.map((r) => ({
        id: r.manifest.snapshotId,
        createdAt: r.manifest.createdAt,
        bytes: r.manifest.artifact.size,
        pinned: r.pinned,
      }));
      emit(
        json,
        { snapshots: rows, incomplete: incomplete.map((i) => i.id) },
        rows.length === 0
          ? "No completed snapshots."
          : rows
              .map((r) => `${r.id}  ${r.createdAt}  ${r.bytes} bytes${r.pinned ? "  pinned" : ""}`)
              .join("\n") +
              (incomplete.length
                ? `\nIncomplete (not restorable, cleanup pending): ${incomplete.length}`
                : ""),
      );
      return 0;
    }
    case "create": {
      const url = requireEnv("PAYLOAD_BACKUPS_DATABASE_URL");
      const source: PostgresSource = { connectionString: url };
      const manifest = await createSnapshot(ctx, source);
      emit(
        json,
        {
          id: manifest.snapshotId,
          bytes: manifest.artifact.size,
          sha256: manifest.artifact.sha256,
        },
        `Created ${manifest.snapshotId} (${manifest.artifact.size} bytes).`,
      );
      return 0;
    }
    case "verify": {
      const manifest = await verifySnapshot(ctx, positional(1, "id"));
      emit(json, { id: manifest.snapshotId, verified: true }, `Verified ${manifest.snapshotId}.`);
      return 0;
    }
    case "prune": {
      if (parsed.values["dry-run"]) {
        const plan = await planPrune(ctx);
        const bytes = plan.delete.reduce((sum, r) => sum + r.storedBytes, 0);
        emit(
          json,
          { delete: plan.delete.map((r) => r.manifest.snapshotId), reclaimableBytes: bytes },
          plan.delete.length
            ? `Would delete ${plan.delete.length} snapshot(s), reclaiming ${bytes} bytes:\n${plan.delete.map((r) => r.manifest.snapshotId).join("\n")}`
            : "Nothing to prune.",
        );
        return 0;
      }
      const removed = await pruneSnapshots(ctx);
      emit(
        json,
        { deleted: removed },
        removed.length ? `Deleted ${removed.length} snapshot(s).` : "Nothing to prune.",
      );
      return 0;
    }
    case "pin": {
      await pinSnapshot(ctx, positional(1, "id"));
      emit(json, { pinned: parsed.positionals[1] }, `Pinned ${parsed.positionals[1]}.`);
      return 0;
    }
    case "unpin": {
      await unpinSnapshot(ctx, positional(1, "id"));
      emit(json, { unpinned: parsed.positionals[1] }, `Unpinned ${parsed.positionals[1]}.`);
      return 0;
    }
    case "restore": {
      const id = positional(1, "id");
      const targetUrl = requireEnv("PAYLOAD_BACKUPS_TARGET_URL");
      const target = { connectionString: targetUrl };
      const database = libpqEnvironment(targetUrl).PGDATABASE;
      const confirm = parsed.values["confirm-target"];
      if (!database || confirm !== database) {
        fail(
          `Refusing to restore: pass --confirm-target ${database ?? "<database>"} to confirm the target database.`,
        );
      }
      const manifest = await restoreSnapshot(ctx, id, target);
      emit(
        json,
        { restored: manifest.snapshotId, target: redactedTarget(targetUrl) },
        `Restored ${manifest.snapshotId} into ${redactedTarget(targetUrl)}.`,
      );
      return 0;
    }
    default:
      return fail(`Unknown command "${command}".`);
  }
};

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`payload-backups: ${message}\n`);
    process.exitCode = 1;
  },
);
