# Provider contracts

Backup creation, encryption, verification, retention and restore stay in the shared engine. Providers
only supply scheduling, execution, or object persistence. The root package exports the stable
`BackupTriggerProvider`, `BackupExecutorAdapter` and `BackupStorageAdapter` TypeScript contracts.
Provider names and trigger capability strings are open; do not add provider names to core unions.

## Trigger providers

`BackupTriggerProvider` generates native configuration. Its synchronous `generate` method receives a
UTC five-field cron, namespace and argument-vector command, and returns configuration text plus
operator instructions. It must not edit a user's crontab or start an in-process scheduler. The
first-party `localCronBackupTrigger()` and `githubActionsBackupTrigger()` helpers implement it.

```ts
import type { BackupTriggerProvider } from "@klnap/payload-backups";

const trigger: BackupTriggerProvider = {
  name: "acme/systemd-timer",
  capabilities: ["recurring", "native-configuration"],
  generate({ cron, command }) {
    return {
      configuration: `# schedule ${cron}; command: ${command.map(JSON.stringify).join(" ")}`,
      instructions: ["Install the generated configuration as the backup service account."],
    };
  },
};
```

The contract receives no storage credentials. Escape every command argument for the target
configuration format and keep credentials in the scheduler's protected environment.

## Execution providers

`BackupExecutorAdapter` implements `execute(request, runLocally)`. A local executor invokes the
callback and reports its result. A remote executor dispatches one stable `requestId`, reports
acceptance separately from completion, and may implement `status` for reconciliation. It must
propagate definite rejection and report ambiguous outcomes as unknown; it must not claim completion
when a remote job is merely accepted. `databaseEngines`, when present, declares supported engines.

```ts
import type { BackupExecutorAdapter } from "@klnap/payload-backups";

const executor: BackupExecutorAdapter = {
  name: "acme-runner",
  mode: "local",
  async execute(request, runLocally) {
    const result = await runLocally();
    return result.status === "completed"
      ? { requestId: request.requestId, state: "completed", snapshotId: result.snapshotId }
      : { requestId: request.requestId, state: "failed", message: "Backup did not complete" };
  },
};
```

Executors receive no storage credentials. They may invoke only the supplied lifecycle callback for
local work. Remote executors need their own narrowly scoped dispatch credentials and must not log
them.

## Storage providers

`BackupStorageAdapter` implements atomic `put`, `get`, `stat`, complete `list`, and idempotent
`delete`. It must enforce safe relative keys and honor the conditional-write, cancellation, ambiguity,
and coordination requirements documented in its public type. Declare `coordinationSafe` only when
the implementation meets those guarantees. Storage credentials belong only in the storage adapter.

```ts
import type { BackupStorageAdapter } from "@klnap/payload-backups";

// Implement every method in BackupStorageAdapter and preserve its conditional-write semantics.
declare const storage: BackupStorageAdapter;
```

## Composition

Keep providers together in the consuming application and pass the execution and storage providers
through the existing plugin option names. Generate native trigger configuration explicitly:

```ts
import { backups, localCronBackupTrigger } from "@klnap/payload-backups";
import type { BackupExecutorAdapter, BackupStorageAdapter } from "@klnap/payload-backups";

declare const storage: BackupStorageAdapter;
declare const executor: BackupExecutorAdapter;

const providers = {
  trigger: localCronBackupTrigger(),
  execution: executor,
  storage,
};

const cron = providers.trigger.generate({
  cron: "17 3 * * *",
  namespace: "acme/production",
  command: [process.execPath, "/absolute/app/node_modules/.bin/payload-backups", "create"],
});

backups({
  storage: providers.storage,
  executor: providers.execution,
  namespace: "acme/production",
});
```

Replace the example executor and absolute CLI path with the application's selected implementations.
The trigger configuration is generated independently of Payload startup. For example,
`payload-backups init local --cron '17 3 * * *' --namespace acme/production` prints a cron entry; add it
to the service account's crontab only after review. GitHub Actions runs
the CLI directly and supports both `schedule` and `workflow_dispatch`. GitHub schedule events run on
the default branch in UTC and can be delayed or dropped under load. Payload Jobs and the existing
Cloudflare Worker integration remain supported for compatibility.
