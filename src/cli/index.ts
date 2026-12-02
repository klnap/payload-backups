#!/usr/bin/env node
import { access, link, mkdtemp, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  isEmptyPostgresDatabase,
  libpqEnvironment,
  type PostgresSource,
  redactedTarget,
} from "../adapters/database/postgres.js";
import { CloudflareError } from "../cloudflare/errors.js";
import {
  DEFAULT_DIRECTORY,
  DEFAULT_WORKER_NAME,
  generateCloudflareProject,
} from "../cloudflare/generator.js";
import {
  adoptRetentionPolicy,
  clearRestoreHold,
  getRetentionPolicy,
  setRetentionPolicy,
  SNAPSHOT_ID,
} from "../core/coordination.js";
import { type BackupManifest, type ManifestSigningOptions, sha256File } from "../core/manifest.js";
import { runBackupOccurrence } from "../core/occurrence.js";
import { applyReconcile, hasWork, needsOperator, planReconcile } from "../core/reconcile.js";
import {
  checkDeletion,
  cleanupIncomplete,
  createSnapshot,
  deleteSnapshot,
  listSnapshots,
  pinSnapshot,
  planCleanup,
  planPrune,
  pruneSnapshots,
  restoreSnapshot,
  type SnapshotContext,
  SnapshotError,
  type SnapshotRecord,
  unpinSnapshot,
  verifySnapshot,
} from "../core/snapshots.js";
import { assertNamespace } from "../core/storage.js";
import { runDoctor } from "../doctor/doctor.js";
import { parseRecipients } from "../encryption/age.js";
import { normalizeRetentionPolicy } from "../core/retention.js";
import {
  type GenerateGitHubActionsWorkflowResult,
  generateGitHubActionsWorkflow,
} from "../github/generator.js";
import { localCronBackupTrigger } from "../scheduler/providers.js";
import { createFilesystemStorage } from "../storage/filesystem.js";
import { cloudflareR2BackupStorage } from "../storage/r2/adapter.js";
import { confirmAction, isInteractive, UsageError } from "./prompt.js";
import { describeActions, renderReconcile } from "./reconcile-report.js";

const USAGE = `Usage: payload-backups <command> [options]

Commands:
  list                        List completed snapshots
  create                      Create a snapshot of the source database
  download <id> [--out <path>] [--force]
                              Write a verified copy of a snapshot's artifact
  verify <id>                 Verify a snapshot's integrity and archive readability
  pin <id> | unpin <id>       Protect or unprotect a snapshot
  delete <id>                 Irreversibly delete a committed snapshot (refused when pinned or
                              among the 3 newest completed snapshots)
  prune [--dry-run]           Apply the retention policy (or only show the plan)
  retention-policy show      Show the adopted namespace policy and revision
  retention-policy adopt --yes
                              Adopt the configured policy and migrate a legacy namespace
  retention-policy set --from-revision <n> --yes
                              Deliberately change policy after inspecting its current revision
  cleanup [--dry-run]         Abort expired reservations and remove orphaned uploads (or only show the plan)
  reconcile [--dry-run]       Classify unresolved storage obligations, then resolve the provably safe ones
                              (exit 1 when an operator must intervene; the plan prints each procedure)
  restore <id>                Offline restore into a fresh, isolated PostgreSQL database
  release-restore-hold <id> <token> --yes
                              Release a hold after confirming that its restore process has stopped
  doctor                      Read-only health checks
  init cloudflare [--name <name>] [--dir <dir>] [--overwrite]
                              Generate the Cloudflare scheduler Worker project (default name
                              payload-backups, default dir workers/payload-backups)
  init github-actions [--root <repo>] [--dir <app-path>] [--name <file>] [--path <workflow-path>] [--cron <expression>] [--runner ubuntu-24.04|ubuntu-latest]
                              Generate a non-destructive GitHub Actions workflow
  init local --cron <expression> --namespace <name>
                              Print a native crontab entry; does not edit your crontab

Options:
  --storage-dir <path>      Filesystem storage root (env: PAYLOAD_BACKUPS_STORAGE_DIR)
  --namespace <ns>          Installation namespace (env: PAYLOAD_BACKUPS_NAMESPACE)
  --max-bytes <n>           Optional storage budget in decimal bytes (create, doctor)
  --rpo-hours <hours>       Fail doctor when backup age exceeds this objective
  --occurrence-key <key>    Stable execution ID (create; retries of this request reuse it)
  --root <path>             Git repository root for init github-actions
  --runner <label>          GitHub runner label (ubuntu-24.04 default, or ubuntu-latest)
  --path <path>             Workflow path under .github/workflows/
  --confirm-target <name>   Restore only: the target database name, for scripts
  --identity <file>         Restore only: age identity file for an encrypted snapshot
  --identity-env <name>     Restore only: environment variable holding the age identity
  --yes, -y                 Skip the prompt. Never skips authorization or safety checks.
  --json                    Machine-readable output on stdout; errors on stderr as JSON

Environment:
  PAYLOAD_BACKUPS_DATABASE_URL   Source database for create
  PAYLOAD_BACKUPS_TARGET_URL     Restore target URL with an explicit host, user and database
  PAYLOAD_BACKUPS_R2_ACCOUNT_ID, PAYLOAD_BACKUPS_R2_BUCKET
  PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID, PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY
  PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS  Optional whitespace-separated age recipients
  PAYLOAD_BACKUPS_MAX_BYTES              Optional capacity budget in decimal bytes
  PAYLOAD_BACKUPS_RETENTION              Optional JSON object with daily, weekly, monthly counts

Exit codes: 0 success, 1 operation failed, 2 usage error or refused.
`;

