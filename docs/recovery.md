# Recovery and operations

Keep this procedure outside the application repository and test it from a separate recovery host. Recovery needs the snapshot storage, the correct encryption identity when applicable, compatible PostgreSQL client tools, and an isolated empty target database. It does not need a running Payload application.

## What each status proves

| Level                  | What it establishes                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `completed`            | The snapshot was committed to authoritative storage state.                                                                                                                                             |
| `integrity-verified`   | The manifest and artifact match the committed hash and size; plaintext archives are also checked for readability. Encrypted integrity verification covers ciphertext unless the artifact is decrypted. |
| `restore-verified`     | PostgreSQL restored the snapshot into a database created for a recovery drill.                                                                                                                         |
| `application-verified` | The restore succeeded and an application-specific check passed.                                                                                                                                        |

Backup creation and archive readability do not prove that a database can be restored. `verifySnapshotRestore` performs a PostgreSQL drill on a dedicated verification server; its administrative role needs `CREATEDB`, and required extensions must be available there. An optional callback can exercise the recovered application. The callback is application code, and only its successful execution yields `application-verified`.

```ts
import { verifySnapshotRestore } from "@klnap/payload-backups";

const result = await verifySnapshotRestore(
  { storage, manifestSigning }, // storage declares namespace
  snapshotId,
  {
    server: { connectionString: process.env.PAYLOAD_BACKUPS_VERIFY_SERVER_URL! },
    // For an encrypted snapshot, add: identity: await readFile(identityPath, "utf8")
    // (the age identity contents, not the file path).
    // Optional; implement this using the application’s own DB client or smoke test.
    checkApplication: async (target) => verifyRecoveredPayload(target.connectionString),
  },
);
```

Omit `identity` for an unencrypted snapshot. Omit `checkApplication` when only database restore is being tested; then the result is `restore-verified`.

## CLI setup and common operations

Install the package on a trusted recovery host and install `pg_dump`, `pg_restore`, and `psql` compatible with the source database. Install age CLI 1.x only when restoring encrypted snapshots. Configure exactly one storage backend. For filesystem storage:

```sh
export PAYLOAD_BACKUPS_STORAGE_DIR=/secure/backup-copy
export PAYLOAD_BACKUPS_NAMESPACE=acme/production
```

For R2, set `PAYLOAD_BACKUPS_R2_ACCOUNT_ID`, `PAYLOAD_BACKUPS_R2_BUCKET`, `PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID`, and `PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY`, plus `PAYLOAD_BACKUPS_NAMESPACE`. Keep credentials in a protected environment. The namespace format is lowercase letters, digits, and hyphens separated by `/`; it scopes keys and coordination but is not an authorization boundary.

```sh
bunx payload-backups list
bunx payload-backups verify <snapshot-id>
bunx payload-backups download <snapshot-id> --out ./snapshot.dump
bunx payload-backups doctor --rpo-hours 24
```

The CLI also supports `create`, `pin`, `unpin`, `prune`, `cleanup`, `reconcile`, `delete`, `restore`, and `retention-policy show|adopt|set`. Use `bunx payload-backups --help` for all options. `doctor` is read-only. `verify --json` labels the result `integrity-verified`; it does not perform a database restore. Successful commands exit 0, operational failures exit 1, and invalid input or refused confirmation exits 2.

## Offline restore

1. Provision a new, empty PostgreSQL database on a direct endpoint. Install extensions required by the backup. The target role owns restored objects; original ownership and ACLs are not restored.
2. Stop application traffic and other writers to the target, and keep it isolated throughout the restore. Preflight checks for user objects and observed client connections are point-in-time checks; the operator must prevent connections after preflight.
3. Set `PAYLOAD_BACKUPS_TARGET_URL` to a URL naming one host, a user, and the target database. For encrypted snapshots, pass `--identity <file>` or `--identity-env <name>`.
4. Confirm the displayed snapshot and target. Interactive restore asks you to type the exact target database name. For automation, pass both `--yes --confirm-target <database>`; `--yes` alone is not sufficient.

Unencrypted snapshot:

```sh
PAYLOAD_BACKUPS_TARGET_URL='postgres://restore_user@db.example/recovery' \
  bunx payload-backups restore <snapshot-id>
```

Encrypted snapshot (identity file contents are read by the CLI):

```sh
PAYLOAD_BACKUPS_TARGET_URL='postgres://restore_user@db.example/recovery' \
  bunx payload-backups restore <snapshot-id> --identity ./recovery-identity.txt
```

Restore refuses a populated or in-use target and uses a transaction. It does not automatically drop objects or switch the application URL. Afterward, inspect schema and data, run application checks if available, then perform the application cutover yourself. For managed PostgreSQL such as Neon, use a direct, non-pooled endpoint.

The restore holds the snapshot against deletion while it runs. If a process is interrupted, first confirm the restore and database subprocesses have stopped. `bunx payload-backups list --json` shows an active `restoreHold` token. Then release it with the same storage settings:

