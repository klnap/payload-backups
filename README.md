# @klnap/payload-backups

Database backups for Payload CMS. Initial release is prepared but unpublished (version `0.1.0`).

## Status

Implemented on `main`:

- Backups of PostgreSQL databases, including Neon, with immutable snapshots and verified manifests. See
  [docs/database-compatibility.md](docs/database-compatibility.md).
- Grandfather-father-son retention with pins and an optional capacity budget. See
  [Retention](#retention).
- Optional age encryption of artifacts through `backups({ encryption })`. See
  [docs/encryption.md](docs/encryption.md).
- Storage on Cloudflare R2, with custom storage adapters supported by the adapter contract.
- Local execution by default, or independent GitHub Actions execution for Vercel-hosted Payload.
  Custom executors use the same execution adapter contract. See
  [docs/github-actions.md](docs/github-actions.md).
- Native Payload Jobs and Cloudflare Worker scheduling, with GitHub Actions as an independent
  schedule source. See [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md) and
  [docs/github-actions.md](docs/github-actions.md).
- Coordination of snapshot mutations under a namespace lease. See
  [docs/coordination.md](docs/coordination.md).
- Admin view for status, snapshot history and snapshot delete. See [docs/admin.md](docs/admin.md).
- Notifications through Payload's email adapter. See [docs/notifications.md](docs/notifications.md).
- The `payload-backups` CLI: `list`, `create`, `download`, `verify`, `pin`, `unpin`, `prune`,
  `cleanup`, `delete`, `restore`, `doctor`, `init cloudflare` and `init github-actions`. See
  [docs/cli.md](docs/cli.md).

Initial first-party support: PostgreSQL (including Neon) and Cloudflare R2. Payload Jobs and Cloudflare Workers
are supported schedulers. MongoDB, SQLite, libSQL/Turso and D1 are deferred. The plugin uses PostgreSQL dump and
restore for its first-party database path; `BackupDatabaseAdapter`, `BackupStorageAdapter` and
`BackupSchedulerAdapter` remain public extension contracts.

Database, storage, scheduler and executor adapter contracts remain public extension points. The
CLI also generates a GitHub Actions workflow for applications that need independent execution.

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
[the GitHub Actions guide](docs/github-actions.md).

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

Bun is the development runtime. `package.json` declares `"node": "^22.23.5 || ^24.22.3 || >=26.13.1"` and Payload `~3.94.2`.

```sh
bun install --frozen-lockfile
bun run check
```

## License

MIT