const parsed = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        "storage-dir": { type: "string" },
        namespace: { type: "string" },
        "max-bytes": { type: "string" },
        "from-revision": { type: "string" },
        "rpo-hours": { type: "string" },
        "occurrence-key": { type: "string" },
        "confirm-target": { type: "string" },
        identity: { type: "string" },
        "identity-env": { type: "string" },
        "dry-run": { type: "boolean", default: false },
        yes: { type: "boolean", short: "y", default: false },
        force: { type: "boolean", default: false },
        out: { type: "string" },
        dir: { type: "string" },
        "target-dir": { type: "string" },
        root: { type: "string" },
        path: { type: "string" },
        cron: { type: "string" },
        runner: { type: "string" },
        name: { type: "string" },
        overwrite: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    process.stderr.write(
      `payload-backups: ${error instanceof Error ? error.message : "Invalid arguments."}\nRun payload-backups --help for usage.\n`,
    );
    process.exit(2);
  }
})();
const { values, positionals } = parsed;
const json = values.json;

const say = (text: string) => {
  if (!json) process.stdout.write(`${text}\n`);
};

const emit = (value: unknown, text: string) => {
  process.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
};

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new UsageError(`${name} is not set.`);
  return value;
};

const requireConfigured = (value: string | undefined, name: string): string => {
  if (!value) throw new UsageError(`${name} is not set.`);
  return value;
};

const manifestSigningFromEnv = (): ManifestSigningOptions | undefined => {
  const publicKey = process.env.PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY;
  const privateKey = process.env.PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY || undefined;
  let trustedPublicKeys: string[] | undefined;
  try {
    const raw = process.env.PAYLOAD_BACKUPS_MANIFEST_TRUSTED_PUBLIC_KEYS;
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed) || !parsed.every((key) => typeof key === "string"))
        throw new Error();
      trustedPublicKeys = parsed;
    }
  } catch {
    throw new UsageError(
      "PAYLOAD_BACKUPS_MANIFEST_TRUSTED_PUBLIC_KEYS must be a JSON array of PEM public keys.",
    );
  }
  if (!publicKey && privateKey) {
    throw new UsageError(
      "PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY requires PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY.",
    );
  }
  if (!publicKey && trustedPublicKeys?.length)
    throw new UsageError("Historical trusted keys require PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY.");
  return publicKey ? { publicKey, privateKey, trustedPublicKeys } : undefined;
};

