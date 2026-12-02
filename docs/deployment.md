# Deployment and scheduling

Choose one owner for recurring runs in each storage namespace. A **trigger** decides when to start; an **executor** decides where and how the backup runs. The shared engine creates and verifies the snapshot. Remote triggering does not mean remote execution, and a remote runner still needs access to PostgreSQL and storage.

| Setup                                | Trigger                                 | Executor                    | Payload needed during the backup?                         |
| ------------------------------------ | --------------------------------------- | --------------------------- | --------------------------------------------------------- |
| Payload Jobs                         | Payload schedule or trusted server code | Local by default            | Yes                                                       |
| Native local cron                    | Operating-system cron                   | Standalone CLI              | No                                                        |
| Independent GitHub schedule          | GitHub Actions cron                     | Standalone CLI on runner    | No                                                        |
| Payload-dispatched GitHub run        | Payload request or configured schedule  | GitHub Actions              | Only to initiate the dispatch                             |
| Existing Cloudflare Worker scheduler | Worker dispatch to Payload              | Configured Payload executor | Yes; the dispatch endpoint and job path must be reachable |

## Self-hosted Payload and local execution

The plugin's default executor runs the shared backup engine in the Payload process. To use Payload Jobs for recurring runs, configure a schedule and a queue runner:

```ts
import { BACKUP_JOB_QUEUE, backups } from "@klnap/payload-backups";

const plugin = backups({
  storage,
  retention: { daily: 14, weekly: 8, monthly: 6 },
  notifications: { recipients: ["ops@example.com"] },
  schedule: { cron: "17 3 * * *" },
});
const jobs = { autoRun: [{ cron: "* * * * *", queue: BACKUP_JOB_QUEUE }] };
// Add `plugin` to buildConfig({ plugins }) and `jobs` to buildConfig({ jobs }).
```

Payload schedule expressions use five numeric fields in UTC; set the Payload process timezone to UTC. The queue runner and database tools must be available to the Payload host.

Notification recipients and event overrides are configured in server-side `notifications` options; the package does not add a settings global or Admin screen. An application can queue a trusted manual job with its own authorization, or use the standalone CLI.

For backups while Payload is offline, install a native cron entry that invokes the CLI:

```sh
bunx payload-backups init local --cron '17 3 * * *' --namespace acme/production
```

Review and install the printed entry yourself; the command never edits a crontab. Run it as a dedicated service account with protected database and storage credentials. Set `PAYLOAD_BACKUPS_RETENTION` in that account's environment when overriding the default policy, for example:

```sh
PAYLOAD_BACKUPS_RETENTION='{"daily":7,"weekly":4,"monthly":12}'
```

## GitHub Actions

Two modes use the same generated workflow:

- **Independent scheduled execution:** GitHub's native schedule runs the standalone CLI even when Payload is offline. The runner must connect directly to PostgreSQL and R2.
- **Payload-dispatched remote execution:** Payload uses `githubActionsBackupExecutor` to start the workflow. Payload must be available to initiate the dispatch, but the runner independently connects to PostgreSQL and R2. Dispatch acceptance is not backup completion.

Generate the workflow from the consuming repository:

```sh
bunx payload-backups init github-actions --cron '17 3 * * *'
```

The generator preserves manual `workflow_dispatch`, does not overwrite existing or customized files, and uses `ubuntu-24.04` by default. `--runner ubuntu-latest` selects the moving Ubuntu label. The job installs PostgreSQL 18 client tools and age, requires a full Ubuntu hosted VM with `sudo`, and cannot use `ubuntu-slim`. Commit the workflow and Bun lockfile to the default branch. GitHub schedules use UTC and can be delayed or dropped; do not rely on exact timing.

Set these Actions secrets for independent scheduled execution:

- `PAYLOAD_BACKUPS_DATABASE_URL`
- `PAYLOAD_BACKUPS_R2_ACCOUNT_ID`
- `PAYLOAD_BACKUPS_R2_BUCKET`
- `PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID`
- `PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY`
- Optional: `PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS` and `PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY`

Set Actions variables `PAYLOAD_BACKUPS_NAMESPACE`, optional `PAYLOAD_BACKUPS_RETENTION` as a JSON object, optional `PAYLOAD_BACKUPS_MAX_BYTES`, and `PAYLOAD_BACKUPS_GITHUB_SCHEDULE=enabled` only when this workflow owns recurrence. For signing, configure `PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY` and retain trusted historical public keys. Scope R2 credentials to the backup bucket. For Neon, use a direct PostgreSQL URL. Verify the completed Actions run and the committed snapshot with `bunx payload-backups list` or `bunx payload-backups verify <snapshot-id>`.

For Payload-dispatched execution, compose the remote executor:

```ts
import {
  backups,
  cloudflareR2BackupStorage,
  githubActionsBackupExecutor,
} from "@klnap/payload-backups";

backups({
  storage: cloudflareR2BackupStorage({
    accountId,
    bucket,
    accessKeyId,
    secretAccessKey,
    namespace: "acme/production",
  }),
  executor: githubActionsBackupExecutor({
    owner,
    repository,
    workflow: "payload-backups.yml",
    ref: "main",
    token: process.env.PAYLOAD_BACKUPS_GITHUB_TOKEN!,
  }),
  retention: { daily: 7, weekly: 4, monthly: 12 },
  scheduleSource: "github-actions",
});
```

