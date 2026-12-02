# @klnap/payload-backups

Headless PostgreSQL backups for Payload CMS, with independent execution, configurable retention, integrity verification, encryption, and disaster recovery.

```ts
import { backups, cloudflareR2BackupStorage } from "@klnap/payload-backups";

export const backupPlugin = backups({
  storage: cloudflareR2BackupStorage({
    accountId: process.env.PAYLOAD_BACKUPS_R2_ACCOUNT_ID!,
    bucket: process.env.PAYLOAD_BACKUPS_R2_BUCKET!,
    accessKeyId: process.env.PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY!,
    namespace: "acme/production",
  }),
  retention: { daily: 14, weekly: 8, monthly: 6 },
  schedule: { cron: "17 3 * * *" },
});
```

The plugin registers a Payload Job. Add it to your existing server-side Payload config and enable a job runner. It does not add backup views, navigation, or backup REST routes to Payload Admin.

## Install and requirements

```sh
bun add @klnap/payload-backups
# npm install @klnap/payload-backups
```

Requires a supported Node.js version (`^22.23.5`, `^24.22.3`, or `>=26.13.1`) and Payload `~3.94.2` for plugin usage. PostgreSQL client tools (`pg_dump`, `pg_restore`, and `psql`) must be available anywhere backup verification or restore runs. Age CLI 1.x is additionally required for encryption or encrypted recovery.

## Payload Jobs setup

Add the plugin and queue runner to your existing application configuration:

```ts
import { postgresAdapter } from "@payloadcms/db-postgres";
import { BACKUP_JOB_QUEUE, backups, cloudflareR2BackupStorage } from "@klnap/payload-backups";
import { buildConfig } from "payload";

export default buildConfig({
  secret: process.env.PAYLOAD_SECRET!,
  db: postgresAdapter({ pool: { connectionString: process.env.DATABASE_URL! } }),
  collections: [
    /* your existing collections */
  ],
  plugins: [
    backups({
      storage: cloudflareR2BackupStorage({
        accountId: process.env.PAYLOAD_BACKUPS_R2_ACCOUNT_ID!,
        bucket: process.env.PAYLOAD_BACKUPS_R2_BUCKET!,
        accessKeyId: process.env.PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY!,
        namespace: "acme/production",
      }),
      retention: { daily: 14, weekly: 8, monthly: 6 },
      schedule: { cron: "17 3 * * *" },
      encryption: process.env.PAYLOAD_BACKUPS_AGE_RECIPIENT
        ? { recipients: [process.env.PAYLOAD_BACKUPS_AGE_RECIPIENT] }
        : undefined,
    }),
  ],
  jobs: { autoRun: [{ cron: "* * * * *", queue: BACKUP_JOB_QUEUE }] },
});
```

Use the storage provider's namespace as the only namespace setting. Configure the database, R2 credentials, Payload secret, and optional age recipient in a protected server environment. Payload Jobs and local execution require the application process, database, client tools, and storage to be available. The process timezone must be UTC when using a Payload schedule.

The first scheduled backup runs at the next configured occurrence. Check its Payload Job result, then verify the committed artifact from a recovery-capable host:

```sh
bunx payload-backups list
bunx payload-backups verify <snapshot-id>
```

`verify` checks the committed manifest and artifact; a database restore drill is a separate verification level. See [recovery](docs/recovery.md).

## Independent CLI

The CLI does not initialize Payload, Next.js, or the application. It needs direct access to PostgreSQL and the selected storage. Configure filesystem storage:

```sh
export PAYLOAD_BACKUPS_STORAGE_DIR=/secure/backups
export PAYLOAD_BACKUPS_NAMESPACE=acme/production
export PAYLOAD_BACKUPS_DATABASE_URL='postgresql://backup_user@db.example/app'
bunx payload-backups create
bunx payload-backups list
bunx payload-backups verify <snapshot-id>
```

For R2, set `PAYLOAD_BACKUPS_R2_ACCOUNT_ID`, `PAYLOAD_BACKUPS_R2_BUCKET`, `PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID`, and `PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY` instead of `PAYLOAD_BACKUPS_STORAGE_DIR`. Standalone runners sharing a namespace must use the adopted retention policy via `PAYLOAD_BACKUPS_RETENTION`. See [deployment](docs/deployment.md) and [migration](MIGRATING.md).

## Provider model and configuration

The trigger decides when execution starts; the executor decides where and how it runs; the database adapter creates, verifies, and restores a database archive; the storage adapter persists snapshots under its namespace. The shared engine owns snapshot publication, integrity, encryption, retention, coordination, and restore.

Official integrations are Payload Jobs and native local/GitHub scheduling, local and GitHub Actions execution, PostgreSQL, and Cloudflare R2 storage. Implementations are open through the public `BackupTriggerProvider`, `BackupExecutorAdapter`, `BackupDatabaseAdapter`, and `BackupStorageAdapter` contracts. `BackupConfiguration`, `defineBackupConfiguration`, and `runBackupWithProviders` provide a headless programmatic path.

| Option            | Default                       | Purpose                                                                                     |
| ----------------- | ----------------------------- | ------------------------------------------------------------------------------------------- |
| `storage`         | Required                      | Storage provider and sole namespace source.                                                 |
| `retention`       | Daily 14, weekly 8, monthly 6 | Calendar snapshots to keep; zero disables a category, not the protected newest-three floor. |
| `executor`        | Local                         | Where the engine runs.                                                                      |
| `schedule`        | None                          | Optional Payload Jobs cron in UTC.                                                          |
| `encryption`      | Off                           | Age public recipients for new snapshots.                                                    |
| `manifestSigning` | Off                           | Ed25519 manifest authenticity.                                                              |
| `notifications`   | No recipients                 | Server-side email recipients and event overrides.                                           |
| `databaseAdapter` | PostgreSQL                    | Custom database behavior when needed.                                                       |

Three newest completed snapshots, pins, and active recovery holds are protected. A namespace policy must be deliberately adopted for existing stores; mismatched runners fail closed before policy-driven pruning. See [recovery](docs/recovery.md#retention-capacity-pins-and-namespace-isolation).

## Documentation

- [Deployment and scheduling](docs/deployment.md)
- [Recovery and operations](docs/recovery.md)
- [Performance and measurements](docs/performance.md)
- [Migration from published 0.2.0](MIGRATING.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)

## License

MIT