const retentionFromEnv = () => {
  const raw = process.env.PAYLOAD_BACKUPS_RETENTION;
  if (raw === undefined || raw === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new UsageError("PAYLOAD_BACKUPS_RETENTION must contain a valid JSON policy object.");
  }
  try {
    return normalizeRetentionPolicy(value);
  } catch (error) {
    throw new UsageError(
      `Invalid PAYLOAD_BACKUPS_RETENTION: ${error instanceof Error ? error.message : "invalid policy"}`,
    );
  }
};

const contextFromOptions = (): SnapshotContext => {
  const root = values["storage-dir"] ?? process.env.PAYLOAD_BACKUPS_STORAGE_DIR;
  const r2 = {
    accountId: process.env.PAYLOAD_BACKUPS_R2_ACCOUNT_ID,
    bucket: process.env.PAYLOAD_BACKUPS_R2_BUCKET,
    accessKeyId: process.env.PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY,
  };
  const r2Configured = Object.values(r2).some(Boolean);
  if (root && r2Configured) {
    throw new UsageError(
      "Choose --storage-dir or configure all PAYLOAD_BACKUPS_R2_* values, not both.",
    );
  }
  if (!root && !r2Configured) {
    throw new UsageError(
      "--storage-dir is required unless all four PAYLOAD_BACKUPS_R2_* values are set.",
    );
  }
  if (r2Configured && Object.values(r2).some((value) => !value)) {
    throw new UsageError("All four PAYLOAD_BACKUPS_R2_* values must be set.");
  }
  const namespace = values.namespace ?? process.env.PAYLOAD_BACKUPS_NAMESPACE;
  if (!namespace) throw new UsageError("--namespace is required.");
  assertNamespace(namespace);
  const configuredMaxBytes = process.env.PAYLOAD_BACKUPS_MAX_BYTES;
  const maxBytesRaw =
    values["max-bytes"] ?? (configuredMaxBytes === "" ? undefined : configuredMaxBytes);
  const maxBytes = maxBytesRaw === undefined ? undefined : Number(maxBytesRaw);
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)) {
    throw new UsageError("--max-bytes must be a positive integer.");
  }
  const recipients =
    process.env.PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS?.split(/\s+/).filter(Boolean);
  return {
    storage: r2Configured
      ? cloudflareR2BackupStorage({
          accountId: requireConfigured(r2.accountId, "PAYLOAD_BACKUPS_R2_ACCOUNT_ID"),
          bucket: requireConfigured(r2.bucket, "PAYLOAD_BACKUPS_R2_BUCKET"),
          accessKeyId: requireConfigured(r2.accessKeyId, "PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID"),
          secretAccessKey: requireConfigured(
            r2.secretAccessKey,
            "PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY",
          ),
          namespace,
        })
      : createFilesystemStorage(requireConfigured(root, "--storage-dir"), namespace),
    maxBytes,
    retention: retentionFromEnv(),
    manifestSigning: manifestSigningFromEnv(),
    ...(recipients?.length && { encryption: { recipients: parseRecipients(recipients) } }),
  };
};

const positional = (index: number, name: string): string => {
  const value = positionals[index];
  if (value === undefined) throw new UsageError(`Missing <${name}>.`);
  return value;
};

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

const completedById = async (ctx: SnapshotContext, id: string): Promise<SnapshotRecord> => {
  const { completed } = await listSnapshots(ctx);
  const record = completed.find((r) => r.manifest.snapshotId === id);
  if (!record)
    throw new Error(`No committed snapshot ${id} in namespace ${ctx.storage.namespace}.`);
  return record;
};

/** Copies the artifact to a private temp file, checks it, then moves it into place. */
const download = async (
  ctx: SnapshotContext,
  manifest: BackupManifest,
  out: string,
  force: boolean,
): Promise<void> => {
  const work = await mkdtemp(join(dirname(out), ".payload-backups-download-"));
  try {
    const file = join(work, "database.dump");
    await ctx.storage.get(manifest.artifact.key, file);
    const { size } = await stat(file);
    if (size !== manifest.artifact.size || (await sha256File(file)) !== manifest.artifact.sha256) {
      throw new Error(`Snapshot ${manifest.snapshotId} artifact does not match its manifest.`);
    }
    if (force) {
      await rename(file, out);
    } else {
      // link fails when the path exists, so a file created during the download is never replaced.
      await link(file, out).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") {
          throw new UsageError(`${out} already exists. Pass --force to replace it.`);
        }
        throw error;
      });
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
};

