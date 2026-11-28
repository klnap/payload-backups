# Design status

This document records what was verified, which decisions were made, and what blocks the rest of the
plugin. It is a status document, not a stable API reference.

## Verified facts

- Payload packages at `3.94.2` are published for `payload`, `@payloadcms/db-postgres`,
  `@payloadcms/db-vercel-postgres`, `@payloadcms/db-mongodb`, `@payloadcms/db-sqlite`, and
  `@payloadcms/db-d1-sqlite`. Checked with `npm view <package>@3.94.2 version` on this date.
- Installed versions in this package: `payload@3.94.2`, `@payloadcms/db-*@3.94.2`, Bun `1.4.4`
  locally (the template pins `bun@1.4.5`), TypeScript `7.0.2`.
- `payload-schedule` (local read-only reference, no commits yet) defines the adapter convention
  this package should follow:
  - Built-in adapters are named `<provider or mode>Schedule()` and live on subpath exports
    (`/native`, `/cron`, `/cloudflare`).
  - Custom adapters use `defineScheduleAdapter()`, which validates the object and returns it.
  - Adapters are discriminated by `strategy`: `native`, `periodic`, or `event-driven`.
  - Request authentication verifies the exact raw body and derives the callback URL from
    `config.serverURL`, never from request headers.
- The release and CI workflows of the template ran a consumer smoke test that imports the
  package's API. This package replaces that smoke test with `selectRetention` and was verified
  against the packed tarball in an isolated consumer.

## Not yet verified

- Payload's database adapter initialization, runtime configuration, and adapter identification in
  `3.94.2`. The adapter packages exist, but their source has not been read.
- Payload Jobs Queue behavior for a dedicated backup queue.
- Any native dump tool (`pg_dump`, `mongodump`, SQLite backup API, D1 export) in any runtime.
- Cloudflare R2 S3 compatibility, D1 export limits, and Turso/libSQL backup APIs.

## Naming deviations from the brief

The brief proposed `backupStorage()`, `backupScheduler()`, and `cloudflareCronBackupScheduler()`.
`payload-schedule` establishes different conventions. Proposed decisions, awaiting approval:

| Brief                             | Proposed                                  | Reason                                                                                                                                           |
| --------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backupStorage({...})`            | `defineBackupStorageAdapter({...})`       | Matches `defineScheduleAdapter()`. A validator that returns its input should use the `define` prefix.                                            |
| `backupScheduler({...})`          | `defineBackupSchedulerAdapter({...})`     | Same reason.                                                                                                                                     |
| `cloudflareR2BackupStorage()`     | `cloudflareR2BackupStorage()` (kept)      | Provider factory naming matches `cloudflareSchedule()`.                                                                                          |
| `cloudflareCronBackupScheduler()` | Decide after the Cloudflare Worker design | `cloudflareSchedule()` already means a Durable Object alarm Worker. A cron-based backup trigger is a different mechanism and needs its own name. |

Only one name per operation will exist. No alias is added.

## Decisions made

- Retention is pure logic in `src/core/retention.ts`, with no Payload, storage, or database import.
- Periods are UTC. The host timezone is never read.
- Retention counts periods that contain a snapshot. Missing scheduled runs do not reduce coverage
  of the other periods.
- The three newest completed snapshots are protected by a fixed rule. It is not configurable,
  so a zero-retention policy still keeps three recovery points.
- Failed and cancelled runs are outside retention. Their cleanup belongs to a separate lifecycle
  step.

## Blockers

- Live database verification requires running PostgreSQL, MongoDB, and D1 instances. Not started.
- R2 verification requires dedicated test credentials. None were provided, so live R2 testing is
  not executed.
- Vercel runtime verification requires a Vercel project and deployment. Not started.
- `AGENTS.md`, `CONTRIBUTING.md`, and the workflows still describe the template's release policy.
  They are inherited unchanged. Publishing is not authorized, and the package stays `private: true`.

## Not started

Database adapters, storage adapters, the snapshot lifecycle and manifest, capacity management,
schedulers, the Admin Panel, notifications, encryption, the CLI, and restore.
