# `@klnap/payload-backups`

Headless PostgreSQL backups for Payload CMS, with independent execution, configurable retention, integrity verification, encryption, and disaster recovery.

> **Maintenance status:** Feature development is complete. The API may change before 1.0.0. Pin an exact version and review the changelog before upgrading.

See the [changelog](CHANGELOG.md) for the release history and breaking changes.

## Install

Install an exact version:

```sh
bun add --exact @klnap/payload-backups
# or
npm install --save-exact @klnap/payload-backups
```

The package requires Node.js `^22.23.5`, `^24.22.3`, or `>=26.13.1`. Payload integration requires Payload `~3.94.2`, an optional peer dependency that you install in the Payload application. The standalone CLI and the `/headless` entry point do not need it; see [entry points](#public-api-and-compatibility).

PostgreSQL client tools (`pg_dump`, `pg_restore`, and `psql`) must be available anywhere backup creation, verification, or restore runs. Install `age` 1.x only when using age encryption or restoring an encrypted snapshot. Both key types are supported; see [Encryption](#encryption-signatures-and-notifications).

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
bunx @klnap/payload-backups list
bunx @klnap/payload-backups verify <snapshot-id>
```

These commands need the same storage credentials and namespace as the plugin. See [CLI configuration](#cli-configuration) and [restore and recovery](#manual-operations-and-restore). `verify` checks stored integrity, not restorability; see [what verification proves](#what-verification-proves).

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

When GitHub owns recurrence, omit the Payload `schedule`. The server-side dispatch token needs repository-scoped Actions write permission. The hosted runner separately needs database and storage credentials plus network access to PostgreSQL and R2; remote execution does not make an unavailable database reachable. A dispatch accepted by GitHub is not a completed backup. Check the workflow result and committed snapshot. Scheduled events can be delayed or dropped, and this repository has no hosted end-to-end evidence for native scheduled delivery.

Generate a native GitHub workflow without overwriting an existing file:

```sh
bunx @klnap/payload-backups init github-actions
```

The generated workflow supports `workflow_dispatch`. Scheduled execution is opt-in through the repository Actions variable `PAYLOAD_BACKUPS_GITHUB_SCHEDULE=enabled`. Configure database and R2 credentials as Actions secrets. For local cron, `bunx @klnap/payload-backups init local --cron '17 3 * * *' --namespace acme/production` prints a crontab entry and installation instructions; it never edits the crontab. A trigger schedules or initiates work, while the executor runs it.

## Retention and namespace

The default calendar policy keeps one completed snapshot from each of the newest 14 UTC days, 8 ISO weeks, and 6 UTC months represented in the history. Categories can overlap. Omitted values inherit defaults; zero disables that calendar category. The three newest completed snapshots, pinned snapshots, and snapshots with active restore or verification holds remain protected.

The storage adapter owns the namespace, for example `acme/production`. The engine constructs all object keys within that scope; a custom storage adapter receives already-scoped keys and must not prefix them again. Namespace validation prevents traversal and invalid path segments. Namespaces isolate package objects and coordination in a shared bucket; they are not an application authorization boundary.

New namespaces adopt the normalized policy used by their first mutation. For a namespace with an older coordination state, explicitly adopt once from a runner configured with the intended policy:

```sh
PAYLOAD_BACKUPS_RETENTION='{"daily":14,"weekly":8,"monthly":6}' \
  bunx @klnap/payload-backups retention-policy adopt --yes
```

Every independent runner in a namespace must use the same normalized policy. A mismatch fails closed before policy-driven pruning. To change policy deliberately, inspect `retention-policy show`, update all runner configuration, and run `retention-policy set --from-revision <revision> --yes` with the new `PAYLOAD_BACKUPS_RETENTION`. Policy changes do not delete snapshots at startup; pruning occurs during backup lifecycle or an explicit `prune` command. Capacity pressure can delete snapshots selected by calendar retention, but never pinned snapshots, active holds, or the newest three; admission fails if those protections prevent sufficient space.

Occurrence IDs make retried delivery idempotent: a completed occurrence is skipped, a live duplicate is not run concurrently, and an interrupted or failed occurrence is not silently retried. Reuse an ID only to retry the same logical request after inspecting its outcome. New independent scheduled runs need distinct occurrence IDs.

## Manual operations and restore

The standalone CLI reads the database and storage directly and does not initialize Payload, Next.js, or the application. The binary is named `payload-backups`; the npm package is `@klnap/payload-backups`. There is no unscoped `payload-backups` package, so a runner without a local installation must name the scoped package:

```sh
bunx @klnap/payload-backups <command>
# or
npx @klnap/payload-backups <command>
```

On recovery runners, pin the version you have tested: `bunx @klnap/payload-backups@<version> <command>`. Inside a project that has the package installed, `bunx payload-backups <command>` and `npx payload-backups <command>` run the local binary. The examples below use the scoped form, which works in both cases.

### CLI configuration

The CLI is configured through environment variables or flags, not through your Payload config. Reuse the values the plugin was given. The namespace must match exactly; a different namespace is a different, empty history.

| Plugin configuration                                                             | CLI environment variable                                                                                                                                                                     |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cloudflareR2BackupStorage({ accountId, bucket, accessKeyId, secretAccessKey })` | `PAYLOAD_BACKUPS_R2_ACCOUNT_ID`, `PAYLOAD_BACKUPS_R2_BUCKET`, `PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID`, `PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY` (all four)                                          |
| `namespace`, for example `acme/production`                                       | `PAYLOAD_BACKUPS_NAMESPACE` or `--namespace`                                                                                                                                                 |
| `retention`                                                                      | `PAYLOAD_BACKUPS_RETENTION`, a JSON policy such as `{"daily":14,"weekly":8,"monthly":6}`                                                                                                     |
| `encryption.recipients`                                                          | `PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS`, whitespace-separated age public keys (used by `create`)                                                                                             |
| `manifestSigning`                                                                | `PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY`; also `PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY` on writers and `PAYLOAD_BACKUPS_MANIFEST_TRUSTED_PUBLIC_KEYS` (JSON array of PEM keys) after key rotation |
| Payload's database connection                                                    | `PAYLOAD_BACKUPS_DATABASE_URL`, read by `create` only                                                                                                                                        |
| Restore target                                                                   | `PAYLOAD_BACKUPS_TARGET_URL`, read by `restore` only                                                                                                                                         |

Filesystem storage replaces the R2 variables with `PAYLOAD_BACKUPS_STORAGE_DIR` or `--storage-dir`; set one storage kind, not both. `PAYLOAD_BACKUPS_MAX_BYTES` or `--max-bytes` sets an optional capacity budget. If the plugin uses `manifestSigning`, set the same public key for the CLI so manifests are authenticated when read. Commands other than `create` and `restore` need no database access.

### Back up, locate, verify, restore

```sh
export PAYLOAD_BACKUPS_R2_ACCOUNT_ID=...
export PAYLOAD_BACKUPS_R2_BUCKET=...
export PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID=...
export PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY=...
export PAYLOAD_BACKUPS_NAMESPACE=acme/production
export PAYLOAD_BACKUPS_DATABASE_URL='postgresql://backup_user@db.example/app'

bunx @klnap/payload-backups create          # or wait for a scheduled run
bunx @klnap/payload-backups list            # "<snapshot-id>  <createdAt>  <bytes>"
bunx @klnap/payload-backups verify <snapshot-id>
```

Other useful commands include `download`, `pin`, `unpin`, `prune --dry-run`, `cleanup --dry-run`, `reconcile --dry-run`, and `doctor`. Run `payload-backups --help` for flags and exit behavior. Add `--json` for machine-readable output.

Restore is a separate, destructive operation against a fresh empty target. Disconnect application traffic and use a dedicated recovery database. Interactive use prompts for the exact target database name. In automation, provide both `--yes` and the matching `--confirm-target`:

```sh
PAYLOAD_BACKUPS_TARGET_URL='postgresql://restore_user@recovery-db.example/app_recovery' \
  bunx @klnap/payload-backups restore <snapshot-id> --yes --confirm-target app_recovery
```

For an encrypted snapshot, also provide `--identity <file>` or `--identity-env <variable>`. The private age identity must be available only to the recovery runner. Restore does not require Payload to be running. Do not restore an untrusted archive: PostgreSQL archives may contain executable functions, triggers, and SQL. See [Security](SECURITY.md).

### What verification proves

The CLI `verify` command reports `integrity-verified`. The levels differ in what they prove:

| Level                  | Proves                                                                                                                                 | Produced by                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `completed`            | The snapshot committed.                                                                                                                | A backup run                                      |
| `integrity-verified`   | The manifest, and the stored artifact's size and SHA-256, match. For an unencrypted snapshot, the PostgreSQL archive is also readable. | `verify`                                          |
| `restore-verified`     | The archive restored into a disposable PostgreSQL database.                                                                            | `verifySnapshotRestore()`                         |
| `application-verified` | An application callback also passed against the recovered database.                                                                    | `verifySnapshotRestore()` with `checkApplication` |

For an encrypted snapshot, `verify` checks the ciphertext hash only. It never takes an identity, so it does not prove that the artifact decrypts, that the archive is readable, or that restore succeeds. Prove those with a recovery drill that supplies the identity: `verifySnapshotRestore()` or a restore into a disposable database.

The CLI also provides `release-restore-hold <id> <token> --yes` for an interrupted verification or restore, but use it only after confirming that the process has stopped. `reconcile --dry-run` reports unresolved storage obligations. Do not edit coordination state or remove artifact fences manually; unresolved R2 multipart reservations may remain charged and require provider-side investigation.

### Temporary workspaces

Backup, verification, and restore work in a private `payload-backups-work-<namespace>-<pid>-<random>` directory under the system temporary directory (`TMPDIR`). The directory is removed when the operation ends, whether it succeeds or fails. While an operation runs, its owner refreshes the directory every minute. A later operation removes a leftover directory only if it belongs to your user, was created in the same PID namespace, its process no longer exists, and nothing has refreshed it for six hours. Uncertain ownership is never treated as abandoned.

- A workspace killed mid-operation (for example by `SIGKILL`) can hold a plaintext database archive until a later operation reclaims it. Restrict access to the temporary directory.
- Directories from 0.4.0 and earlier have no recorded owner and are not reclaimed automatically. Delete one by hand only after confirming that no running operation owns it.
- Runners on 0.4.0 or earlier still delete any such directory older than six hours, active or not. Upgrade every runner that shares a temporary directory, or give each version its own.
- Runners in different PID namespaces (for example separate containers) must not share a temporary directory. A process in one namespace cannot see the processes of another, so such directories are kept, not reclaimed. Give each container its own `TMPDIR`.

## Encryption, signatures, and notifications

Encryption is optional and uses the `age` CLI; the package validates recipients and delegates all cryptography to age. Set `encryption: { recipients: ["age1..."] }` with public recipients for backup writers, and retain matching private identities outside the backup storage account. Recipients are native age keys of one kind: X25519 (`age1...`, any age 1.x) or post-quantum hybrid ML-KEM-768 + X25519 (`age1pq1...`, from `age-keygen -pq` in age 1.3 or later and the default in 1.4; the same age version must run backup and restore). age refuses to encrypt to both kinds at once, so every recipient must be the same kind. Age plugin and SSH recipients are not supported. Restore takes the matching identity (`AGE-SECRET-KEY-1...` or `AGE-SECRET-KEY-PQ-1...`) with `--identity`. Post-quantum keys are about 2 KB each; they work in `PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS` and the plugin option, but on Windows hosts the command-line length limits the number of recipients. Existing X25519 snapshots stay restorable with their identities; a new recipient kind applies only to new backups. Ed25519 manifest signing is optional: `manifestSigning: { publicKey, privateKey, trustedPublicKeys }` lets readers verify authenticity against trusted public keys (`privateKey` only on writers; `trustedPublicKeys` for rotated keys). The [CLI configuration](#cli-configuration) table lists the matching environment variables. Keep signing private keys and recovery identities separate from database and storage credentials. Checksums detect artifact changes but do not authenticate a manifest by themselves. Losing all matching recovery identities makes encrypted snapshots unrecoverable.

Payload Job notifications can use Payload's configured email adapter. Delivery is best effort and may be repeated after an interrupted send; it does not determine whether the snapshot committed. Independent CLI and GitHub runs are observed through their process or workflow result and stored snapshot.

## Public API and compatibility

The package has two ESM entry points. `@klnap/payload-backups/headless` provides the provider contracts, `defineBackupConfiguration()`, `runBackupWithProviders()`, `verifySnapshotRestore()`, the R2 storage adapter, the GitHub executor and trigger helpers, the local cron trigger, and retention types and helpers. It type-checks and runs without Payload. The root `@klnap/payload-backups` re-exports all of that and adds the Payload plugin (`backups`, `queueBackup`, `listBackups`, `BACKUP_JOB_QUEUE`); its declarations reference Payload types, so import it only in a project where Payload is installed. The `payload-backups` binary needs no Payload.

The root ESM export provides `backups`, `queueBackup`, `listBackups`, the R2 storage adapter, GitHub executor and trigger helpers, local cron trigger, provider contracts, retention types/helpers, and `verifySnapshotRestore`. `queueBackup()` and `listBackups()` are server-side Payload helpers; configure application-owned `access.manage` and `access.download` callbacks. Missing callbacks deny access. The package does not expose a backup dashboard or HTTP backup endpoints.

Server-side application code can start a manual run with `queueBackup(payload, { req })`. With local execution this queues the Payload Job; with the GitHub executor it dispatches the workflow and reports the execution state separately from backup completion. The caller must authenticate and authorize the request through the configured access callback.

The CLI requires Node.js and the PostgreSQL client tools; Bun is needed only for the examples and repository development. PostgreSQL is the first-party database adapter and Neon is supported through its PostgreSQL connection. The package declares no numeric minimum PostgreSQL server version; compatibility evidence covers PostgreSQL 18.7 with client tools 18.6. `age` 1.x is optional for encrypted artifacts; encryption, including post-quantum recipients, is tested with age 1.3.2 and 1.4.0.

A backup writes the `pg_dump` archive to a temporary file before upload, so the runner needs at least the archive size in free disk (more when encrypting, which writes a second file). In the measurements, a 211 MB database produced an 87 MB archive in about 10 seconds with roughly 115 MiB of process memory. These are directional results from one host; see the [performance measurements](https://github.com/klnap/payload-backups/blob/main/PERFORMANCE.md) in the repository.

See [the changelog](CHANGELOG.md) and [security policy](SECURITY.md). The repository's `example/` directory contains a Payload playground.

## License

MIT