/** The identity comes only from an operator-named file or environment variable, never from config. */
const identityFromOptions = async (): Promise<string | undefined> => {
  if (values.identity !== undefined && values["identity-env"] !== undefined) {
    throw new UsageError("Pass --identity or --identity-env, not both. Nothing changed.");
  }
  if (values["identity-env"] !== undefined) return requireEnv(values["identity-env"]);
  if (values.identity !== undefined) {
    return readFile(values.identity, "utf8").catch(() => {
      throw new UsageError("--identity file cannot be read. Nothing changed.");
    });
  }
  return undefined;
};

const commandRestore = async (ctx: SnapshotContext): Promise<number> => {
  const id = positional(1, "id");
  const identity = await identityFromOptions();
  if (!values.yes && !isInteractive()) {
    throw new UsageError(
      "Restore needs confirmation: run in a terminal, or pass --yes and --confirm-target <database> in scripts. Nothing changed.",
    );
  }
  const targetUrl = requireEnv("PAYLOAD_BACKUPS_TARGET_URL");
  const target: PostgresSource = { connectionString: targetUrl };
  const { PGHOST: host, PGUSER: user, PGDATABASE: database } = libpqEnvironment(targetUrl);
  if (!host || host.includes(",") || !user || !database) {
    throw new UsageError("PAYLOAD_BACKUPS_TARGET_URL must name one host, a user and a database.");
  }
  const confirmTarget = values["confirm-target"];
  if (confirmTarget !== undefined && confirmTarget !== database) {
    throw new UsageError(`--confirm-target does not match the target database. Nothing changed.`);
  }
  if (values.yes && confirmTarget !== database) {
    throw new UsageError(`--yes needs --confirm-target ${database} for restore. Nothing changed.`);
  }
  const manifest = await verifySnapshot(ctx, id);
  if (manifest.encryption && identity === undefined) {
    throw new UsageError(
      `Snapshot ${id} is encrypted. Pass --identity <file> or --identity-env <name>. Nothing changed.`,
    );
  }
  const empty = await isEmptyPostgresDatabase(target);
  const targetName = redactedTarget(targetUrl);
  if (!empty) {
    throw new UsageError(
      `Target ${targetName} already contains user objects. Restore needs a fresh database. Nothing changed.`,
    );
  }
  say(
    [
      `Source snapshot: ${manifest.snapshotId} (created ${manifest.createdAt}, ${manifest.artifact.size} bytes)`,
      `Target: ${targetName}`,
      "Integrity check passed.",
      "Target preflight: empty",
    ].join("\n"),
  );
  if (!values.yes) {
    await confirmAction({
      yes: false,
      expected: database,
      question: `Type the target database name "${database}" to restore into it: `,
    });
  }
  await restoreSnapshot(ctx, id, target, { identity });
  emit({ restored: id, target: targetName }, `Restored ${id} into ${targetName}.`);
  return 0;
};

const commandPrune = async (ctx: SnapshotContext): Promise<number> => {
  const plan = await planPrune(ctx);
  const ids = plan.delete.map((r) => r.manifest.snapshotId);
  const bytes = plan.delete.reduce((sum, r) => sum + r.storedBytes, 0);
  if (values["dry-run"]) {
    emit(
      { delete: ids, reclaimableBytes: bytes },
      ids.length
        ? `Would delete ${ids.length} snapshot(s), reclaiming ${bytes} bytes:\n${ids.join("\n")}`
        : "Nothing to prune.",
    );
    return 0;
  }
  if (ids.length === 0) {
    emit({ deleted: [] }, "Nothing to prune.");
    return 0;
  }
  say(`Plan: delete ${ids.length} snapshot(s), reclaiming ${bytes} bytes:\n${ids.join("\n")}`);
  await confirmAction({
    yes: values.yes,
    question: "Delete these snapshots? Type y to confirm [y/N]: ",
  });
  const deleted = await pruneSnapshots(ctx);
  emit(
    { deleted },
    deleted.length ? `Deleted ${deleted.length} snapshot(s).` : "Nothing to prune.",
  );
  return 0;
};