Keep the server-side token in a secret restricted to Actions write for the selected repository; it is not passed to the workflow. The executor sends the normalized Payload policy with each dispatch, including defaults when the plugin option is omitted. In the generated workflow, a non-empty dispatch `retention` input takes precedence over the Actions variable; otherwise `PAYLOAD_BACKUPS_RETENTION` supplies the policy. For independent schedules, set that variable as the runner's authoritative policy. Invalid non-empty JSON is rejected by the CLI before mutation.

The namespace stores one normalized retention policy and revision. Payload-dispatched execution carries the Payload policy; independent scheduled runners must match the adopted policy or fail closed before pruning. Existing namespaces require explicit adoption, and published 0.2.0 runners must be stopped before migration because they cannot read the versioned state afterward. See [retention and capacity](recovery.md#retention-capacity-pins-and-namespace-isolation) for adoption and policy changes. GitHub's run status and the committed snapshot are separate checks. Current-candidate hosted GitHub Actions execution has not been verified. GitHub plan allowances and scheduling behavior vary; free or exact execution is not promised.

## Vercel-hosted applications

Use the independent GitHub Actions workflow or another compatible runner. The backup process does not run inside or depend on the Payload web application, but it still needs direct network access and credentials for PostgreSQL and storage. No Vercel-specific executor or scheduler is provided.

## Existing Cloudflare Worker scheduler

This compatibility integration is a **trigger**, not a backup engine: the Worker signs an occurrence dispatch to Payload, and the configured Payload executor performs the backup. Payload's dispatch endpoint and job path must be reachable. The Worker does not receive retention settings; the Payload plugin configuration owns that policy.

1. Generate the Worker project and inspect the generated files and selected Worker name. Do not overwrite customized files or reuse another Worker name.

   ```sh
   bunx payload-backups init cloudflare
   cd workers/payload-backups
   bun install
   ```

2. Log in and verify the account with `wrangler whoami`. In that account's Workers list, confirm the chosen name is unused. Stop if a Worker with that name exists; do not overwrite it. `deployments list` requires an existing Worker and is used only after the first deployment.

   ```sh
   bunx wrangler login
   bunx wrangler whoami
   ```

   Use the name supplied to `init cloudflare` if customized. This name check is not atomic against another deployment.

3. Set `BACKUP_DISPATCH_URL` in `wrangler.jsonc` to `https://<payload-host>/api/payload-backups/dispatch` (include any configured Payload route prefix). Generate at least 32 random secret bytes and set it as `BACKUP_SCHEDULER_SECRET` in the protected Payload environment. Never put the secret in `wrangler.jsonc`, source control, or command-line arguments.

4. Immediately before deploying, recheck the account and verify in the Workers list that the name is still unused. Then deploy:

   ```sh
   bunx wrangler deploy
   ```

   Verify that the new deployment is the task-owned Worker. Its hourly cron has no backup schedule until Payload syncs one.

   ```sh
   bunx wrangler deployments list --name payload-backups
   ```

5. Before changing the secret, recheck the account and verify that the Worker name refers to the Worker created in step 4. Then add the secret:

   ```sh
   bunx wrangler whoami
   bunx wrangler deployments list --name payload-backups
   ```

   ```sh
   bunx wrangler secret put BACKUP_SCHEDULER_SECRET
   ```

   Enter the same value configured on Payload at the prompt. Wrangler deploys a new Worker version when the secret changes. Do not pass the value as a command argument. See Cloudflare's [Worker secrets documentation](https://developers.cloudflare.com/workers/configuration/secrets/) for details.

6. Before syncing a schedule, verify the account and confirm the deployment is still the task-owned Worker. From a trusted Payload-side setup script, register the schedule and check Worker health:

   ```sh
   bunx wrangler whoami
   bunx wrangler deployments list --name payload-backups
   ```

   ```ts
   import { cloudflareBackupScheduler } from "@klnap/payload-backups";

   const scheduler = cloudflareBackupScheduler({
     workerUrl: "https://payload-backups.<account>.workers.dev",
     secret: process.env.BACKUP_SCHEDULER_SECRET!,
   });
   await scheduler.syncSchedule({ cron: "17 3 * * *", namespace: "acme/production" });
   const health = await scheduler.health();
   if (health.status !== "healthy") throw new Error("Backup schedule is not healthy");
   ```

7. Check the Payload job result and then verify the committed snapshot with the CLI. Worker health reports scheduler state; an accepted dispatch only means Payload received the occurrence. Duplicate occurrences are deduplicated. A failed occurrence is not automatically retried; investigate it and start a new manual occurrence.

Initialization is offline and never deploys. If it reports a stale local lock, first confirm no initializer is active; remove only that initializer's lock and task-created partial target files. A disposable Worker dispatch was verified in a historical run on 2026-11-29; it is not current-candidate hosted verification. Current-candidate R2 verification is blocked.

## Custom providers

Implement the public `BackupTriggerProvider`, `BackupExecutorAdapter`, `BackupDatabaseAdapter`, or `BackupStorageAdapter` contract and compose providers directly. `BackupConfiguration`, `defineBackupConfiguration`, and `runBackupWithProviders` provide a headless path without initializing Payload.

An executor receives a stable request ID and the normalized retention policy. A custom remote executor must forward both to the actual runner and preserve accepted/running/completed/failed/unknown semantics. Storage owns credentials and namespace and receives already-scoped keys. The shared engine retains snapshot lifecycle and integrity logic; no provider registry is required.
