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
- Native Payload Jobs scheduling and a Cloudflare Worker scheduler with a signed dispatch route; custom
  schedulers use the same adapter contract.
  See [docs/cloudflare-deployment.md](docs/cloudflare-deployment.md).
- Coordination of snapshot mutations under a namespace lease. See
  [docs/coordination.md](docs/coordination.md).
- Admin view for status, snapshot history and snapshot delete. See [docs/admin.md](docs/admin.md).
- Notifications through Payload's email adapter. See [docs/notifications.md](docs/notifications.md).
- The `payload-backups` CLI: `list`, `create`, `download`, `verify`, `pin`, `unpin`, `prune`,
  `cleanup`, `delete`, `restore`, `doctor` and `init cloudflare`. See [docs/cli.md](docs/cli.md).

Initial first-party support: PostgreSQL (including Neon) and Cloudflare R2. Payload Jobs and Cloudflare Workers
are supported schedulers. MongoDB, SQLite, libSQL/Turso and D1 are deferred. The plugin uses PostgreSQL dump and
restore for its first-party database path; `BackupDatabaseAdapter`, `BackupStorageAdapter` and
`BackupSchedulerAdapter` remain public extension contracts.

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