const commandRetentionPolicy = async (ctx: SnapshotContext): Promise<number> => {
  const action = positional(1, "show|adopt|set");
  const leaseContext = {
    storage: ctx.storage,
    namespace: ctx.storage.namespace,
    now: ctx.now,
  };
  if (action === "show") {
    const current = await getRetentionPolicy(leaseContext);
    emit(
      current,
      current.policy
        ? `Retention policy revision ${current.revision}: ${JSON.stringify(current.policy)} (coordination v${current.protocolVersion}).`
        : `No retention policy is adopted (coordination v${current.protocolVersion}).`,
    );
    return 0;
  }
  if (action !== "adopt" && action !== "set") {
    throw new UsageError(`Unknown retention-policy action "${action}".`);
  }
  if (!values.yes) {
    throw new UsageError(`Pass --yes to confirm retention-policy ${action}.`);
  }
  const rawPolicy = process.env.PAYLOAD_BACKUPS_RETENTION;
  if (rawPolicy === undefined || rawPolicy === "") {
    throw new UsageError(
      `Set PAYLOAD_BACKUPS_RETENTION to the exact normalized policy before retention-policy ${action}.`,
    );
  }
  const policy = retentionFromEnv();
  if (!policy) throw new UsageError("PAYLOAD_BACKUPS_RETENTION is required for this operation.");
  if (action === "adopt") {
    const result = await adoptRetentionPolicy(
      leaseContext,
      "cli-retention-adopt",
      60 * 60_000,
      policy,
    );
    emit(
      result,
      `Adopted retention policy at revision ${result.revision}: ${JSON.stringify(result.policy)}.`,
    );
    return 0;
  }
  const revisionText = values["from-revision"];
  const revision = revisionText === undefined ? Number.NaN : Number(revisionText);
  if (!Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER) {
    throw new UsageError("retention-policy set requires --from-revision <positive revision>.");
  }
  const result = await setRetentionPolicy(
    leaseContext,
    "cli-retention-set",
    60 * 60_000,
    policy,
    revision,
  );
  emit(
    result,
    `Changed retention policy to revision ${result.revision}: ${JSON.stringify(result.policy)}.`,
  );
  return 0;
};

const commandCleanup = async (ctx: SnapshotContext): Promise<number> => {
  const plan = await planCleanup(ctx);
  if (values["dry-run"]) {
    const count = plan.abort.length + plan.remove.length;
    emit(
      plan,
      count
        ? `Would abort ${plan.abort.length} reservation(s) and remove ${plan.remove.length} orphaned upload(s):\n${[...plan.abort, ...plan.remove].join("\n")}`
        : "Nothing to clean up.",
    );
    return 0;
  }
  if (plan.abort.length === 0 && plan.remove.length === 0) {
    emit({ removed: [] }, "Nothing to clean up.");
    return 0;
  }
  say(
    `Plan: abort ${plan.abort.length} reservation(s) and remove ${plan.remove.length} orphaned upload(s):\n${[...plan.abort, ...plan.remove].join("\n")}`,
  );
  await confirmAction({
    yes: values.yes,
    question: "Clean up these uploads? Type y to confirm [y/N]: ",
  });
  const removed = await cleanupIncomplete(ctx);
  emit(
    { removed },
    removed.length ? `Removed ${removed.length} orphaned upload(s).` : "Nothing to clean up.",
  );
  return 0;
};

/**
 * Previews, then applies, the reconciliation plan. Nothing changes without a confirmation: `--yes`, or a terminal
 * answer. Refusals (a live lease, insufficient headroom, no confirmation) exit 2 before any write. Exit 1 means an
 * item still needs an operator after the run, and its procedure is printed.
 */
