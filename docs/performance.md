# Performance of backup operations

This document records measurements of backup operations against a running Payload application on
local PostgreSQL. It does not describe Neon, Cloudflare R2, or any production provider; those are not
measured here.

## Environment

- Host: WSL2 Linux, 9 GiB RAM, local disk for scratch data. PostgreSQL 18.6 (local server, shared
  with other work on the host, so absolute numbers carry host noise).
- Application: `tests/perf-fixture/server.ts`, the Payload fixture from `tests/payload/app/config.ts`
  (Payload 3.94.2, PostgreSQL adapter, `backups()` installed with the filesystem storage), run under
  Bun. Bun is the runtime the test suite uses; this is not a Node process.
- Backup tooling: the installed `payload-backups` CLI from the packed artifact, run with Node
  v26.13.1. Dumps use `pg_dump` 18.6.

## Workload

- Sizes: `small` (10.5 MB database) and `medium` (210 MB database). Both are seeded by
  `tests/perf/seed.ts`: Payload schema, a few documents, then a bulk table of random 1 KiB rows until
  `pg_database_size` reaches the target. Synthetic md5 text compresses well, so artifact sizes
  understate real data.
- Load: `tests/perf/bench.ts` runs 8 concurrent clients against `GET /read` (20 `notes` documents) and
  `POST /write` (one `notes` document), 80% reads and 20% writes, for 60 seconds after a 5-second
  warm-up. Latency is measured in the client.
- Conditions: `baseline` (no backup) and `backup`. A backup run starts `payload-backups create` 15
  seconds into the load. After the load, the same run executes `verify`, `restore` into an empty
  database, and a standalone `pg_dump -Fc` on the idle database.
- Trials: 3 per size and condition, alternating conditions. Medium was repeated with 2 more trials
  to check an outlier (`results-medium-rerun`).
- Not run: a `large` size (more than 210 MB). The time budget for this measurement did not include it.
  Larger sizes would also need a larger synthetic bulk table and more dump time.

Reproduce (repository root; scratch paths are examples):

```sh
PERF_ADMIN_URL=postgresql://postgres@localhost:54329/postgres bun tests/perf/seed.ts small 10
PERF_ADMIN_URL=postgresql://postgres@localhost:54329/postgres bun tests/perf/seed.ts medium 200
PERF_ADMIN_URL=... PERF_CLI=<payload-backups bin of the packed artifact> \
  PERF_NODE=<node >= 26.13.1> PERF_SCRATCH=<scratch dir> PERF_OUT=<results.jsonl> \
  bun tests/perf/bench.ts small 3 60
```

## Latency and throughput

Mean over trials, with the min to max range in brackets. Latency in milliseconds.

| Size         | Condition | p50               | p95               | p99               | Requests per second |
| ------------ | --------- | ----------------- | ----------------- | ----------------- | ------------------- |
| small        | baseline  | 9.10 [8.3-9.8]    | 20.16 [19.2-21.7] | 30.75 [28.1-34.5] | 764 [733-822]       |
| small        | backup    | 9.87 [9.0-10.3]   | 21.45 [17.3-23.5] | 32.11 [26.0-35.6] | 716 [670-808]       |
| medium       | baseline  | 7.25 [6.7-7.9]    | 14.64 [13.3-15.9] | 21.65 [19.8-24.1] | 984 [925-1065]      |
| medium       | backup    | 8.45 [7.5-9.0]    | 21.32 [16.2-31.6] | 34.42 [21.8-54.8] | 803 [646-925]       |
| medium rerun | baseline  | 11.58 [10.1-13.1] | 24.76 [20.0-29.5] | 37.09 [27.1-47.1] | 632 [541-723]       |
| medium rerun | backup    | 14.69 [13.3-16.1] | 34.14 [28.1-40.1] | 49.79 [40.4-59.2] | 485 [426-544]       |

The rerun was taken later on the same host and ran slower in both conditions. Compare conditions
within a run, not across runs. Within each run, the backup condition raised p50 by 8% (small),
17% (medium) and 27% (medium rerun). p99 moved in the same direction in every pair, but its spread
across trials is as large as the difference for small. Treat the medium p99 change as material and
the small one as within noise.

## Process resources

| Size   | Condition | Server CPU s (60 s) | PostgreSQL CPU s (backends sampled) | Server RSS peak MiB | Server HWM MiB | Max PG connections | Max active PG backends |
| ------ | --------- | ------------------- | ----------------------------------- | ------------------- | -------------- | ------------------ | ---------------------- |
| small  | baseline  | 58.1 [55.3-62.6]    | 101.8 [62.4-136.6]                  | 155.9               | 164.8          | 8-9                | 4-6                    |
| small  | backup    | 52.2 [50.5-53.4]    | 116.0 [71.5-167.8]                  | 159.7               | 168.3          | 8-9                | 5-6                    |
| medium | baseline  | 59.9 [55.2-63.4]    | 108.7 [52.5-165.9]                  | 162.6               | 169.6          | 8                  | 3-6                    |
| medium | backup    | 53.8 [50.4-57.7]    | 127.5 [61.9-183.2]                  | 156.9               | 163.6          | 9                  | 3-6                    |