```sh
bunx payload-backups release-restore-hold <snapshot-id> <token> --yes
```

Only release a hold after confirming that no restore is still using the snapshot. Storage credentials must permit conditional updates to coordination state.

## Encryption and signatures

Encryption is optional and uses the age CLI and standard age format. Configure public recipients with `backups({ encryption: { recipients } })`; only public keys are needed to create backups. Keep each matching private identity offline and retain it for as long as any snapshot encrypted to it may be retained. Losing all matching identities makes those snapshots unrecoverable. Rotation affects new snapshots only; do not remove an old identity while its snapshots remain needed.

For CLI operations, `PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS` is a whitespace-separated public recipient list. `age` 1.x must be on `PATH` wherever encryption or decryption occurs. Plaintext dump files exist temporarily in a private local work directory during backup and restore.

Optional Ed25519 manifest signing provides authenticity independently of storage checksums. Configure the active key pair with `manifestSigning.publicKey` and `manifestSigning.privateKey`; keep the private key off the storage provider and backup readers. The CLI uses `PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY`, `PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY`, and JSON-array `PAYLOAD_BACKUPS_MANIFEST_TRUSTED_PUBLIC_KEYS` for historical verification keys. Retain every old trusted public key needed for existing signed snapshots. Rotation signs new manifests with the active private key; it does not rewrite old manifests. A signature can detect unauthorized manifest replacement when the trusted public key is held separately, but cannot prevent deletion, denial of service, or replay of older valid state.

Checksums detect data mismatch; they do not prove who created an artifact. age encryption does not prove producer identity. Treat restored archives as privileged executable database input and restore only from trusted sources.

## Retention, capacity, pins, and namespace isolation

The plugin and shared engine accept `retention: { daily, weekly, monthly }`. Defaults are daily 14, weekly 8, monthly 6; omitted fields inherit their defaults and zero disables that calendar category. Each value must be a finite non-negative safe integer, and unknown fields are rejected. Calendar rules select the newest snapshot in each of the most recent periods that contain a completed snapshot: UTC days, ISO weeks, and UTC months. A snapshot may satisfy overlapping rules but is stored once. When timestamps tie, snapshot IDs provide deterministic ordering.

Three newest completed snapshots, pinned snapshots, and active restore holds are always protected, even when all calendar counts are zero. `verifySnapshotRestore` runs a restore-based recovery drill under the same hold. Standalone integrity-only `verifySnapshot` does not acquire a hold; concurrent pruning can remove an eligible snapshot and cause that verification to fail. Pin a snapshot or avoid overlapping verification with pruning when that matters. Explicit deletion is separate and refuses a pinned snapshot or one of the newest three; it does not use calendar retention as delete authorization. `selectRetention` is a pure planner helper; the shared engine applies the policy passed by its execution path.

Standalone CLI operations use `PAYLOAD_BACKUPS_RETENTION` as one JSON object, for example:

```sh
export PAYLOAD_BACKUPS_RETENTION='{"daily":7,"weekly":4,"monthly":12}'
bunx payload-backups prune --dry-run
bunx payload-backups prune
```

Applying a non-empty prune plan requires an interactive confirmation or `--yes`. A reduction in policy applies only when pruning or the backup lifecycle runs; startup does not delete snapshots. Expanding a policy cannot restore artifacts already deleted.

Policy source and precedence:

- Payload local execution, Payload Jobs, and a Cloudflare Worker-triggered Payload run use the normalized Payload plugin policy.
- Payload-dispatched GitHub execution sends that normalized policy, including defaults. The generated workflow uses it in preference to its Actions variable.
- Standalone CLI, native local cron, and an independent GitHub schedule read `PAYLOAD_BACKUPS_RETENTION`. If unset, the CLI uses defaults. In a manual GitHub workflow dispatch, a non-empty `retention` input overrides the Actions variable; otherwise the variable is used. Invalid JSON, unknown fields, or invalid values fail before backup/prune mutations.

Each namespace stores one normalized retention policy and a monotonically increasing revision in its authoritative coordination state. The first mutation of a new namespace records the runner's normalized policy, or the defaults. Later backup creation, pruning, and capacity reduction must match that stored policy; a mismatch fails before retention can delete snapshots. Equivalent partial and default configurations match after normalization.

Existing namespaces need one deliberate adoption. Stop every runner, including published 0.2.0 instances, choose the intended policy, and run adoption once with the candidate:

```sh
export PAYLOAD_BACKUPS_RETENTION='{"daily":14,"weekly":8,"monthly":6}'
bunx payload-backups retention-policy show
bunx payload-backups retention-policy adopt --yes
bunx payload-backups retention-policy show
```

Adoption changes only the coordination object; it does not rewrite snapshots, manifests, keys, or pins. The new state uses versioned change IDs that published 0.2.0 cannot parse. Do not run old package versions in that namespace after adoption. Read-only history and recovery remain available through the upgraded package. If adoption stops before the policy write, the namespace remains unadopted and the command can be retried after any lease expires. If the policy write succeeded but its response was lost, use `show` to confirm the revision.