const commandReconcile = async (ctx: SnapshotContext): Promise<number> => {
  const plan = await planReconcile(ctx, { verify: true });
  if (values["dry-run"]) {
    emit(plan, `${renderReconcile(plan, "Dry run: nothing changed.")}\n${describeActions(plan)}`);
    return 0;
  }
  if (hasWork(plan)) {
    if (plan.refusal) throw new UsageError(`${plan.refusal}. Nothing changed.`);
    if (!values.yes && !isInteractive()) {
      throw new UsageError(
        "Reconcile changes storage and needs confirmation: run in a terminal, pass --yes to apply, or pass --dry-run to preview. Nothing changed.",
      );
    }
    say(`${renderReconcile(plan, "Plan:")}\n${describeActions(plan)}`);
    await confirmAction({
      yes: values.yes,
      question: "Apply this reconciliation? Type y to confirm [y/N]: ",
    });
    await applyReconcile(ctx, plan);
  }
  const after = await planReconcile(ctx, { verify: true });
  emit(
    { applied: hasWork(plan), plan: after },
    renderReconcile(after, hasWork(plan) ? "After reconciliation:" : "Nothing to reconcile."),
  );
  return needsOperator(after) ? 1 : 0;
};

/** Refusals are usage errors (exit 2). Failures such as incomplete deletes keep exit 1. */
const refusedAsUsage = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SnapshotError && error.code !== "delete-incomplete") {
      throw new UsageError(error.message);
    }
    throw error;
  }
};

/** Refusals come before the prompt, so nothing is confirmed that the core would refuse. */
const commandDelete = async (ctx: SnapshotContext): Promise<number> => {
  const id = positional(1, "id");
  await refusedAsUsage(() => checkDeletion(ctx, id));
  const { completed } = await listSnapshots(ctx);
  const record = completed.find((r) => r.manifest.snapshotId === id);
  say(
    record
      ? [
          `Snapshot: ${id}`,
          `Namespace: ${ctx.storage.namespace}`,
          `Created: ${record.manifest.createdAt}`,
          `Size: ${record.storedBytes} bytes`,
          `Pinned: ${record.pinned ? "yes" : "no"}`,
          "This action is irreversible.",
        ].join("\n")
      : `Snapshot ${id} is partly deleted. Finishing the delete removes its leftover objects.`,
  );
  await confirmAction({
    yes: values.yes,
    question: `Delete snapshot ${id}? This cannot be undone. Type y to confirm [y/N]: `,
  });
  await refusedAsUsage(() => deleteSnapshot(ctx, id));
  emit({ deleted: id }, `Deleted ${id}.`);
  return 0;
};

const commandDoctor = async (): Promise<number> => {
  const root = values["storage-dir"] ?? process.env.PAYLOAD_BACKUPS_STORAGE_DIR;
  const rpoMs =
    values["rpo-hours"] === undefined
      ? undefined
      : Math.round(Number(values["rpo-hours"]) * 3_600_000);
  if (rpoMs !== undefined && (!Number.isSafeInteger(rpoMs) || rpoMs <= 0)) {
    throw new UsageError("--rpo-hours must be a positive number of hours.");
  }
  const namespace = values.namespace ?? process.env.PAYLOAD_BACKUPS_NAMESPACE;
  if (!namespace) throw new UsageError("--namespace is required.");
  const { storage, maxBytes } = root
    ? {
        storage: createFilesystemStorage(root, namespace),
        maxBytes: values["max-bytes"] === undefined ? undefined : Number(values["max-bytes"]),
      }
    : contextFromOptions();
  const checks = await runDoctor({
    storageRoot: root,
    storage,
    maxBytes,
    rpoMs,
    manifestSigning: manifestSigningFromEnv(),
  });
  const failed = checks.some((check) => check.status === "fail");
  emit(
    { healthy: !failed, checks },
    checks
      .map(
        (check) =>
          `[${check.status}] ${check.name}: ${check.message}${
            check.remediation ? `\n       fix: ${check.remediation}` : ""
          }`,
      )
      .join("\n"),
  );
  return failed ? 1 : 0;
};

