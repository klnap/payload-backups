# Migrating to 0.2

Version 0.2 removes low-level helpers that duplicated supported CLI or plugin operations, and removes
test controls from the Cloudflare R2 configuration type.

## Use the CLI for deletion and scaffolding

The root exports `deleteSnapshot`, `checkDeletion` and `DeleteOptions` are removed. These functions
required an internal snapshot context and exposed an override for pinned snapshots. Use the guarded
`payload-backups delete <id>` command, or the Payload Admin operations with their configured access
checks.

The root exports `generateCloudflareProject` and `generateGitHubActionsWorkflow` are removed. Use
`payload-backups init cloudflare` and `payload-backups init github-actions`, which preserve existing
files and apply the documented project defaults.

## Pass executor adapters directly

`defineBackupExecutor` is no longer exported from the package root. The plugin validates the configured
executor itself. Type custom executors directly with `BackupExecutorAdapter`:

```ts
import type { BackupExecutorAdapter } from "@klnap/payload-backups";

const executor = {
  name: "custom-runner",
  mode: "remote",
  async execute(request, runLocally) {
    // Dispatch this request to the application's runner.
    return { requestId: request.requestId, state: "accepted" };
  },
} satisfies BackupExecutorAdapter;
```

`localBackupExecutor` is no longer exported because local execution is the plugin default. Omit the
`executor` option to use it.

`defineBackupScheduler`, `BackupSchedulerAdapter`, `SchedulerHealth`, `ScheduleSpec`,
`payloadBackupScheduler` and `payloadBackupSchedule` are no longer root exports. The plugin owns
its Payload scheduler integration; configure recurring execution through `backups({ schedule })`.
`BACKUP_JOB_QUEUE` remains exported because applications can configure Payload's queue-filtered
`jobs.autoRun` or `payload.jobs.run` without duplicating the plugin's queue name. See the Payload
queue example in the README.
The low-level cron parser and signed dispatch handler (`parseCron`, `CronError`, `handleBackupDispatch`,
`AcceptOccurrence` and `DISPATCH_PATH`) are also private; the plugin validates its schedule and owns
the dispatch route.

`ManifestEncryption` is also removed from the root because it described internal manifest data without
an accompanying public manifest API.

## Remove R2 test controls

`CloudflareR2Options.client` and `.limits` are removed. They were test seams, not supported production
configuration. The R2 adapter now always creates its SDK client from the account and credentials and
uses provider-safe upload sizes. Keep fake clients and reduced limits inside tests.