To deliberately change an adopted policy, inspect the current revision, stop independent runners, update their configurations, then set the exact new policy using the revision you inspected:

```sh
bunx payload-backups retention-policy show
export PAYLOAD_BACKUPS_RETENTION='{"daily":7,"weekly":4,"monthly":12}'
bunx payload-backups retention-policy set --from-revision 1 --yes
```

`set` changes the policy and revision but does not prune. A stale runner with a different policy fails closed; deletion plans also recheck their revision while holding the namespace lease. A recorded deletion must finish before the policy can change. Resume only runners configured with the new policy. A Payload-dispatched run carries the initiating Payload instance's normalized policy; independent CLI, cron, and workflow runners must be configured to match. Expanding retention cannot restore snapshots already deleted.

An optional byte budget is separate from calendar retention. Capacity admission counts physical bytes and unresolved reservations. Under configured capacity pressure after commit, the engine may remove calendar-selected snapshots in this order: monthly-only first, then weekly-selected but not daily-selected, then daily-selected; each tier removes oldest first. It never removes pins, the newest-three floor, or active holds to fit a budget. If protected history or unresolved obligations prevent admission for the next backup, the backup fails closed; no force-release exists. Configure the budget with `PAYLOAD_BACKUPS_MAX_BYTES` or `--max-bytes` where supported. Pins, retention, capacity, and coordination state are scoped to the storage adapter namespace.

Namespaces prevent accidental key collisions when installations share a bucket or directory. They do not provide per-application authorization: credentials with access to the underlying bucket or filesystem can access other namespaces. Use provider permissions and separate credentials for access control.

## Coordination, capacity, and reconciliation

Mutations use one authoritative coordination object per namespace with conditional writes and lease fencing. A committed snapshot appears only after its artifact and manifest have been verified and the authoritative state records the commit. `restoreSnapshot` and `verifySnapshotRestore` hold a snapshot against pruning and deletion while the database operation runs. Standalone integrity-only `verifySnapshot` checks the committed manifest and artifact without a durable hold, so concurrent pruning may make it fail. Incomplete artifacts are not listed as completed snapshots. These mechanisms require storage conditional writes to be atomic and visible according to the adapter contract.

Capacity accounts for stored bytes and unresolved reservations. A reservation remains charged until protocol evidence resolves it; deadlines alone do not release it. See the retention section above for how explicit byte-budget pressure may remove calendar-selected snapshots.

Start with a dry run. `--dry-run` makes no changes. Applying a reconciliation requires an interactive confirmation or `--yes`; unresolved operator action yields exit code 1. `--yes` does not bypass safety checks.

```sh
bunx payload-backups reconcile --dry-run
bunx payload-backups reconcile
```

Reconcile resolves only obligations it can prove safe, finishes interrupted deletes, and reports items needing operator attention. Keep its output with the namespace and snapshot ID. Never edit authoritative coordination state or delete a permanent artifact fence by hand.

For R2, a missing artifact plus an empty multipart-upload listing does not prove that a delayed upload creation cannot still arrive. The reservation remains charged. Lifecycle cleanup and elapsed time do not release it, and this package has no force-release command. Follow the printed provider-specific procedure: preserve evidence, inspect and abort uploads for the exact artifact key using R2 controls, then reconcile again. If the reservation remains unresolved, pause backups or increase the configured application budget only after independently checking storage headroom; do not edit state to clear the charge.

R2 conditional-write, multipart, and capacity behavior was verified against a disposable bucket in a historical run recorded 2026-11-29. The current candidate's 16 hosted R2 tests were skipped and live R2 verification is BLOCKED. Local filesystem and model tests do not establish current hosted R2 behavior.

A fresh local compatibility drill created a snapshot with the previously published `@klnap/payload-backups@0.2.0` plugin using its original root `namespace` option. The current candidate discovered and integrity-verified that snapshot, preserved its pin during zero-retention pruning, and restored it into a new PostgreSQL database with the test record intact. This verifies that artifact and coordination instance; it is not a claim that every possible historical snapshot has been tested. The drill used PostgreSQL 18.7 and PostgreSQL client tools 18.6.

## Database support and verification boundary

The first-party database adapter is PostgreSQL; Neon uses the same path with a direct URL. Local real-PostgreSQL recovery has been exercised against PostgreSQL 18.7 using PostgreSQL client tools 18.6, in addition to earlier PostgreSQL 18 tests. Other server/client combinations are not claimed here as tested. The standalone CLI and first-party remote runner are PostgreSQL-specific. Custom database adapters own their consistency, archive validation, empty-target enforcement, and restore semantics; they are not made available to the first-party CLI merely by implementing the interface.

See [deployment](deployment.md) for running while Payload is unavailable and [performance](performance.md) for measured workloads and their limits.
