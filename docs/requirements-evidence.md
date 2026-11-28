# Requirements-to-evidence matrix

Status values:

- **Implemented**: code exists, no test evidence yet.
- **Verified**: tested locally against the stated environment.
- **Partially verified**: part of the requirement is tested; the rest is open.
- **Blocked**: requires credentials, infrastructure, or authorization that is not available.
- **Not started**: no code.

"Local" means a real PostgreSQL 18.6 server (embedded binaries outside the repo) and the filesystem
storage adapter. No live provider was used.

| # | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| 1a | Shared coordination: atomic acquisition, ownership, fencing | Verified (local) | `tests/coordination.test.ts`: 12-way concurrent acquire yields one winner; expiry takeover; stale holder gets `lost`; release does not release a superseded lease. |
| 1b | Stale runner cannot commit after takeover | Verified (local, PostgreSQL) | `tests/fencing.integration.test.ts`: takeover injected between manifest upload and commit; `createSnapshot` throws `lost`; no completed snapshot is listed. |
| 1c | Duplicate dispatch and concurrent prune cannot corrupt snapshots | Partially verified | Prune refused while a lease is held (`coordination.test.ts`). Duplicate-dispatch idempotency at the scheduler layer is not built. |
| 1d | Conditional writes closing the check-then-write window | Not started | Filesystem adapter has no conditional update. Requires R2 `If-None-Match` verification. |
| 1e | Crash injection at every lifecycle boundary | Partially verified | Injection before commit only. Not yet at dump, compression, retention, deletion, or notification boundaries. |
| 2a | `cloudflareR2BackupStorage()` | Not started | No credentials; no adapter code. |
| 2b | Reusable storage contract test suite | Partially verified | The filesystem adapter is exercised through lifecycle tests. No separate contract suite exists yet. |
| 2c | Multipart completion, ambiguous responses, pagination, locked objects, partial deletion | Not started | Requires the R2 adapter. |
| 3a | 150% reserve of the largest of the last seven successful snapshots | Verified (unit) | `tests/capacity.test.ts`: reserve arithmetic and window. |
| 3b | Post-commit adaptive reduction (pins, three newest, rank monthly → weekly → daily) | Verified (local) | Seeded 22-snapshot history (19 after retention) with a 7.0 MB-scaled budget; steady 200-day history with a pinned snapshot; randomized invariant runs. |
| 3c | Reserve shortfall is reported, not forced | Verified (local) | `tests/capacity.test.ts`: `reserveSatisfied: false`, nothing removed. |
| 3d | Hard pre-upload capacity with fail-closed result | Verified (local, PostgreSQL) | `tests/postgres.integration.test.ts`: `capacity-exceeded` leaves committed snapshots intact. |
| 3e | Capacity deadlock and growth regressions | Partially verified | Reserve covers a 2x growth in the largest recent snapshot (unit). A full growth-over-time simulation is not built. |
| 4 | `backups()` plugin, native discovery, Jobs Queue, Payload app restore | Not started | Only `poolOptions.connectionString` discovery helper exists. Source checked in `@payloadcms/db-postgres@3.94.2` (`connect.js`, `index.js`). |
| 5a | Node 22 types conflict | Verified (local) | Build config uses `@types/node@22` and compiles. Tests use `skipLibCheck` only for third-party declarations. |
| 5b | Payload and runtime Node requirement | Verified (declared) | Payload 3.94.2 declares `^22.23.5 \|\| ^24.22.3 \|\| >=26.13.1`. `engines` matches. |
| 5c | Declared Node range executed | Partially verified | Runs on Node 26.13.1. Node 22 and 24 were not executed. |
| 6a | Versioned manifest v1 with hashes | Verified (local) | Parsing rejects unknown format versions and bad hashes. Commit hash checked on every read. |
| 6b | Full recovery metadata (plugin version, Payload version, app revision, encryption) | Not started | Manifest currently holds engine, tool, and server versions only. |
| 6c | Orphan reconciliation | Partially verified | `cleanupIncomplete` implements the 24 h grace period. No dedicated test yet. |
| 6d | `--no-owner --no-privileges` documented | Implemented | Documented in `postgres.ts` and needs the README. |
| 7 | CLI command surface | Partially verified | `list`, `create`, `verify`, `prune --dry-run`, `pin`, `unpin`, `restore` tested. `download`, `delete`, `doctor`, `init cloudflare` not started. Interactive confirmation and `--yes` not started. |
| 8a | `payloadBackupScheduler()` | Not started | |
| 8b | `cloudflareBackupScheduler()` with Durable Objects, alarms, retry | Not started | |
| 9 | MongoDB, SQLite, libSQL/Turso, D1 | Not started | |
| 10 | Notifications through `payload.sendEmail` | Not started | |
| 11 | Native Admin UI | Not started | |
| 12 | Authorization (`access.manage`, `access.download`) | Not started | |
| 13 | Encryption (age, recipients) | Not started | |
| 14 | Performance measurements | Not started | |
| 15 | Compatibility matrix | Not started | |

## Known limitations of the current evidence

- Fencing is check-then-write. A takeover between the check and the next write is not closed until a
  conditional-write adapter exists.
- A pinned snapshot's pin marker is written under the lease. A pin cannot race a prune.
- Capacity counts lease records and pin markers as bytes. The overhead is small but real.
- The 350 MB scenario is simulated at 350 kB with budgets scaled by the same ratio. This preserves
  arithmetic, not real storage behavior.
