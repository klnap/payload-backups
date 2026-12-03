# `@klnap/payload-backups`

Headless PostgreSQL backups for Payload CMS, with independent execution, configurable retention, integrity verification, encryption, and disaster recovery.

> This package is currently in active development. Its API may change before 1.0.0. Pin an exact version and review the changelog before upgrading.

The registry's published version is `0.2.0`. It predates the current repository candidate: in particular, `0.2.0` has the earlier namespace configuration and includes the former Admin integration. The examples below describe the **unreleased repository candidate**, whose package metadata still says `0.2.0`. Do not use these examples with the published `0.2.0` package. The pending release plan proposes `0.3.0`; it has not been published.

## Install

These commands install the currently published package, version `0.2.0`:

```sh
bun add --exact @klnap/payload-backups@0.2.0
# or
npm install --save-exact @klnap/payload-backups@0.2.0
```

The repository candidate requires Node.js `^22.23.5`, `^24.22.3`, or `>=26.13.1`. Payload integration requires Payload `~3.94.2`. The release plan for the candidate is not yet available from npm.

PostgreSQL client tools (`pg_dump`, `pg_restore`, and `psql`) must be available anywhere backup creation, verification, or restore runs. Install `age` 1.x only when using age encryption or restoring an encrypted snapshot.

## Payload Jobs quick start

Add the plugin to an existing server-side Payload configuration. Keep your application's collections and editor configuration as they are; the package does not add backup-specific Admin UI or REST routes.

```ts
import { postgresAdapter } from "@payloadcms/db-postgres";
import { BACKUP_JOB_QUEUE, backups, cloudflareR2BackupStorage } from "@klnap/payload-backups";
import { buildConfig } from "payload";
import { Authors } from "./collections/Authors";
import { Entries } from "./collections/Entries";
import { Media } from "./collections/Media";
import { Projects } from "./collections/Projects";
import { Users } from "./collections/Users";

export default buildConfig({
  secret: process.env.PAYLOAD_SECRET!,
  db: postgresAdapter({ pool: { connectionString: process.env.DATABASE_URL! } }),
  collections: [Users, Authors, Media, Projects, Entries],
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
    }),
  ],
  jobs: { autoRun: [{ cron: "* * * * *", queue: BACKUP_JOB_QUEUE }] },
});
```

Set `PAYLOAD_SECRET`, `DATABASE_URL`, and the four R2 variables in the server's protected environment. The plugin uses Payload's configured PostgreSQL database by default. `schedule` is a five-field UTC cron expression; Payload evaluates it in the process timezone, so run scheduled Payload Jobs with `TZ=UTC`. The `autoRun` queue runner is required for scheduled jobs.

The first scheduled run occurs at the next matching time. Check the Payload Job result, then verify the committed snapshot from a recovery runner:

```sh
bunx payload-backups list
bunx payload-backups verify <snapshot-id>
```

