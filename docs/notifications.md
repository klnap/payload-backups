# Notifications

Notifications are sent through Payload's email adapter (`payload.sendEmail`). This page states what
the package guarantees about delivery and deduplication, and what it does not.

Backups run by a remote executor do not call back into Payload. The GitHub runner does not send
completion email, and an unavailable Payload application cannot deliver a notification. Existing
Payload email notifications continue for backups executed by the local Payload lifecycle. Admin
status and the committed R2 snapshot remain the remote execution record.

## Guarantees

- **Delivery is at-least-once, not exactly-once.** An incident email may be sent more than once. The
  duplicate window is described below.
- **One open email per incident.** Reports of the same incident from any number of Payload server
  processes send one open email, then nothing until the reminder interval or a recovery.
- **One recovery email per incident.** A recovery is sent once, and only when the incident was open.
- **A pending send is never lost.** The incident record is written before the email is attempted. A
  crash or a thrown send error leaves the action pending, and a later observation sends it.
- **The record never says "sent" before the send is attempted.** The settle record is written only
  after `payload.sendEmail` has returned or thrown.
- **A notification problem never changes a backup result.** Notification errors are logged with the
  namespace, event, and error name only.

## What `payload.sendEmail` does not prove

`payload.sendEmail` resolving means the email adapter accepted the message. It does not prove that
the message reached a mailbox. The package cannot observe bounces, retries inside the adapter, or
mail that is accepted and later dropped. For that reason no email adapter can give exactly-once
delivery through this path.

## Duplicate window

A duplicate is possible in these cases:

| Crash or failure point                                           | Next observation after 5 minutes             | Result                                                  |
| ---------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------- |
| Before the pending record is written                             | Opens the incident and sends                 | One email                                               |
| After the pending record, before `sendEmail` is called           | Sends the pending action                     | One email                                               |
| After `sendEmail` succeeded, before the settle record is written | Sends the pending action again               | **Two emails** (at-least-once duplicate)                |
| `sendEmail` threw                                                | Sends the pending action again               | One email, or a duplicate if the adapter sent it anyway |
| Two processes retry the same stale pending action at once        | Both send; only one settle record is written | Duplicate, only when a send outlived 5 minutes          |

Within the 5-minute retry window a pending action belongs to its holder. Other processes skip it, so
concurrent reports send nothing extra.

## Mechanism

Incident state is stored in the namespace storage, next to the coordination state:

- Records live at `<namespace>/notifications/<incident type>/<version>.json`.
- Version N+1 is created with a no-overwrite put. Only one process can create it. A process that
  loses the create re-reads the newest version and decides again.
- A transition writes a record with `pending` set, sends the email, then writes the next record with
  `pending` cleared. Old records are pruned best effort.
- Readers use the newest version only.

### Why not the Payload global

Option (b) kept the dedup state in the `backup-settings` global and added a compare-and-set on
`updatedAt`. Payload 3.94.2 does not support it:

- `UpdateGlobalArgs` (`node_modules/payload/dist/database/types.d.ts`) has `data`, `options`, `req`,
  `returning`, `select` and `slug`. It has no `where` and no expected version.
- The Drizzle adapter's `updateGlobal` (`node_modules/@payloadcms/drizzle/dist/updateGlobal.js`) reads
  the single global row with `findFirst`, then updates it by ID. Nothing compares the value it read
  with the stored one, so two processes can both read the same state and both write.
- `updatedAt` is set by Payload's `updateGlobal` operation (`node_modules/payload/dist/globals/operations/update.js`)
  but is never checked.

So option (b) is not safe, and the global is no longer used for incident state. It keeps recipients,
events, and the test-email rate limit.

### Why not the coordination state

The coordination state (`src/core/coordination.ts`) is a versioned, create-if-absent log, which makes
it the natural home for incident state. Its `StateChange` union has no notification change, and
adding one would change the coordination module. The notification records use the same create-if-absent
rule in their own prefix, so the coordination state and its lease are not touched. A future change
could move these records into the coordination state.

## Test evidence

`tests/notifications.dedup.test.ts` runs real child processes:

- Two processes report one incident 50 times each: exactly one open email.
- Two processes resolve it 50 times each: exactly one recovery email.
- SIGKILL between the pending record and the send: nothing is sent before the kill, and the next
  observation after the retry window sends once.
- SIGKILL between a successful send and the settle record: the next observation after the retry
  window sends again. This is the documented at-least-once duplicate.

`tests/notifications.payload.integration.test.ts` covers the same rules through a real Payload
instance and PostgreSQL.

## Limits

- Reminders are sent only when a failure is observed again. A silent incident gets no reminder
  unless something observes it.
- The retry window is 5 minutes. A send that takes longer than that can be repeated by another
  process.
- Pending records store the same short detail text as the email body. Callers must keep it free of
  connection strings and secrets.
- The test-email rate limit is still stored in the Payload global and is not coordinated across
  processes.