const commandInit = async (): Promise<number> => {
  const kind = positional(1, "generator");
  if (kind === "local") {
    if (!values.cron || !values.namespace) {
      throw new UsageError("init local requires --cron and --namespace.");
    }
    const generated = localCronBackupTrigger().generate({
      cron: values.cron,
      namespace: values.namespace,
      command: [
        process.execPath,
        resolve(process.cwd(), "node_modules/.bin/payload-backups"),
        "create",
        "--namespace",
        values.namespace,
      ],
    });
    emit(
      generated,
      `${generated.configuration}\n\n${generated.instructions.map((line) => `- ${line}`).join("\n")}`,
    );
    return 0;
  }
  if (kind === "github-actions") {
    let result: GenerateGitHubActionsWorkflowResult;
    try {
      result = await generateGitHubActionsWorkflow({
        repositoryRoot: values.root,
        applicationDirectory: values.dir ?? values["target-dir"],
        workflowName: values.name,
        workflowPath: values.path,
        scheduleCron: values.cron,
        runner: values.runner,
      });
    } catch (error) {
      throw new UsageError(
        `GitHub Actions workflow was not written: ${error instanceof Error ? error.message : "invalid configuration"}`,
      );
    }
    emit(
      result,
      result.unchanged
        ? `Already initialized and unchanged: ${result.path}`
        : `Wrote ${result.path}`,
    );
    return 0;
  }
  if (kind !== "cloudflare") throw new UsageError(`Unknown generator "${kind}".`);
  const directory = values.dir ?? values["target-dir"] ?? DEFAULT_DIRECTORY;
  if (values.overwrite) {
    await confirmAction({
      yes: values.yes,
      question: `Update unchanged generated files in ${resolve(directory)}? Customized files are never changed. Type y to confirm [y/N]: `,
    });
  }
  try {
    const result = await generateCloudflareProject({
      name: values.name ?? DEFAULT_WORKER_NAME,
      directory,
      overwrite: values.overwrite,
    });
    const { written, customized, unchanged } = result;
    const notes =
      customized.length > 0 ? `\nLeft customized files alone:\n${customized.join("\n")}` : "";
    emit(
      result,
      unchanged
        ? `Already initialized and unchanged: ${result.directory}`
        : `Wrote ${written.length} file(s):\n${written.join("\n")}${notes}`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof CloudflareError)) throw error;
    if (json) {
      process.stderr.write(`${JSON.stringify({ error: error.message, code: error.code })}\n`);
    } else {
      process.stderr.write(`payload-backups: [${error.code}] ${error.message}\n`);
    }
    return error.exitStatus;
  }
};

