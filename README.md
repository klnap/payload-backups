# @klnap/payload-backups

Back up PostgreSQL databases from Payload CMS to Cloudflare R2, with verified snapshots and guarded restore.

## Quick start

Add `backups()` to the `plugins` array in your existing Payload configuration:

```ts
import { backups, cloudflareR2BackupStorage } from "@klnap/payload-backups";

plugins: [
  backups({
    storage: cloudflareR2BackupStorage({
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
      bucket: process.env.PAYLOAD_BACKUPS_R2_BUCKET!,
      accessKeyId: process.env.PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID!,
      secretAccessKey: process.env.PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY!,
    }),
    namespace: "acme/production",
  }),
],
```

## Features

The package provides:

- Backups of PostgreSQL databases, including Neon, with immutable snapshots and verified manifests. See
  [database compatibility](https://github.com/klnap/payload-backups/blob/main/docs/database-compatibility.md).
- Grandfather-father-son retention with pins and an optional capacity budget. See
  [Retention](#retention).
- Optional age encryption of artifacts through `backups({ encryption })`. See
  [the encryption guide](https://github.com/klnap/payload-backups/blob/main/docs/encryption.md).
- Storage on Cloudflare R2, with custom storage adapters supported by the adapter contract.
- Local execution by default, or independent GitHub Actions execution for Vercel-hosted Payload.
  Custom executors use the same execution adapter contract. See
  [the GitHub Actions guide](https://github.com/klnap/payload-backups/blob/main/docs/github-actions.md).
- Native local cron and GitHub Actions scheduling, with Payload Jobs retained for existing
  installations. The Cloudflare Worker trigger remains compatible. See the [provider guide](docs/providers.md),
  [Cloudflare deployment guide](docs/cloudflare-deployment.md) and [GitHub Actions guide](docs/github-actions.md).
- Coordination of snapshot mutations under a namespace lease. See
  [the coordination guide](https://github.com/klnap/payload-backups/blob/main/docs/coordination.md).
- Admin view for status, snapshot history and snapshot delete. See [the Admin guide](https://github.com/klnap/payload-backups/blob/main/docs/admin.md).
- Notifications through Payload's email adapter. See [the notifications guide](https://github.com/klnap/payload-backups/blob/main/docs/notifications.md).
- The `payload-backups` CLI: `list`, `create`, `download`, `verify`, `pin`, `unpin`, `prune`,
  `cleanup`, `delete`, `restore`, `reconcile`, `doctor`, `init local`, `init cloudflare` and `init github-actions`. See
  [the CLI guide](https://github.com/klnap/payload-backups/blob/main/docs/cli.md).

First-party integrations support PostgreSQL (including Neon), Cloudflare R2, local cron, GitHub Actions, Payload Jobs and Cloudflare Workers.
The plugin uses PostgreSQL dump and restore for its first-party database path. `BackupDatabaseAdapter`,
`BackupStorageAdapter`, `BackupExecutorAdapter` and `BackupTriggerProvider` are public extension contracts.

The CLI can generate a GitHub Actions workflow for applications that need independent execution. See
[the 0.2 migration guide](https://github.com/klnap/payload-backups/blob/main/docs/migration-0.2.md) for
the intentional public API changes in that version.

## Installation

Install the package in a Payload application with Bun or npm:

```sh
bun add @klnap/payload-backups
npm install @klnap/payload-backups
```

## Executor configuration

The local executor is the default and keeps backups inside the Payload process. To run the backup
on a GitHub-hosted Linux runner, configure a server-side GitHub Actions executor:

```ts
import { backups, githubActionsBackupExecutor } from "@klnap/payload-backups";

backups({
  storage,
  namespace: "acme/production",
  executor: githubActionsBackupExecutor({
    owner: "acme",
    repository: "cms",
    workflow: "payload-backups.yml",
    ref: "main",
    token: process.env.PAYLOAD_BACKUPS_GITHUB_TOKEN!,
  }),
  scheduleSource: "github-actions",
});
```

When GitHub owns the schedule, omit Payload's schedule and Cloudflare's scheduler options. The
Admin dispatch reports asynchronous GitHub run state; API acceptance is not a completed backup.
Configure the workflow and protected runner secrets with
[the GitHub Actions guide](https://github.com/klnap/payload-backups/blob/main/docs/github-actions.md).

## Payload job queue

The plugin queues its task on `BACKUP_JOB_QUEUE`. Payload supports queue-filtered `jobs.autoRun` and
`payload.jobs.run`; use the exported constant when configuring a dedicated backup runner so it polls
the backup queue instead of the default queue or unrelated application queues:

```ts
import { buildConfig } from "payload";
import { BACKUP_JOB_QUEUE, backups } from "@klnap/payload-backups";

export default buildConfig({
  plugins: [backups({ storage, namespace: "acme/production", schedule: { cron: "0 2 * * *" } })],
  jobs: {
    autoRun: [{ cron: "* * * * *", queue: BACKUP_JOB_QUEUE }],
  },
});
```

Payload applications that run jobs manually can also pass it to `payload.jobs.run({ queue })`.

## PostgreSQL connections

Configure the host, port, user and database in the source and restore URLs. The native backup and
restore tools use an isolated environment. Move any settings previously supplied through inherited
`PG*` variables into the URL. Use `sslmode` and `channel_binding` for TLS and channel binding,
`sslrootcert`, `sslcert`, `sslkey`, `sslcrl` and `sslcrldir` for TLS files, and `passfile` for an
explicit PostgreSQL password file. Percentage-encode file paths in URL query values.

For disaster recovery, use the CLI to restore into a newly provisioned, empty PostgreSQL database.
Keep the target isolated from application traffic until you have verified the restored data and
manually switched the application's `DATABASE_URL`. See the
[offline restore procedure](https://github.com/klnap/payload-backups/blob/main/docs/cli.md#offline-restore).

Use `verifySnapshotRestore` to test recovery into a disposable database on a dedicated
verification server. An optional application check can start Payload and validate the restored
data. See [verification levels and setup](https://github.com/klnap/payload-backups/blob/main/docs/database-compatibility.md#verification-levels).

## Retention

```ts
import { DEFAULT_RETENTION_POLICY, selectRetention } from "@klnap/payload-backups";

const decision = selectRetention(snapshots, { daily: 14, weekly: 8, monthly: 6 });
decision.keep; // { id, reasons: ("recent" | "pinned" | "daily" | "weekly" | "monthly")[] }[]
decision.prune; // snapshot IDs outside every rule, newest first
```

- Only `status: "completed"` candidates take part. Failed and cancelled runs are ignored.
- Duplicate IDs count once. Input order does not change the result.
- Periods are UTC: days are UTC dates, weeks are ISO-8601 (Monday start), months are calendar months.
- A rule keeps the newest snapshot of each of the most recent N periods that contain a snapshot.
  Periods without snapshots do not consume a slot.
- The three newest completed snapshots are always kept. Pinned snapshots are always kept and do not
  consume a slot.
- An omitted field uses the default. `0` disables that rule.

## Development

Bun is the development runtime. The [local Payload playground](example/README.md) runs with `bun run dev`; `bun run db:down` stops PostgreSQL while preserving its named data volume. `package.json` declares `"node": "^22.23.5 || ^24.22.3 || >=26.13.1"` and Payload `~3.94.2`.

```sh
bun install --frozen-lockfile
bun run check
```

## License

MIT
