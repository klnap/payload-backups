# payload-backups CLI

The CLI runs the same snapshot lifecycle as the library. Storage commands use filesystem storage
when `--storage-dir` or `PAYLOAD_BACKUPS_STORAGE_DIR` is set, or Cloudflare R2 when all four
`PAYLOAD_BACKUPS_R2_*` variables are set. Every command needs `--namespace` or
`PAYLOAD_BACKUPS_NAMESPACE`. Do not configure both storage modes in one invocation.

Keep the filesystem storage directory and its parent path under trusted operator control. The adapter
refuses symlinked object paths beneath the configured root, but filesystem storage is not an isolation
boundary against a local principal that can modify the directory tree or run as the backup service user.

Output is human text by default. `--json` prints machine output on stdout. Errors go to stderr,
as `{"error": "..."}` with `--json`.

Exit codes: `0` success, `1` operation failed, `2` usage error or refused action.

Connection strings are never printed. Restore prints only `host:port/database`.

## Commands

| Command                                                                                                   | Confirmation                                                                                                | Without a terminal and without `--yes`            | Notes                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`                                                                                                  | none                                                                                                        | runs                                              | Reads `PAYLOAD_BACKUPS_DATABASE_URL`. `--max-bytes` sets the budget.                                                                                                                                                                                                                                                            |
| `list`                                                                                                    | none                                                                                                        | runs                                              | Lists completed snapshots and pinned state.                                                                                                                                                                                                                                                                                     |
| `download <id> [--out <path>] [--force]`                                                                  | none                                                                                                        | runs                                              | Copies the artifact, checks size and SHA-256, then writes `--out` (default `<id>.dump`). Refuses an existing file unless `--force`.                                                                                                                                                                                             |
| `verify <id>`                                                                                             | none                                                                                                        | runs                                              | Checks the state commit, manifest hash, artifact hash, and archive readability.                                                                                                                                                                                                                                                 |
| `pin <id>` / `unpin <id>`                                                                                 | none                                                                                                        | runs                                              | Pinned snapshots are never pruned.                                                                                                                                                                                                                                                                                              |
| `prune [--dry-run]`                                                                                       | `y` prompt, default No; shows the plan first                                                                | exit 2 unless `--yes`                             | `--dry-run` prints the plan and reclaimable bytes only. Nothing to prune runs without a prompt.                                                                                                                                                                                                                                 |
| `cleanup [--dry-run]`                                                                                     | `y` prompt, default No; shows the plan first                                                                | exit 2 unless `--yes`                             | Resolves reservations only when safe, then removes orphaned uploads older than 24 hours. R2 reservations with possible delayed multipart creation stay charged. Committed snapshots are never touched. `--dry-run` prints the plan only. Runs under the namespace lease, like `prune`.                                          |
| `reconcile [--dry-run]`                                                                                   | `y` prompt, default No; shows the plan first                                                                | exit 2 unless `--yes` or `--dry-run`              | Classifies unresolved storage obligations per namespace and applies the safe ones. Exit 1 when an operator must intervene; see [Reconcile](#reconcile).                                                                                                                                                                         |
| `delete <id>`                                                                                             | `y` prompt, default No; shows id, namespace, creation date, size, pinned state, and that it is irreversible | exit 2 unless `--yes`                             | Deletes one committed snapshot. Refused with exit 2 when the snapshot is pinned (unpin first), is one of the 3 newest completed snapshots, is not committed, or does not exist. These refusals hold with `--yes`. An interrupted delete leaves the snapshot unlisted; running `delete <id>` again removes the leftover objects. |
| `restore <id>`                                                                                            | type the exact target database name                                                                         | exit 2 unless `--yes --confirm-target <database>` | Reads `PAYLOAD_BACKUPS_TARGET_URL`. Shows the source snapshot, target, verification result, and whether the target is empty. Refuses user objects, including non-table objects and event triggers. Use a fresh database. Encrypted snapshots need `--identity <file>` or `--identity-env <name>`.                               |
| `doctor`                                                                                                  | none (read-only)                                                                                            | runs                                              | Exit 1 when any check fails.                                                                                                                                                                                                                                                                                                    |
| `init cloudflare [--name <name>] [--dir <dir>] [--overwrite]`                                             | `y` prompt only with `--overwrite`                                                                          | exit 2 with `--overwrite` unless `--yes`          | Writes the scheduler Worker project. Without `--overwrite`, existing files cause exit 2 (DIRECTORY_CONFLICT) and nothing is written.                                                                                                                                                                                            |
| `init local --cron <expression> --namespace <name>`                                                       | none                                                                                                        | prints                                            | Prints a cron entry for the CLI. It never edits the user's crontab.                                                                                                                                                                                                                                                             |
| `init github-actions [--root <repo>] [--dir <app>] [--name <file>] [--path <path>] [--cron <expression>]` | none                                                                                                        | runs                                              | Writes only a new workflow under `.github/workflows/` in the consuming Git repository. Existing and customized workflows are never overwritten.                                                                                                                                                                                 |

`--yes` skips the prompt only. It never bypasses authorization, pinned protection, the retention
safety floor, integrity checks, or target checks. Delete refusals also apply with `--yes`. For restore, `--yes` still requires
`--confirm-target` with the exact database name, because the target must be named explicitly.

`--confirm-target` is a script check. It is accepted in any mode and must match the target
database, or the command exits 2.

`verify --json` reports `verificationLevel: "integrity-verified"` alongside `verified: true`.
For encrypted backups the verification reads the ciphertext. Use the
[verification restore API](database-compatibility.md#verification-levels) for a recovery drill.

Restore requires storage credentials that can conditionally update the coordination state. It
protects the snapshot from deletion until the restore finishes. If a restore process stops
abruptly, `list --json` shows the snapshot's `restoreHold` token. Confirm that the restore process
and its database subprocesses have stopped, then run
`release-restore-hold <snapshot-id> <token> --yes` with the same storage and namespace settings.

Run `doctor --json --rpo-hours 24` with your storage and namespace settings to report recovery
status and fail if the latest snapshot exceeds a 24-hour RPO. Backup age is measured from the
start of the snapshot as a conservative bound on recovery-point age. The report includes the
snapshot's stored size and commit time when available. Older snapshots may have no commit time.

The latest successful explicit restore records when it finished, its elapsed time from artifact
read through database restore, and the stored artifact size. Recovery drills report a verification
level independently. The recorded elapsed time excludes operator confirmation and application
recovery outside this command.

For direct R2 access, set `PAYLOAD_BACKUPS_R2_ACCOUNT_ID`, `PAYLOAD_BACKUPS_R2_BUCKET`,
`PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID`, and `PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY`. The CLI uses the
same R2 adapter and coordination safeguards as the Payload plugin. Set optional
`PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS` to whitespace-separated age public keys and
`PAYLOAD_BACKUPS_MAX_BYTES` to a positive decimal-byte budget.

`create --occurrence-key <id>` records a stable occurrence. Reusing the same identifier skips an
already completed or in-progress run and refuses an earlier failed or interrupted run. GitHub
Actions uses this option so workflow retries cannot publish a second snapshot for the same request.

## Offline restore

1. Provision an empty PostgreSQL database for recovery, with the extensions needed by the backup.
   Keep application traffic and other writers away from the target throughout the restore. Use a
   direct database endpoint, including on managed PostgreSQL.
2. Set `PAYLOAD_BACKUPS_TARGET_URL` to the target connection URL, with one host, a user and the
   database name. From an offline recovery runner, run `payload-backups restore <snapshot-id>`
   with the snapshot's storage settings. Confirm the displayed target and type its database name.
   In scripts, pass `--yes --confirm-target <database>`. Supply an age identity for encrypted
   snapshots.
3. Verify the restored schema and data. When the application is ready to cut over, manually set its
   `DATABASE_URL` to the restored database.

Preflight refuses user objects and observed client connections. These checks are point-in-time
observations. Another session can connect between preflight and restore, so the operator must
maintain isolation for the whole restore window.

## Doctor checks

| Check                                          | ok                                              | warn                                          | fail                                      |
| ---------------------------------------------- | ----------------------------------------------- | --------------------------------------------- | ----------------------------------------- |
| `config:namespace`                             | valid namespace                                 | -                                             | invalid; storage checks are skipped       |
| `config:storage-dir`                           | readable and writable directory                 | -                                             | missing, not a directory, or not writable |
| `storage:reachable`                            | namespace listed                                | -                                             | storage cannot be listed                  |
| `snapshot:latest`                              | newest committed snapshot is under 26 hours old | no committed snapshot, or older than 26 hours | -                                         |
| `capacity`                                     | under 80% of `--max-bytes`, or no budget set    | 80% or more                                   | above `--max-bytes`                       |
| `lease`                                        | no holder                                       | a holder currently owns the namespace lease   | -                                         |
| `reconcile`                                    | no unresolved obligations                       | unresolved obligations, counted per category  | an item needs an operator                 |
| `tool:pg_dump`, `tool:pg_restore`, `tool:psql` | version reported                                | -                                             | not on PATH, or no version                |
| `schedule`                                     | UTC note                                        | -                                             | -                                         |

Each warn or fail carries one remediation sentence. Doctor never writes storage and never connects
to a database. The `reconcile` check reads each landed artifact to verify it; it writes nothing.

## Reconcile

`payload-backups reconcile` resolves unresolved physical storage obligations for one namespace. It
classifies every obligation first, then applies only what the coordination protocol proves safe.

```sh
payload-backups reconcile --dry-run --storage-dir ./backups --namespace acme/production
payload-backups reconcile --storage-dir ./backups --namespace acme/production
```

It reports these categories, each with a count and one line per item:

| Category                                     | Meaning                                                                                       | Apply                                  |
| -------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------- |
| committed artifacts                          | committed snapshots, with their bytes and pin state                                           | none                                   |
| pending uploads                              | reserved; the lease is live and the upload deadline has not passed                            | none; wait for the backup              |
| ambiguous uploads                            | reserved, artifact landed and verified against its manifest                                   | commits the reservation                |
| incomplete multipart uploads                 | in-progress uploads for a key with no committed snapshot; "not observable" without listing    | aborts the upload                      |
| aborted                                      | a zero-byte fence at the artifact key with no state entry                                     | none; the fence stays                  |
| confirmed orphan artifacts                   | objects with no state entry, past the 24-hour incomplete grace                                | removes the objects                    |
| reclaimable reservations                     | reserved, artifact absent or fenced, and the adapter has no unresolved multipart obligation   | fences the key, aborts the reservation |
| reservations with unresolved multipart risk  | reserved, artifact absent or fenced; an empty upload listing cannot rule out a delayed create | none; keeps the charge and exits 1     |
| reservations requiring operator intervention | landed artifact whose size or SHA-256 does not match its manifest                             | none; prints the procedure and exits 1 |

Two more lines are reported outside the categories: orphans still inside the grace, and interrupted
deletes. Apply finishes an interrupted delete, because that delete was already chosen.

Reconcile never removes a committed or pinned snapshot, never removes the three newest completed
snapshots or a snapshot within retention, and never releases a reservation because it expired. A
fence resolves a single-write adapter; it does not resolve R2's possible delayed multipart creation.
R2 capacity stays charged until its provider obligation has a verified bound or is otherwise resolved.

Reserved bytes are shown against `--max-bytes`. A commit needs 64 KiB of headroom for its manifest.
When the budget cannot give that headroom, the run refuses with exit 2 and deletes nothing. Reconcile
never deletes history to make room.

| Flag        | Behavior                                                                                                         |
| ----------- | ---------------------------------------------------------------------------------------------------------------- |
| (none)      | Prints the plan. When it would change storage, asks for `y` (default No) in a terminal, and exits 2 without one. |
| `--yes`     | Applies the plan without the prompt. Refused items stay as they are and are reported.                            |
| `--dry-run` | Prints the plan and the actions it would take. Writes nothing and exits 0.                                       |

Exit codes: `0` nothing needs an operator after the run (pending items and orphans within the grace
are expected); `1` an item still needs an operator, and its procedure is printed; `2` refused (a
backup holds the namespace lease, the headroom is unavailable, or no confirmation was given).

Reconcile has no flag that releases a reservation without proof. Running it twice gives the same
classification, and the second run removes nothing.

The operator procedure for an item that needs intervention is in
[Operator procedure](coordination.md#operator-procedure-for-unresolved-reservations).

Schedules run in UTC. A cron of `0 2 * * *` means 02:00 UTC.
