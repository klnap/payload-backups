# Historical coordination protocol record

This document records the protocol and historical model/provider verification. Current hosted R2 verification is BLOCKED; see `requirements-evidence.md` for current candidate status.

At the time of this record, R2 was declared coordination-safe. The protocol is model-tested (`tests/r2-protocol.test.ts`,
`tests/r2-recovery.test.ts`) and verified against disposable R2 for conditional writes, multipart behavior, capacity,
and ambiguous completion recovery. See [R2](r2.md) for provider evidence and limits.

## Protocol

1. The namespace state is one object, `<ns>/coordination/state.json`. It is never deleted or recreated.
2. Every change reads the object and its ETag, computes the next state, and replaces it with `If-Match` on that ETag.
   The first state is created with `If-None-Match: *`.
3. Every write carries a fresh random `changeId` and the ids of the last 16 states (`recent`). Identical content never
   repeats an ETag, so a stale ETag never matches (no ABA).
4. A write with an unknown outcome is decided from the object, never from a timer: applied if its `changeId` is in the
   object's history; not applied, permanently, if the history shows another change directly after its base.
5. If the base is still the head, the resolver fences it first: a no-op replacement that makes the base's ETag stale.
   Only then does "not applied" hold.
6. A holder checks its lease (epoch and token) against the object it is about to replace. A superseded holder's write
   fails its ETag condition or is refused on that check. Fencing does not depend on any clock.
7. Reads are one GET of the object. Its size follows live snapshots and open reservations, not history.

## Artifact reservations

A reservation records the snapshot's bytes and its manifest text in the authoritative state. The bytes stay charged
until the reservation is resolved, not until its upload deadline: an abandoned upload may still land after the
deadline. Only two resolutions exist:

- **Absent, proven by a fence.** A zero-byte conditional create (`overwrite: false`) at the artifact key. R2 evaluates
  the create at commit, and a later write to the same key fails with `412`. The reservation is then aborted. The
  fence stays forever; deleting it would reopen the key for a late write.
- **Landed.** The artifact is read back and its size and SHA-256 are checked against the stored manifest. The manifest
  is written (or its identical copy is found) and the commit is recorded. A landed artifact that does not verify stays
  charged until an operator clears it.

Capacity counts each unresolved reservation at its full size, less what has landed. The budget invariant is
`physical bytes + unresolved reservation charge <= budget`, checked at admission.

Recovery needs no in-process state. A new holder, under the lease, resolves every unresolved reservation first, then
finishes interrupted deletes, then removes orphans older than the grace period. Orphan removal never touches an object
with a state entry, nor a zero-byte artifact key (a fence).

**Absent artifacts are fenced before resolution.** A conditional fence prevents any later artifact create from
publishing. An adapter without multipart uploads can then release the reservation. For R2, an in-flight
`CreateMultipartUpload` may still be applied after a listing and abort, leaving a provider upload obligation even
though the fence prevents publication. R2 reservations stay charged until safely resolved; elapsed time, lifecycle
rules, and empty listings do not release them. `resolveReservations` reports them through `onWarning`, and no command
clears them. This is an operational capacity limit, not a reason to guess that a provider obligation ended.

**Safe operator recovery.** Run `payload-backups reconcile --dry-run` and retain its output with the namespace and
snapshot ID. Keep the authoritative state and artifact fence; never edit or delete either. Abort only the multipart
upload IDs for that artifact key, using the provider's own controls. An empty upload listing or a timed wait does not
release the charge. This package has no force-release command: pause backups if capacity is exhausted, or raise the
application budget only after independently checking account-wide storage headroom. Escalate before changing state.

**Missing or malformed state.** A missing state object reads as empty only while no snapshot object exists. Otherwise
every read and write fails with `LeaseError("missing-state")`, and cleanup removes nothing. Every state entry is
validated on read: a status, and integer bytes, timestamps and deadlines, must be present. A malformed object fails
with `Malformed coordination state.` Admission also fails closed on a non-finite charge.

**Refused commits.** `Lease.record` resolves `false` when the state refuses a change. `commitSnapshot` throws
`SnapshotError("not-committed")` in that case, so a snapshot is never reported committed without the state showing it.

**Failures are isolated.** One reservation that fails to resolve, for any reason, is reported through `onWarning` and
stays charged. The other reservations are still resolved.

## Multipart

An artifact above the single-PutObject limit is uploaded in parts. The reservation is the intent: it is recorded
before any upload starts, and it names the artifact key. The reservation's charge covers every part, so in-progress
parts stay counted until the upload is resolved.

- **No UploadId is persisted.** A lost `CreateMultipartUpload` response, or a kill before it stores anything, leaves an
  upload that only a listing by key can find. Persisting the UploadId would not cover that case, so reconciliation
  lists uploads by the artifact key.
