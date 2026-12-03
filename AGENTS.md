# Package engineering notes

## Architecture and public boundary

- The shared engine owns PostgreSQL dump and restore orchestration, snapshot publication, manifests, integrity checks, encryption, signatures, retention, capacity, coordination, and recovery holds.
- Triggers decide when work starts. Executors decide where and how the engine runs. Database and storage adapters implement their respective contracts; storage owns the namespace.
- The Payload plugin is server-side and registers a Payload Job. The CLI and headless API must remain usable without Payload, Next.js, or an Admin application.
- `src/index.ts` is the package's public API. Keep coordination internals, mutation helpers, and provider implementation details private unless an extension contract is explicitly required.
- Storage adapters receive already-scoped keys. Never prefix the namespace twice. Namespace validation and storage key validation are security boundaries.

## Backup and restore invariants

- Only a committed manifest and artifact are a completed snapshot. An upload or dump by itself is incomplete and must not be reported as success.
- The authoritative namespace state, conditional storage operations, lease ownership, and fencing determine whether mutations commit. Ambiguous writes are reconciled from authoritative state, not elapsed time.
- Do not release unresolved reservation charges because a deadline passed or a multipart listing is empty. Do not remove permanent artifact fences or edit coordination state manually.
- Restore targets must be explicit, isolated, and empty. Recovery drills use disposable PostgreSQL databases; restore holds protect snapshots until verification finishes or an operator confirms the process stopped.
- Treat archive restoration as privileged: PostgreSQL archives can contain executable SQL, functions, and triggers. Keep credentials and recovery material out of logs, arguments, fixtures, and package artifacts.

## Occurrences, retention, and capacity

- A logical execution has one stable occurrence/request identity. Re-delivery of a completed identity must not create another snapshot; an interrupted identity fails closed for operator inspection.
- Retention policies are normalized and adopted in authoritative namespace state. Every runner sharing a namespace must use the same normalized policy. Policy changes require the inspected current revision; do not silently adopt a runner's configuration.
- The three newest completed snapshots, pins, and active restore or verification holds are protected. Capacity planning may remove calendar-retained snapshots under pressure but must never sacrifice these protections; fail closed if the budget cannot be met.
- Retention, explicit deletion, capacity reduction, and reconciliation are separate operations. Route destructive work through the existing lease and revision checks.

## Storage, credentials, and subprocesses

- Conditional writes must be atomic, create-only writes must not overwrite, and listings must be complete. Only adapters that satisfy the coordination contract can perform mutations.
- Keep PostgreSQL, R2, GitHub, age, and signing credentials in protected server or runner configuration. Never include secret material in workflow inputs, object names, logs, tests, or tarballs.
- PostgreSQL tools run with a controlled libpq environment and must not be allowed to inherit settings that redirect a command to another database. Do not interpolate untrusted values into shell commands.
- Preserve subprocess cancellation, exit status, signal handling, and temporary-file cleanup. Report sanitized errors without connection URLs or secrets.

## Focused checks

Run checks relevant to the changed code:

```sh
bun run format
bun run lint
bun run typecheck
bun test tests/<relevant-test>.test.ts
git diff --check
```

The full suite is `bun run check`; it requires the PostgreSQL client tools and age for tool-dependent tests. Live R2 tests require the isolated `R2_TEST_*` credentials. Never run destructive integration tests against production databases or storage.