The application RSS does not grow during a backup. The backup runs in the CLI process, not in the
application, so the application's peak memory is unaffected. The server CPU is lower under backup
because the server handled fewer requests in the same window. PostgreSQL CPU rises under backup as the
dump reads the database.

## Backup phases

All durations are seconds. `create` is the CLI's wall-clock time under load. `idle dump` is a standalone
`pg_dump -Fc` on the idle database, measured after the load, so it estimates the dump phase without
contention. The `create` minus `idle dump` residual covers `sha256`, the state writes, and the upload,
but it also includes contention, so it is not a clean upload measurement.

| Size         | create (under load) | idle dump (`pg_dump -Fc`, includes compression) | residual (create - idle dump) | verify    | restore (empty database) | artifact bytes | temp peak bytes   |
| ------------ | ------------------- | ----------------------------------------------- | ----------------------------- | --------- | ------------------------ | -------------- | ----------------- |
| small        | 0.74-2.94           | 0.23-0.36                                       | 0.4-2.6                       | 0.13-0.25 | 0.56-0.79                | 0.73-1.98 MB   | equal to artifact |
| medium       | 2.66-5.03           | 1.29-1.63                                       | 1.4-3.7                       | 0.14-0.29 | 1.88-2.11                | 5.0-6.5 MB     | equal to artifact |
| medium rerun | 3.21-4.93           | 1.78-2.30                                       | 1.4-2.6                       | 0.15-0.28 | 2.30-5.59                | 7.2-7.6 MB     | equal to artifact |

- Temp disk peak equals the artifact size. The dump is written once to the work directory, and the
  storage adapter copies it once into the storage directory. No second copy is kept in the temp
  directory. After the run, the temp directory is empty.
- The artifact grows across trials because the load writes `notes` documents. The `small` artifact
  grows from about 0.7 MB to 2.0 MB over three backups for that reason.
- Dumps are compressed by `pg_dump -Fc` (default compression). No separate compression step runs.
- Peak RSS of the CLI process was not sampled.

## Investigation

- Medium backup p50 and p99 rose during the backup window. Causes checked: application RSS (no change),
  duplicate dumps (one `pg_dump` per `create`), retained temporary files (none after the run), and
  remote requests (filesystem storage only). The remaining cause is the dump's read load on the shared
  PostgreSQL server during 3 to 5 seconds. No code change was made. Reducing this would need a
  scheduling choice (for example, running the dump at lower priority or off-peak), not a bug fix.
- The coordination state is the only part that scales with snapshot count (see below).

## Coordination read cost

`tests/perf/coordination.ts` measures `readState` on the filesystem adapter, in a fresh process per
read. Each read is one `list` and one `get`, with no `stat`, `put`, or `delete`.

Real write cycles (`build` mode) rewrite the whole state on every write, so they slow down as the
count grows. A run reached 331 pinned snapshots (state 63.8 KB, about 190 bytes per entry) and was
stopped. The 1,000, 5,000, and 20,000 measurements below use `synth` mode: one state version written
with the `NamespaceState` schema from `src/core/coordination.ts`, every snapshot committed and pinned.
The read path does not depend on how the state was built, but these are not measured write cycles.

| Completed snapshots | State object | Cold readState ms (mean, range) | Warm readState ms (mean, range) | Storage requests per read |
| ------------------- | ------------ | ------------------------------- | ------------------------------- | ------------------------- |
| 1,000               | 193 KB       | 10.3 (5.6-17.4)                 | 2.1 (1.8-2.9)                   | 1 list, 1 get             |
| 5,000               | 965 KB       | 14.7 (10.4-17.4)                | 6.8 (5.7-8.2)                   | 1 list, 1 get             |
| 20,000              | 3.86 MB      | 37.6 (32.2-44.8)                | 28.5 (25.4-31.5)                | 1 list, 1 get             |

Warm reads are not cached: `readState` lists and fetches the latest version on every call, so warm
and cold differ only by process warm-up. The cost grows with the number of live entries because the
state object holds every live snapshot. The retention policy bounds the live count in production. The
earlier coordination benchmark (`docs/requirements-evidence.md`, row 1k) reports 1.5 to 2.5 ms warm at
20,000, which implies a much smaller live state than the all-pinned state measured here.

## Open items

- Only the `small` and `medium` sizes were run. No `large` run.
- No Neon, R2, or remote-provider measurement.
- The Bun-hosted application is not a Node process.
- The `build` mode is practical only to a few hundred snapshots. Measured write cycles above 1,000
  snapshots remain unmeasured.