- **Completion is conditional.** `CompleteMultipartUpload` carries `If-None-Match: *`. While the artifact key holds its
  fence, every completion fails with 412, and R2 removes the upload.
- **Resolving an absent artifact.** The key is fenced first, then every upload listed for the key is aborted. Adapters
  without multipart uploads can release the reservation; R2 keeps it charged while a delayed upload creation can
  remain an unresolved provider obligation; see [Absent artifacts are fenced before resolution](#artifact-reservations).
- **Ambiguous completion.** A lost, cancelled, or 404 completion is decided by the object. The writer checks the write
  id and size on its own `HeadObject`. A later holder reads a landed artifact: `HeadObject` for its size, then a GET
  whose SHA-256 is checked against the manifest. Never by a timeout.
- **Orphans.** Cleanup aborts uploads whose snapshot has no state entry. It lists uploads before it reads the state, so
  a reservation recorded before its upload is never mistaken for an orphan.
- **Residual risk.** R2 accounting keeps the reservation charged while a delayed upload creation can remain unresolved.
  The cost of that rule is open item "Absent reservations" below. Live listing behaviour still matters for
  [R2](r2.md) acceptance criterion 1, which decides whether a lost create can be bounded another way.

## Operator procedure for unresolved reservations

`payload-backups reconcile --dry-run` classifies every unresolved reservation. Its output names each item
that needs a person, with the steps below. An adapter that supports multipart uploads may keep an absent-artifact
reservation charged even after every currently listed upload has been aborted: an in-flight create can still be applied.

- **Pending.** The lease is live and the upload window is open. Wait for the backup to finish, then run
  `reconcile --dry-run` again. Nothing is done meanwhile.
- **Landed artifact that does not match its reservation.** Its size or SHA-256 differs from the `artifact`
  entry of the manifest in the state. The reservation stays charged. The steps are:
  1. Copy the object at the artifact key out of the namespace and keep the copy.
  2. Compare its size and SHA-256 with the reservation's manifest.
  3. If it is not the intended dump, move it out of the namespace after step 1. Then run
     `payload-backups reconcile --dry-run`, then `payload-backups reconcile`. The run fences the key and aborts
     visible uploads. A multipart-capable adapter keeps the charge until its provider obligation is bounded.
  4. If it is the intended dump and still does not match, the manifest is wrong. Keep the copy, escalate,
     and leave the reservation charged.
- **In-progress multipart upload.** Abort the upload for the key in the storage provider's console or with its
  CLI, then run `reconcile --dry-run` again. Delete no other object. An empty listing does not clear an R2 reservation.

Never edit `coordination/state.json` by hand. Never delete a reservation outside a reconcile run, because
only the run's fence proves that a late write cannot land.

## Mechanism comparison

| Property                                    | (a) single object, ETag CAS (chosen)                           | (b) version chain, unique ids, no reuse                                                                                                | (c) hybrid                      |
| ------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Late write after client cancellation        | Resolved by read-back; a write whose base is gone cannot land. | Needs the slot to remain readable; pruned slots make the outcome undecidable.                                                          | Same as (b) for the chain part. |
| Late write after lease takeover             | Fails: the takeover changed the ETag.                          | Lands only in an unused slot; prevented by slot CAS, but a pruned slot is free again.                                                  | Same as (b).                    |
| Resurrection of a deleted or pruned version | Impossible: no version is deleted.                             | Possible in the model: a pruned slot is free, so a stalled create lands there. Blocked only by a link check that can itself be pruned. | Same as (b).                    |
| Lost successful response                    | Resolved exactly while the base stays within 16 recent states. | Resolved only while the slot is still present.                                                                                         | Same as (b).                    |
| Concurrent CAS                              | One winner per base ETag.                                      | One winner per slot.                                                                                                                   | Same as (b).                    |
| ABA and version reuse                       | Unique changeId per write; ETag never repeats.                 | Slot numbers are reused once pruned.                                                                                                   | Reused on prune.                |
| Bounded replay cost                         | One GET; size = live entries.                                  | List plus GET; size = retained versions.                                                                                               | List plus GET.                  |

Decision: (a). It is the only option where a late write cannot land after its outcome was decided and no version
number exists to be reused. Cost: each change rewrites the whole object, proportional to live entries.

## Storage capability

`BackupStorageAdapter` adds two things and nothing else:

- `get` returns `etag`. The ETag must change on every write.
- `put(key, file, { ifMatch })` replaces the object only while its ETag equals `ifMatch`; a mismatch is
  `BackupStorageError("changed")`. A create remains `put(key, file, { overwrite: false })`.

Error codes added: `changed` (condition refused), `busy` (filesystem lock held).

- **Filesystem.** ETag is the SHA-256 of the content. The compare and rename run under the lock directory
  `<key>.lock`, which is atomic across processes on one filesystem. A lock left by a crashed process fails
  conditional writes with `busy` until removed by hand; it is never broken automatically.
- **R2.** `If-Match` on `PutObject`. The SDK's own retries are off (`maxAttempts: 1`), so a committed write
  cannot hide behind a later `412`. The adapter does not retry conditional replacements. A 412 is definitive; any
  other failure is left to the protocol to resolve.

## Invariants and where they are tested

| Invariant                                                                      | Test                                                                                                                                                                  |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (a) Publication only from the authoritative object                             | `tests/r2-protocol.test.ts` outcome agreement: a reported success is in the commit log, a reported `lost` is not.                                                     |
| (c) Fencing: a superseded holder cannot change state                           | `tests/r2-protocol.test.ts` "late write after lease takeover", "clock adjusted", "resurrection": `expectFenced` checks the commit log order.                          |
| Outcome never a raw storage error                                              | Same file; a raw error fails the scenario.                                                                                                                            |
| Filesystem CAS semantics, lock, abort                                          | `tests/coordination-storage.test.ts`                                                                                                                                  |
| R2 `If-Match` mapping, no SDK or adapter retry on CAS                          | `tests/r2-conditional.test.ts`                                                                                                                                        |
| (b) Deletion never removes a committed snapshot a reader lists                 | `tests/r2-recovery.test.ts` "concurrent delete and cleanup": a second process's cleanup is refused while the delete holds the lease, and committed snapshots survive. |
| (d) Physical capacity: stored bytes plus unresolved reservations within budget | `tests/r2-protocol.test.ts` "late artifact landed after expiry": the bytes stay counted and admission refuses. "fenced or landed": an abort only after a fence.       |
| Recovery after SIGKILL at each point (a), (b), (c)                             | `tests/r2-recovery.test.ts`: a child process is killed by SIGKILL after the reservation, after the artifact, and after the commit.                                    |
| Recovery after SIGKILL during a delete                                         | `tests/r2-recovery.test.ts`: cleanup finishes the delete and leaves other committed snapshots intact.                                                                 |
| "Not applied" only from the history; overflow fails closed                     | `tests/r2-protocol.test.ts` "16-entry history": 15 later records resolve to `lost`; 16 resolve to `unknown`.                                                          |
| Read-only operations work with `coordinationSafe` false                        | `tests/r2-recovery.test.ts` "read-only operations".                                                                                                                   |
| A missing state object with snapshot objects refuses and removes nothing       | `tests/coordination-refusals.test.ts` "F1"; a nested namespace named `snapshots` does not trigger it ("bootstrap with nested namespaces").                            |
| Malformed state is refused; admission fails closed on a bytes-less entry       | `tests/coordination-refusals.test.ts` "F3" (committed and reserved entries without bytes).                                                                            |
| A create applied after an empty listing keeps its charge                       | `tests/r2-protocol.test.ts` "a create applied after the takeover's empty listing"; a part applied after the listing: "lease takeover during an upload".               |
| A refused commit is an error; `record` reports the refusal                     | `tests/coordination-refusals.test.ts` "F4".                                                                                                                           |
| An adapter that cannot abort listed uploads keeps the charge and reports it    | `tests/coordination-refusals.test.ts` "F5".                                                                                                                           |
| One failing reservation does not stop the others                               | `tests/coordination-refusals.test.ts` "F6".                                                                                                                           |

## Scenarios (R2 model)

Each scenario runs 300 seeds. A seed fixes the interleaving, the loss and abandon faults, and the late commit
delays. One schedule is one seed. Counts below are from one full run.

| Scenario                                              | Schedules | Events | Result |
| ----------------------------------------------------- | --------- | ------ | ------ |
| Late write after client cancellation                  | 300       | 3,312  | pass   |
| Late write after lease takeover                       | 300       | 3,606  | pass   |
| Resurrection of an overwritten state                  | 300       | 15,280 | pass   |
| Lost successful response                              | 300       | 3,300  | pass   |
| Concurrent CAS (six acquisitions)                     | 300       | 7,088  | pass   |
| Process suspension between read and conditional write | 300       | 2,100  | pass   |
| Clock adjusted backwards then forwards                | 300       | 3,605  | pass   |
| ABA and version reuse (commit bodies distinct)        | 300       | 8,100  | pass   |
| Restart after an interrupted write                    | 300       | 3,060  | pass   |

| Late artifact landed after its reservation expired | 300 | 4,800 | pass |
| Late artifact still in flight at cleanup (fence) | 300 | 18,365 | pass |
| Ambiguous write, 15 later records (base in window) | 300 | 57,617 | pass |
| Ambiguous write, 16 later records (base past window) | 300 | 57,359 | pass |

The last four rows were added in this change. The first two budget rows fail on 903a294: the landed artifact reports
1,009 bytes where 66,545 are charged. The fence row fails there too, because no fence exists.

Process scenarios (`tests/r2-recovery.test.ts`) are deterministic, one schedule each: reservation without artifact,
artifact without commit, commit without return, delete killed after the artifact, concurrent delete and cleanup (two
processes), and read-only operations. Each child sends itself SIGKILL at the named point.

Multipart scenarios (`tests/r2-recovery.test.ts`, `tests/r2-protocol.test.ts`) run the real R2 adapter over the model:
SIGKILL at each multipart boundary, a lost completion response, a cancelled completion, a takeover during upload, and a
foreign object at the key.

The model does not prove live R2. It implements the documented rules: conditional writes atomic against committed
state; responses lost after commit; abandoned requests that commit later with their condition re-evaluated; reads
and lists consistent after commit.

Before the change, the same scenarios on the version-chain protocol: cancellation, takeover and restart fail (raw
`AbortError`, or a takeover that did not win). Resurrection, lost response, concurrent CAS, suspension, clock, and
ABA passed.

## Cost

One coordination read: one GET, zero lists, one object. Filesystem adapter, measured by `tests/coordination-cost.test.ts`:

| Live snapshots | Objects | Requests per read | Bytes per read | Cold    | Warm    |
| -------------- | ------- | ----------------- | -------------- | ------- | ------- |
| 1,000          | 1       | 1 GET             | 197,187        | 11.6 ms | 4.8 ms  |
| 5,000          | 1       | 1 GET             | 981,187        | 9.5 ms  | 9.7 ms  |
| 20,000         | 1       | 1 GET             | 3,921,187      | 50.6 ms | 39.2 ms |

Deleted snapshots leave no entry, so historical counts above the live count do not change the read. Object count
stays at one, and the 16-entry `recent` history is fixed in size.

## Open items

- **Multipart uploads.** Live disposable-bucket tests observed all 100 just-created uploads in `ListMultipartUploads`.
  This is an observation, not a provider guarantee. Empty listings never release absent-artifact reservations. Bucket-lock
  409 follow-up calls returned 500/409, but unresolved reservations remain charged. The documented 200 retry path has
  deterministic coverage; bounded live attempts are recorded in [R2](r2.md).
- **Absent reservations (operator intervention).** Every reservation whose artifact is absent stays charged, including
  one whose create never landed. No elapsed-time or lifecycle rule releases it, and no command clears it. Each failed
  multipart upload with an absent artifact therefore keeps its bytes charged until safely resolved. This may consume
  the namespace budget; operators must not force-release the reservation.
- **Zero-byte fences.** A fence is never removed, because removing it would reopen the key for a late write. Fences
  are listed on every admission. Their number is bounded by the number of failed reservations. The protocol is
  unchanged.
- **Listing cost.** `listSnapshots` reads one GET per committed snapshot, which is three to four GETs per
  `createSnapshot`. It is documented here and not changed.
- **Download content.** The R2 adapter checks a download's length against its response, not its content. Content is
  checked by the state parser (for coordination state) and by the manifest SHA-256 (for artifacts).
- **Artifact budget, landed but unverifiable.** A landed artifact whose size or SHA-256 does not match its
  reservation stays charged until an operator clears it. No command does this yet.
- **Live R2.** Disposable-bucket contract, capacity accounting, and adapter-boundary lost-response reconciliation ran. `coordinationSafe` is true. Bucket-lock behavior preserves reservations; the documented 200 retry path has deterministic coverage. A bounded TCP-reset experiment completed the request before failure was observable; adapter-boundary lost-response reconciliation is live-verified. See [R2](r2.md).
- **Resolution depth.** An outcome is `unknown` once more than 16 changes have happened since the base. This
  fails closed.
- **Migration.** The version-chain layout (`<ns>/state/<n>.json`) is not read. Acceptable only because the package is
  unpublished.
- **Schedule reproducibility.** Client-side temp-file I/O is not virtualized. The scheduler waits a fixed number of
  event-loop turns before each virtual step, so a seed is not guaranteed to replay the same event order. Event counts
  vary by a few events between runs. Every explored schedule is still checked.
- **Filesystem lock.** A crashed writer leaves `<key>.lock`; conditional writes then fail `busy` until it is removed.
## Restore holds

Restore and verification drills claim their snapshot in the authoritative coordination object before
reading the artifact. The claim survives namespace lease expiry and process exit. Prune, capacity
reduction and explicit deletion preserve the snapshot while the hold exists. Other snapshots
continue through normal retention.

The stored snapshot status is `restoring` until the claim is released. Older runners refuse to
interpret state with this status, so use the same compatible package version for all operations
in the namespace during a restore. The normal committed state is readable again after release.
A restore runner needs conditional write access to the coordination object. After an interrupted
restore, recover the hold using the [offline recovery guide](../../docs/recovery.md#offline-restore).