`verify` checks manifest and artifact integrity and PostgreSQL archive readability. It does not decrypt an encrypted artifact or restore a database. See [restore and recovery](#manual-operations-and-restore).

## Providers and execution

The trigger decides when a run starts. The executor decides where and how execution starts. The database adapter creates, verifies, and restores a database archive. The storage adapter persists snapshot objects under its namespace. The shared engine owns snapshot publication, integrity, encryption, retention, coordination, and restore.

The current first-party options are Payload Jobs, native local cron, and GitHub Actions triggers; local and GitHub Actions executors; the PostgreSQL database adapter; and Cloudflare R2 storage. Provider categories have public TypeScript extension contracts: `BackupTriggerProvider`, `BackupExecutorAdapter`, `BackupDatabaseAdapter`, and `BackupStorageAdapter`. Headless runners compose them with `BackupConfiguration`, `defineBackupConfiguration()`, and `runBackupWithProviders()`.

A custom storage adapter used for mutations must provide atomic conditional writes and declare `coordinationSafe: true`. Read-only storage inspection does not require that capability.

The executor defaults to local execution. Payload Jobs and a local cron invoke the engine on a machine with database and storage access. GitHub Actions can execute the CLI independently, without a running Payload application, or the Payload plugin can dispatch a remote run with `githubActionsBackupExecutor()`:

```ts
import {
  backups,
  cloudflareR2BackupStorage,
  githubActionsBackupExecutor,
} from "@klnap/payload-backups";

backups({
  storage: cloudflareR2BackupStorage({
    accountId: process.env.PAYLOAD_BACKUPS_R2_ACCOUNT_ID!,
    bucket: process.env.PAYLOAD_BACKUPS_R2_BUCKET!,
    accessKeyId: process.env.PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY!,
    namespace: "acme/production",
  }),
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

When GitHub owns recurrence, omit the Payload `schedule`. The server-side dispatch token needs repository-scoped Actions write permission. The hosted runner separately needs database and storage credentials plus network access to PostgreSQL and R2; remote execution does not make an unavailable database reachable. A dispatch accepted by GitHub is not a completed backup. Check the workflow result and committed snapshot. Scheduled events can be delayed or dropped, and native scheduled delivery has not been verified for this candidate.

Generate a native GitHub workflow without overwriting an existing file:

```sh
bunx payload-backups init github-actions
```

The generated workflow supports `workflow_dispatch`. Scheduled execution is opt-in through the repository Actions variable `PAYLOAD_BACKUPS_GITHUB_SCHEDULE=enabled`. Configure database and R2 credentials as Actions secrets. For local cron, `bunx payload-backups init local --cron '17 3 * * *' --namespace acme-production` prints a crontab entry and installation instructions; it never edits the crontab. A trigger schedules or initiates work, while the executor runs it.

## Retention and namespace

The default calendar policy keeps one completed snapshot from each of the newest 14 UTC days, 8 ISO weeks, and 6 UTC months represented in the history. Categories can overlap. Omitted values inherit defaults; zero disables that calendar category. The three newest completed snapshots, pinned snapshots, and snapshots with active restore or verification holds remain protected.

The storage adapter owns the namespace, for example `acme/production`. The engine constructs all object keys within that scope; a custom storage adapter receives already-scoped keys and must not prefix them again. Namespace validation prevents traversal and invalid path segments. Namespaces isolate package objects and coordination in a shared bucket; they are not an application authorization boundary.

New namespaces adopt the normalized policy used by their first mutation. For a namespace with an older coordination state, explicitly adopt once from a runner configured with the intended policy:

```sh
PAYLOAD_BACKUPS_RETENTION='{"daily":14,"weekly":8,"monthly":6}' \
  bunx payload-backups retention-policy adopt --yes
```

Every independent runner in a namespace must use the same normalized policy. A mismatch fails closed before policy-driven pruning. To change policy deliberately, inspect `retention-policy show`, update all runner configuration, and run `retention-policy set --from-revision <revision> --yes` with the new `PAYLOAD_BACKUPS_RETENTION`. Policy changes do not delete snapshots at startup; pruning occurs during backup lifecycle or an explicit `prune` command. Capacity pressure can delete snapshots selected by calendar retention, but never pinned snapshots, active holds, or the newest three; admission fails if those protections prevent sufficient space.

Occurrence IDs make retried delivery idempotent: a completed occurrence is skipped, a live duplicate is not run concurrently, and an interrupted or failed occurrence is not silently retried. Reuse an ID only to retry the same logical request after inspecting its outcome. New independent scheduled runs need distinct occurrence IDs.

## Manual operations and restore

The standalone CLI reads the database and storage directly and does not initialize Payload, Next.js, or the application:

```sh
export PAYLOAD_BACKUPS_STORAGE_DIR=/secure/backups
export PAYLOAD_BACKUPS_NAMESPACE=acme-production
export PAYLOAD_BACKUPS_DATABASE_URL='postgresql://backup_user@db.example/app'

bunx payload-backups create
bunx payload-backups list
bunx payload-backups verify <snapshot-id>
```

For R2, configure `PAYLOAD_BACKUPS_R2_ACCOUNT_ID`, `PAYLOAD_BACKUPS_R2_BUCKET`, `PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID`, and `PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY` instead of `PAYLOAD_BACKUPS_STORAGE_DIR`. Set `PAYLOAD_BACKUPS_RETENTION` to the namespace's adopted JSON policy when it differs from defaults. Other useful commands include `download`, `pin`, `unpin`, `prune --dry-run`, `cleanup --dry-run`, `reconcile --dry-run`, and `doctor`. Run `payload-backups --help` for flags and exit behavior.

Restore is a separate, destructive operation against a fresh empty target. Disconnect application traffic and use a dedicated recovery database. Interactive use prompts for the exact target database name. In automation, provide both `--yes` and the matching `--confirm-target`:

```sh
PAYLOAD_BACKUPS_TARGET_URL='postgresql://restore_user@recovery-db.example/app_recovery' \
  bunx payload-backups restore <snapshot-id> --yes --confirm-target app_recovery
```

For an encrypted snapshot, also provide `--identity <file>` or `--identity-env <variable>`. The private age identity must be available only to the recovery runner. Restore does not require Payload to be running. Do not restore an untrusted archive: PostgreSQL archives may contain executable functions, triggers, and SQL. See [Security](SECURITY.md).

Verification reports distinct results: `completed` means the snapshot committed; `integrity-verified` means the stored artifact and manifest passed integrity checks and the archive was readable; `restore-verified` means a disposable PostgreSQL database was actually restored; `application-verified` additionally means an application callback passed against the recovered database. Archive readability alone does not prove a successful database recovery.

The CLI also provides `release-restore-hold <id> <token> --yes` for an interrupted verification or restore, but use it only after confirming that the process has stopped. `reconcile --dry-run` reports unresolved storage obligations. Do not edit coordination state or remove artifact fences manually; unresolved R2 multipart reservations may remain charged and require provider-side investigation.

## Encryption, signatures, and notifications

Encryption is optional and uses age; configure public recipients for backup writers and retain matching private identities outside the backup storage account. Ed25519 manifest signing is optional and lets readers verify authenticity against trusted public keys. Keep signing private keys and recovery identities separate from database and storage credentials. Checksums detect artifact changes but do not authenticate a manifest by themselves. Losing all matching recovery identities makes encrypted snapshots unrecoverable.

Payload Job notifications can use Payload's configured email adapter. Delivery is best effort and may be repeated after an interrupted send; it does not determine whether the snapshot committed. Independent CLI and GitHub runs are observed through their process or workflow result and stored snapshot.

## Public API and compatibility

The root ESM export provides `backups`, `queueBackup`, `listBackups`, the R2 storage adapter, GitHub executor and trigger helpers, local cron trigger, provider contracts, retention types/helpers, and `verifySnapshotRestore`. `queueBackup()` and `listBackups()` are server-side Payload helpers; configure application-owned `access.manage` and `access.download` callbacks. Missing callbacks deny access. The package does not expose a backup dashboard or HTTP backup endpoints.

Server-side application code can start a manual run with `queueBackup(payload, { req })`. With local execution this queues the Payload Job; with the GitHub executor it dispatches the workflow and reports the execution state separately from backup completion. The caller must authenticate and authorize the request through the configured access callback.

The CLI requires Node.js and the PostgreSQL client tools; Bun is needed only for the examples and repository development. PostgreSQL is the first-party database adapter and Neon is supported through its PostgreSQL connection. The package declares no numeric minimum PostgreSQL server version; compatibility evidence covers PostgreSQL 18.7 with client tools 18.6. `age` 1.x is optional for encrypted artifacts.

See [the changelog](CHANGELOG.md), [performance measurements](PERFORMANCE.md), and [security policy](SECURITY.md). The repository's `example/` directory contains a Payload playground.

## License

MIT
