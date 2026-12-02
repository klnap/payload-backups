# GitHub Actions execution

GitHub Actions can run the standalone backup CLI on a GitHub-hosted Linux runner. The runner reads
PostgreSQL directly and writes the normal snapshot manifest and artifact to R2. It does not load
Payload, initialize the application, or send a dump to GitHub Actions artifacts.

## Generate the workflow

From the consuming Git repository, run:

```sh
bunx payload-backups init github-actions
```

The command writes `.github/workflows/payload-backups.yml` in the Git root. It never overwrites an
existing workflow. Repeating initialization with the same contents is a no-op; customized or
unrelated workflows are left alone.

For a monorepo, point `--dir` at the application package while workflow output stays in the Git
root:

```sh
bunx payload-backups init github-actions --dir apps/cms --cron '17 3 * * *'
```

`--root` selects a repository from elsewhere in the working tree. `--name` selects a simple
workflow filename. `--path` selects a filename under `.github/workflows/`. The application
directory must be inside the repository and contain `package.json`. A root Bun lockfile is used
for a workspace; otherwise the application directory must contain its own Bun lockfile. Commit
`bun.lock` (or legacy `bun.lockb`) so the runner can install with `--frozen-lockfile`.

The scaffold has a daily 03:17 UTC schedule and `workflow_dispatch`. Pass `--cron` to select another
five-field numeric UTC cron expression. Scheduled workflows run from the repository's default branch. A cron
event creates a backup only when the `PAYLOAD_BACKUPS_GITHUB_SCHEDULE` Actions variable is set to
`enabled`. This makes the schedule opt-in and prevents it from duplicating an existing Payload or
Worker schedule by default. Set the variable only when `scheduleSource: "github-actions"` owns the
schedule. Manual dispatch is limited to the default branch, so selecting an untrusted branch cannot
execute code with backup secrets. The default branch must contain the workflow before scheduling can
start.

## Configure protected values

Add these repository or organization **Actions secrets**:

- `PAYLOAD_BACKUPS_DATABASE_URL`: a PostgreSQL URL. For Neon use a direct, non-pooled URL.
- `PAYLOAD_BACKUPS_R2_ACCOUNT_ID`
- `PAYLOAD_BACKUPS_R2_BUCKET`
- `PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID`
- `PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY`
- `PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS`: optional whitespace-separated age public recipients.
- `PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY`: optional Ed25519 PEM private key for manifest signing.

To enable signing, set the Actions variable `PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY` to the matching
public key. Existing workflows need both values in the backup step's environment. Keep the private
key on the backup runner. See [manifest signing](encryption.md#authenticate-manifests-independently-of-storage).

Add these repository **Actions variables**:

- `PAYLOAD_BACKUPS_NAMESPACE`: stable namespace such as `acme/production`. It must match the
  Payload plugin's namespace.
- `PAYLOAD_BACKUPS_MAX_BYTES`: optional positive decimal-byte capacity budget.
- `PAYLOAD_BACKUPS_GITHUB_SCHEDULE`: set to `enabled` only when GitHub Actions owns the recurring
  schedule; leave unset when Payload Jobs or a Cloudflare Worker owns it.

Use an R2 key restricted to the backup bucket. Keep the PostgreSQL credential, R2 secret access key,
and any private encryption identity out of workflow inputs and source control. The runner only needs
an age public recipient; restore identities remain outside GitHub.

The workflow installs Bun dependencies from the consuming repository's lockfile and a PostgreSQL 18
client from the official PostgreSQL apt repository. It checks the repository signing-key fingerprint
before installing the client. Actions are pinned to immutable commit SHAs. The job token has only
`contents: read`; no pull-request event or untrusted checkout is used.

## Configure Payload

Payload still needs the normal R2 storage adapter to show snapshot history and Admin controls. Keep
the GitHub token and repository coordinates on the server:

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
  }),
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

Set `PAYLOAD_BACKUPS_GITHUB_TOKEN` as a server-only Payload environment secret. Use a fine-grained
personal access token restricted to this one repository with **Actions: write**. GitHub documents
this as the minimum permission for workflow dispatch; the same grant allows the executor to read the
run status. The token is never passed to the workflow.

