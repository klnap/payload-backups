# Admin view

The Backups view opens at `/admin/backups` inside Payload's native admin. It uses Payload's own
components and styles. The package adds no stylesheet, no Tailwind and no `transpilePackages`.
Every operation is checked on the server first. The view only hides or disables controls.

## Status

- **Health:** `healthy`, `degraded`, `failing` or `unknown`, as observed from the newest committed
  snapshot, the last job and the scheduler.
- **Last successful snapshot, last attempt, next scheduled run:** from the committed listing, the
  Payload jobs collection and the scheduler. A value that cannot be observed shows as unavailable.
- **Active run:** whether a run holds the namespace lease.
- **Usage, storage budget, reserved, remaining capacity, incomplete objects:** from the namespace
  listing. No budget configured shows as such. Nothing is estimated.
- **Retention policy and retained snapshots:** the default daily, weekly and monthly policy.
- **Scheduler, runner, encryption:** the scheduler's reported state, whether `jobs.autoRun` is
  configured (its liveness is not reported), and the encryption setting.
- The configured executor and declared schedule source are shown separately from scheduler health.

## Snapshot history

- Committed snapshots are listed newest first, 10 per page. Use **Previous page** and **Next page**.
- Pages use a cursor on the creation time and ID of the last row. A backup committed while you page
  appears on the first page and never repeats or skips a later entry.
- The API is `GET /api/payload-backups/snapshots?limit=10&cursor=<cursor>`. The response has
  `nextCursor`, which is `null` on the last page. A malformed cursor returns `400` with
  `invalid-cursor`.

## Delete

Delete needs `access.manage`. Users without it do not see the Delete action.

- The row shows a refusal before you confirm: **Pinned** or **one of the 3 newest snapshots**. The
  Delete button is disabled and the reason is shown beside it. Unpin a snapshot to make it deletable.
- Clicking Delete asks the server to check the same rules again. A refusal appears as a message and
  no dialog opens.
- The dialog gives the snapshot ID, namespace, creation date and size, and states that the action is
  irreversible. **Cancel** has focus when the dialog opens. **Escape** cancels. The confirm button is
  labelled **Delete snapshot**.
- Refusals are the same as the CLI: `pinned` and `retention-floor` refuse. The Admin never
  overrides them. `not-committed` and unknown IDs are refused too.
- A failed removal leaves the snapshot unlisted. The message names the snapshot and every leftover
  object key. Finish it with `payload-backups delete <id>` or by repeating
  `POST /api/payload-backups/snapshots/<id>/delete`. The budget total drops only after removal
  completes.
- The check endpoint is `GET /api/payload-backups/snapshots/<id>/delete-check`. It returns
  `{ "deletable": true }` or a `409` with the refusal code.

## Restore

Use the [standalone CLI](cli.md#offline-restore) for offline recovery into a newly provisioned,
empty PostgreSQL database. The operator verifies the data and switches the application connection.

## Remote execution

With `githubActionsBackupExecutor`, **Create backup** dispatches the configured workflow after the
existing `access.manage` check. The response is `accepted`, not completed. While the workflow is
queued or running, the view polls its status; it shows the GitHub run ID and link when available.
An ambiguous dispatch remains `unknown`; check the same GitHub run before creating a new request.

The Admin Verify action requires `pg_restore` on the Payload host. Remote configuration returns an
actionable unavailable message and points to `payload-backups verify <id>` on a runner with the
PostgreSQL client. History, download, pin, delete and cleanup operations continue to use the existing
storage adapter and authorization checks.