const main = async (): Promise<number> => {
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (positionals.length === 0) {
    process.stdout.write(USAGE);
    return 2;
  }
  const [command] = positionals;
  switch (command) {
    case "doctor":
      return commandDoctor();
    case "init":
      return commandInit();
    case "list": {
      const { completed, incomplete } = await listSnapshots(contextFromOptions());
      const rows = completed.map((r) => ({
        id: r.manifest.snapshotId,
        createdAt: r.manifest.createdAt,
        bytes: r.manifest.artifact.size,
        pinned: r.pinned,
        ...(r.restoreHold !== undefined && { restoreHold: r.restoreHold }),
      }));
      emit(
        { snapshots: rows, incomplete: incomplete.map((i) => i.id) },
        rows.length === 0
          ? "No completed snapshots."
          : rows
              .map(
                (r) =>
                  `${r.id}  ${r.createdAt}  ${r.bytes} bytes${r.pinned ? "  pinned" : ""}${r.restoreHold ? `  restore hold ${r.restoreHold}` : ""}`,
              )
              .join("\n") +
              (incomplete.length
                ? `\nIncomplete (not restorable, cleanup pending): ${incomplete.length}`
                : ""),
      );
      return 0;
    }
    case "create": {
      const source: PostgresSource = {
        connectionString: requireEnv("PAYLOAD_BACKUPS_DATABASE_URL"),
      };
      const context = contextFromOptions();
      const occurrenceKey = values["occurrence-key"];
      let warnings: string[] = [];
      let manifest: BackupManifest;
      if (occurrenceKey !== undefined) {
        if (occurrenceKey.length === 0) {
          throw new UsageError("--occurrence-key must not be empty.");
        }
        const result = await runBackupOccurrence({
          storage: context.storage,
          occurrenceKey,
          run: (onWarning) => createSnapshot({ ...context, onWarning }, source),
        });
        if (result.status === "skipped") {
          emit({ status: result.status, reason: result.reason }, `Skipped: ${result.reason}.`);
          return 0;
        }
        warnings = result.warnings;
        manifest = (await completedById(context, result.snapshotId)).manifest;
      } else {
        manifest = await createSnapshot(context, source);
      }
      emit(
        {
          id: manifest.snapshotId,
          bytes: manifest.artifact.size,
          sha256: manifest.artifact.sha256,
          ...(warnings.length > 0 && { warnings }),
          ...(occurrenceKey && { occurrenceKey }),
        },
        `Created ${manifest.snapshotId} (${manifest.artifact.size} bytes).${warnings.length > 0 ? `\nWarnings:\n${warnings.map((warning) => `- ${warning}`).join("\n")}` : ""}`,
      );
      return 0;
    }
    case "download": {
      const id = positional(1, "id");
      const ctx = contextFromOptions();
      const record = await completedById(ctx, id);
      const out = resolve(values.out ?? `${id}.dump`);
      if (!values.force && (await exists(out))) {
        throw new UsageError(
          `${out} already exists. Pass --force to replace it, or --out for another path.`,
        );
      }
      await download(ctx, record.manifest, out, values.force);
      emit({ id, path: out, bytes: record.manifest.artifact.size }, `Downloaded ${id} to ${out}.`);
      return 0;
    }
    case "verify": {
      const manifest = await verifySnapshot(contextFromOptions(), positional(1, "id"));
      emit(
        { id: manifest.snapshotId, verified: true, verificationLevel: "integrity-verified" },
        `Snapshot ${manifest.snapshotId} integrity verified.`,
      );
      return 0;
    }
    case "prune":
      return commandPrune(contextFromOptions());
    case "retention-policy":
      return commandRetentionPolicy(contextFromOptions());
    case "cleanup":
      return commandCleanup(contextFromOptions());
    case "reconcile":
      return commandReconcile(contextFromOptions());
    case "pin":
    case "unpin": {
      const id = positional(1, "id");
      const ctx = contextFromOptions();
      if (command === "pin") await pinSnapshot(ctx, id);
      else await unpinSnapshot(ctx, id);
      const key = command === "pin" ? "pinned" : "unpinned";
      emit({ [key]: id }, `${command === "pin" ? "Pinned" : "Unpinned"} ${id}.`);
      return 0;
    }
    case "delete":
      return commandDelete(contextFromOptions());
    case "restore":
      return commandRestore(contextFromOptions());
    case "release-restore-hold": {
      const id = positional(1, "id");
      const token = positional(2, "token");
      if (!values.yes || !SNAPSHOT_ID.test(id) || !/^[a-f0-9]{32}$/.test(token)) {
        throw new UsageError(
          "Pass the exact snapshot ID, its restore hold token and --yes after confirming the restore has stopped.",
        );
      }
      const context = contextFromOptions();
      if (
        !(await clearRestoreHold(
          {
            storage: context.storage,
            namespace: context.storage.namespace,
            now: context.now,
          },
          id,
          token,
        ))
      ) {
        throw new UsageError("The token does not match an active restore hold. Nothing changed.");
      }
      emit({ released: id }, `Released the restore hold on ${id}.`);
      return 0;
    }
    default:
      throw new UsageError(`Unknown command "${command}".`);
  }
};

const report = (error: unknown): number => {
  const usage = error instanceof UsageError;
  const message = error instanceof Error ? error.message : String(error);
  if (json) {
    process.stderr.write(`${JSON.stringify({ error: message })}\n`);
  } else {
    process.stderr.write(
      usage
        ? `${message}\nRun payload-backups --help for usage.\n`
        : `payload-backups: ${message}\n`,
    );
  }
  return usage ? 2 : 1;
};

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.exitCode = report(error);
  },
);