When GitHub Actions owns the recurring schedule, configure
`scheduleSource: "github-actions"` and omit both `schedule` and `scheduler`. Plugin configuration
rejects another configured scheduler in this mode. Do not create a second scheduled workflow for the
same namespace and policy.

For self-hosted Payload, omit `executor` to keep local execution. Payload Jobs and Cloudflare Workers
remain supported schedule sources. Set `scheduleSource: "payload"` with `schedule`, or
`scheduleSource: "cloudflare-worker"` with the Worker dispatch secret. Configure only the selected
schedule source. A Cloudflare Worker still needs the Payload dispatch endpoint to be available;
GitHub's native schedule does not.

## Run and observe backups

- **Payload Admin:** Create backup checks the existing `access.manage` rule and dispatches a
  workflow. The view reports `accepted`, `running`, `completed`, `failed`, or `unknown`, and
  shows the run ID and link when GitHub returns them. An HTTP success from dispatch means only that
  GitHub accepted the request.
- **GitHub:** Use **Actions → Payload database backup → Run workflow**. Leave `request_id` empty
  for a GitHub-generated run ID, or use a stable identifier when you are retrying the same logical
  request. The workflow passes that value only as an execution identifier.
- **Schedule:** GitHub runs the committed default-branch workflow. The schedule is the source of
  truth when `scheduleSource` is `github-actions`.

The executor uses a stable request ID, create-only execution marker and the existing namespace
occurrence markers. A lost dispatch response is reported as unknown; it is reconciled against
workflow runs by the stable run title. The executor does not dispatch the same request again when
its outcome is ambiguous. The shared occurrence claim and R2 namespace lease prevent duplicate
snapshot publication and unsafe overlap.

R2 manifests and artifacts remain authoritative. The Payload application can be stopped during a
scheduled run; the runner does not need a completion callback. Admin history reflects the committed
R2 snapshot after Payload is available again.

## Verification and restore

The Admin Verify action needs `pg_restore` on the Payload host and reports that limitation clearly
with a remote executor. Run `payload-backups verify <snapshot-id>` in an environment with the
PostgreSQL client to verify the stored artifact and archive. Restore remains a standalone CLI
operation and still requires an explicit empty target database; the scaffold has no remote restore
operation.

The runner never sends completion mail through Payload. Local Payload execution continues to use the
configured Payload email adapter. When the application is unavailable, there is no Payload
notification; the GitHub run and committed R2 snapshot remain available independently.

## Runtime, schedule and usage limits

GitHub's standard hosted runner is Ubuntu 24.04. The generated workflow uses Bun 1.4.5 and
PostgreSQL client 18, so the PostgreSQL server must be version 18 or older. Update the generated
client installation when adopting a newer PostgreSQL major.

GitHub documents a five-minute minimum scheduled interval. Schedules use UTC, run only from the
default branch, and may be delayed or dropped during high load. Choose a time away from the top of
the hour and monitor run history; exact scheduling is not guaranteed. GitHub can disable scheduled
workflows in public repositories after 60 days without repository activity.

Standard GitHub-hosted runner use is free for public repositories. Private-repository usage draws
from the account's included compute allowance and can be billed after that allowance is exhausted.
Usage may share an allowance with other GitHub products. Check the repository owner's plan, Actions
limits, usage, and spending controls. This integration does not promise unlimited free execution.

See GitHub's documentation for [workflow dispatch and permissions](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event),
[workflow run status](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run),
[scheduled workflow behavior](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onschedule),
[billing and usage](https://docs.github.com/en/actions/concepts/billing-and-usage), and
[workflow security](https://docs.github.com/en/actions/reference/security/secure-use).

## Custom executor

Implement `BackupExecutorAdapter` and pass it to `backups({ executor })`. Its `mode` selects local
or remote operation. The executor receives a stable request ID and a local lifecycle callback; a
remote adapter dispatches its own runner and must not call the callback. Return `accepted` until the
external service confirms a state, never mark dispatch success as backup completion. Implement
`status` when the remote service can report run progress. Keep repository, trusted ref, credentials,
database URL, and storage destination in trusted server or runner configuration; the Admin request
contains no such values.

`defineBackupExecutor(adapter)` validates the contract. Custom executors reuse the same storage,
snapshot lifecycle, occurrence markers, retention, capacity, encryption, and verification core by
running the standalone CLI or calling the local callback.
