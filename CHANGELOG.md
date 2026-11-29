# Changelog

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
