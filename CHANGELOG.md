# Changelog

## 0.4.3

### Patch Changes

- 01fe88d: Clarify maintenance status, retain the pre-1.0 upgrade warning and add PostgreSQL, retention and encryption keywords.

## 0.4.2

### Patch Changes

- e1762f0: Connect to PostgreSQL servers addressed by a bracketed IPv6 URL such as `postgres://user@[::1]/db`. The brackets were passed to libpq in `PGHOST`, which failed hostname resolution. Redacted targets in messages now show IPv6 hosts as `[::1]:5432/db`.

## 0.4.1

### Patch Changes

- 528d2b5: Stop deleting the work directory of a running operation. Cleanup no longer treats directory age as proof that its owner is gone: work directories now record the owning PID namespace and process, and only a directory from the same PID namespace whose owner process no longer exists and that has had no heartbeat for six hours is reclaimed. Directories without a recorded owner, including those left by earlier versions, and directories from other PID namespaces are kept. The README documents the temporary-directory isolation that mixed-version runners and separate containers need.
- 8a6f281: Add the `author` field to package metadata and remove the stale "candidate" wording from the README scheduling note.

## 0.4.0

### Minor Changes

- d8ce04f: Make Payload an optional peer dependency so the standalone CLI installs without it. Plugin users keep installing Payload `~3.94.2` in their application. Add the `@klnap/payload-backups/headless` entry point, which exports the provider contracts, `defineBackupConfiguration()`, `runBackupWithProviders()`, `verifySnapshotRestore()`, storage, executor and trigger helpers, and retention helpers, and type-checks without Payload; the root entry still exports everything and needs Payload for its declarations. Add `encrypted` and `archiveChecked` to the CLI `verify` JSON output; for an encrypted snapshot `verify` still checks the ciphertext hash only. Document the scoped `bunx @klnap/payload-backups` invocation (there is no unscoped `payload-backups` package), the plugin-to-CLI configuration mapping, and that age recipients can be X25519 (`age1...`) or, with age 1.3 or later, native post-quantum (`age1pq1...`) keys (age 1.3.0 or later). All recipients of one backup must be the same kind, because age refuses to mix them; the package now rejects a mixed list before dumping. `AGENTS.md` and `PERFORMANCE.md` are no longer published in the npm tarball.

## 0.3.0

### Minor Changes

- fb7f49f: Move namespace configuration into storage adapters, add configurable calendar retention with namespace policy adoption, and remove the Payload Admin backup dashboard, REST controls, and Cloudflare Worker scheduler integration. Configure notification recipients and events in server-side plugin options. GitHub Actions is the only supported hosted scheduling and execution integration. Preserve existing snapshot keys, manifests, pins, and restore safeguards.

## 0.2.0

### Minor Changes

- e7f30f2: Make offline disaster recovery a CLI-only operation. Replace calls to the former public `restoreSnapshot` API with `payload-backups restore <id>` on a recovery runner. Set `PAYLOAD_BACKUPS_TARGET_URL` to the new isolated database, including one host, user and database name. Verify the restored data before manually switching the application connection. Disposable recovery drills remain available through `verifySnapshotRestore`.
- e7f30f2: Protect snapshots from concurrent prune, capacity reduction and delete during restores, including between independent processes. Restore runners need conditional write access to coordination state. A hold survives a process crash and can be released with the documented operator command.
- e7f30f2: Refuse PostgreSQL restore when the target has another client connection at preflight. Disconnect application pools and keep traffic off the recovery database until the restore finishes. Preserve punctuation in target database names when passing them to `pg_restore`.
- e7f30f2: Report the latest backup and successful restore in doctor, including stored size, commit time and restore duration. Use `doctor --rpo-hours <hours>` to fail when the backup age exceeds a configured recovery point objective.
- e7f30f2: Add opt-in Ed25519 snapshot manifest signatures. Backup writers sign with a key kept outside storage. Readers configured with the matching trusted public key reject unsigned or modified manifests.
- e7f30f2: Remove low-level deletion and scaffolding helpers, scheduler and dispatch internals, and adapter validation/default factories from the public root API. Remove test-only Cloudflare R2 options and stale internal exports. Retain `BACKUP_JOB_QUEUE` for queue-filtered Payload job runners. See the 0.2 migration guide for replacements and retained extension points.
- e7f30f2: Add PostgreSQL recovery drills in disposable databases, with optional application checks. CLI and Admin responses identify integrity checks separately from recovery drills and retain the existing `verified` flag.

### Patch Changes

- e7f30f2: Isolate the environment of PostgreSQL tools so inherited connection settings cannot redirect a backup or restore. If your runner provided TLS files or a password file through environment variables, configure them in the connection URL.

## 0.1.1

### Patch Changes

- 0e6895e: Harden backup artifact verification, restore target checks, temporary-file handling, and remote scheduler request validation. Complete the existing custom database adapter path while retaining PostgreSQL as the default integration.

## 0.1.0

### Minor Changes

- c12efa2: Admin view: snapshot delete for users with `access.manage`, with the core's refusals shown before confirmation and a native confirmation dialog, and cursor-paged snapshot history (10 per page).
- a8b9db6: Encryption: `backups({ encryption: { recipients } })` encrypts each database dump with age before upload. Omitting the option keeps artifacts unencrypted. Requires the `age` v1 CLI on `PATH`; see [the encryption guide](https://github.com/klnap/payload-backups/blob/main/docs/encryption.md).
- a8b9db6: CLI: `payload-backups cleanup [--dry-run]` aborts reservations whose upload window has passed and removes orphaned uploads older than 24 hours. It runs under the namespace lease, confirms before changing anything unless `--yes` is passed, and never touches committed snapshots.
- a8b9db6: Cloudflare scheduler: the Payload route `/api/payload-backups/dispatch` accepts signed dispatches from the Cloudflare Worker when `backups({ scheduler: { secret } })` is set. It answers `202` when it queues an occurrence, `200` with `"duplicate": true` for an occurrence it already queued, and `401` for unsigned requests or signatures outside the 300-second window.
- 73963fa: Initial release scope: PostgreSQL backups (including Neon), Cloudflare R2 storage, native Payload Jobs and Cloudflare Worker schedulers. Includes immutable snapshots with verified manifests, retention and capacity controls, encryption, notifications, Admin UI, CLI, and restore safeguards. Generic database, storage and scheduler adapter contracts remain available for custom integrations. MongoDB, SQLite, libSQL/Turso and D1 are deferred from this release. R2 mutations are enabled after disposable-bucket verification of conditional writes, multipart behavior, capacity accounting, and ambiguous completion handling.
- 3aa377a: Add pluggable local and GitHub Actions backup executors, stable remote execution status, and a safe
  GitHub Actions workflow scaffold. The standalone CLI can create idempotent snapshots directly on
  GitHub-hosted runners using the PostgreSQL and R2 credentials supplied as protected workflow
  secrets.

### Patch Changes

- a0f5bff: Support PostgreSQL connection strings that set libpq channel binding, including Neon direct URLs.
- a8b9db6: Scheduled backups use one occurrence key for Cloudflare dispatch and Payload schedule runs, so a repeated delivery of the same occurrence is skipped instead of creating a second snapshot.
- 5baf07a: Handle unset optional capacity variables in GitHub runners and use the installed PostgreSQL 18 client for archives.
- 1ce9792: Refuse coordination mutations when snapshot state is missing or malformed, validate persisted and in-memory state before writes, and keep unresolved multipart capacity charged until storage obligations are resolved.

All notable changes to this package are recorded here. Changesets generates release entries.
