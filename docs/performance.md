# Performance

## Current local measurements

These are measurements of the current candidate, not service-level objectives. The three conditions used the same seeded PostgreSQL template and eight concurrent HTTP clients (80% reads, 20% writes): application load alone, load during native `pg_dump`, and load during the exact packed-package CLI backup. There were three interleaved 30-second trials per condition and workload, with a five-second warmup. Each dump used PostgreSQL custom format. Package snapshots were unencrypted and used local filesystem storage. Every native and package archive was restored to an empty database and its seeded row count matched.

The host was WSL2 Linux 6.18 on an Intel i3-10105, 8 logical CPUs and 6.77 GiB RAM. It ran PostgreSQL 18.7 in a disposable container, PostgreSQL client tools 18.6, Payload 3.94.2, Bun 1.4.4 and the packed CLI under Node.js 26.13.1. The fixture generated distinct structured rows with approximately 1 KiB bodies. Database size includes Payload schema and indexes; archive sizes depend on this synthetic data. WSL2 showed noticeable run-to-run variation, and background host activity was not fully isolated.

Ranges below are the minimum and maximum across the three trials. Latencies are milliseconds; app RSS is the fixture process peak. These results are directional and do not establish production throughput, RTO, memory bounds, or a guaranteed backup impact.

| Database / bulk rows | Load condition | Requests/s |     p50 |       p95 |       p99 |
| -------------------- | -------------- | ---------: | ------: | --------: | --------: |
| 10.6 MB / 464        | No backup      |  658–1,114 | 6.0–8.8 | 13.6–20.1 | 22.4–36.2 |
| 10.6 MB / 464        | Native dump    |  841–1,051 | 6.6–8.3 | 14.8–18.3 | 21.9–32.1 |
| 10.6 MB / 464        | Package backup |  855–1,363 | 5.0–7.9 | 10.3–17.9 | 13.8–31.0 |
| 106.0 MB / 69,203    | No backup      |  939–1,227 | 5.6–7.3 | 12.0–15.7 | 17.9–24.0 |
| 106.0 MB / 69,203    | Native dump    |  846–1,173 | 5.9–8.2 | 12.3–18.1 | 18.0–25.9 |
| 106.0 MB / 69,203    | Package backup |  981–1,005 | 6.7–7.1 | 14.9–15.8 | 21.6–25.4 |
| 211.1 MB / 144,888   | No backup      |  914–1,059 | 6.3–7.2 | 15.1–16.9 | 23.2–32.9 |
| 211.1 MB / 144,888   | Native dump    |  821–1,225 | 5.5–8.3 | 11.7–17.8 | 16.2–28.3 |
| 211.1 MB / 144,888   | Package backup |    856–996 | 6.4–6.9 | 14.7–15.3 | 21.5–24.1 |

| Database | Load condition | App CPU s / 30 s | PostgreSQL CPU s / 30 s | App RSS MiB | Max DB connections / active |
| -------- | -------------- | ---------------: | ----------------------: | ----------: | --------------------------: |
| 10.6 MB  | No backup      |            27–31 |                   16–24 |     162–164 |                     8 / 2–8 |
| 10.6 MB  | Native dump    |            30–32 |                   20–22 |     159–165 |                     8 / 2–3 |
| 10.6 MB  | Package backup |            24–33 |                   19–26 |     159–177 |                   8–9 / 3–8 |
| 106.0 MB | No backup      |            31–32 |                   22–27 |     160–177 |                     8 / 2–4 |
| 106.0 MB | Native dump    |            31–31 |                   21–25 |     157–165 |                     9 / 2–5 |
| 106.0 MB | Package backup |            30–32 |                   23–23 |     166–168 |                     9 / 3–8 |
| 211.1 MB | No backup      |            30–32 |                   21–25 |     162–164 |                     8 / 2–5 |
| 211.1 MB | Native dump    |            30–33 |                   21–26 |     161–168 |                     9 / 2–8 |
| 211.1 MB | Package backup |            24–31 |                   17–24 |     155–164 |                     9 / 2–8 |

| Database | Native dump / restore     | Package create / verify / restore        |   Archive size | Package process RSS | Package temporary disk |
| -------- | ------------------------- | ---------------------------------------- | -------------: | ------------------: | ---------------------: |
| 10.6 MB  | 0.31 s / 0.51–0.71 s      | 0.61–1.13 s / 0.30–0.31 s / 0.61–1.24 s  |   0.44–0.49 MB |           94–97 MiB |           0.45–0.49 MB |
| 106.0 MB | 3.74–4.56 s / 1.52–5.75 s | 4.80–5.28 s / 0.50–0.61 s / 2.02–2.23 s  | 41.53–41.56 MB |         106–114 MiB |               41.55 MB |
| 211.1 MB | 7.38–9.26 s / 2.22–6.97 s | 9.46–10.80 s / 0.91–1.21 s / 3.44–9.54 s | 86.75–86.80 MB |         114–115 MiB |         86.75–86.80 MB |

Sampled process CPU was 0.06–0.08 s for small native dump versus 0.31–0.54 s for the package CLI; 3.53–4.19 s versus 3.81–4.27 s at medium; and 6.94–8.86 s versus 7.82–8.59 s at large. These are sampled CPU times for the native `pg_dump` child and Node CLI process, respectively, not the application or whole PostgreSQL CPU totals above.

The package performs the same native dump plus snapshot hashing, manifest and coordination writes, local artifact publication, and a separate verification before restore. On the large workload, paired by trial, package-minus-baseline p95 deltas were −2.179, −0.509, and +0.100 ms; package-minus-native-dump deltas were −1.121, +3.062, and −2.591 ms. The corresponding p99 deltas were −11.396, +0.936, and −4.234 ms versus baseline, and −3.890, +7.951, and −5.564 ms versus native dump. The trials do not support the previous statement that package backup produced higher tail latency than both comparison conditions. Package requests per second were lower than baseline in two of three paired trials and lower than native dump in two of three; the sample is too small and variable to establish a stable impact.

The measured application CPU and RSS refer to the Payload fixture server process. PostgreSQL CPU is sampled from the dedicated PostgreSQL container; it is not attributable to only the dump. Native dump CPU and RSS cover the `pg_dump` process tree. Package CPU and RSS cover the Node CLI process tree, including `pg_dump`; the dump child alone used about 9.2–9.4 MiB RSS. Temporary disk is a 100 ms sampled size of the run's temporary directory, including the archive while present. It is not a full disk-I/O measurement. All artifact and transfer measurements are local filesystem only. Hosted storage transfer and request counts were not measured.

## Encryption sample

Age 1.3.2 was run three times on the same 86.80 MB custom-format archive used above, then decrypted and byte-compared with the original. Encryption took 0.09–0.15 s with 7.5–7.8 MiB peak RSS; decryption took 0.10–0.25 s with 9.8–10.2 MiB peak RSS. The encrypted file was 86.82 MB, about 21 KB larger than the input. This isolates the `age` process on local disk; it is not an end-to-end encrypted package or R2 measurement. The test retained plaintext, ciphertext, and a decrypted comparison file together, so its scratch footprint is not the package's peak temporary-disk requirement.

## Coordination and retention scale

The current filesystem coordination read test uses valid state objects: one GET per read, no listing. A synthetic state with one unresolved reservation was profiled for current snapshot listing and planning. Artifacts were 1 KiB placeholders and manifests were valid; the profile is a metadata-path measurement, not a real backup-history restore test. The 1,000-entry state had 1,000 committed entries, 50 pins, and one unresolved reservation. A single measured run produced:

| Operation                       |                Time | Storage operations                     | Result                                   |
| ------------------------------- | ------------------: | -------------------------------------- | ---------------------------------------- |
| List 1,000 snapshots            | 2.69 s / 2.87 s CPU | 1 list, 1,001 GETs                     | 1,000 completed; 52 MiB process RSS peak |
| Plan retention prune            | 2.75 s / 2.92 s CPU | 1 list, 1,001 GETs                     | 947 selected; 55 MiB RSS                 |
| Capacity plan with ample budget | 2.75 s / 2.95 s CPU | 1 list, 1,003 GETs, 2 conditional puts | No reduction; 63 MiB RSS                 |
| Reconciliation dry-run          | 5.09 s / 5.34 s CPU | 2 lists, 2,005 GETs, 2 stats           | 1,001 entries classified; 62 MiB RSS     |
| Pin one snapshot                |   34 ms / 44 ms CPU | 3 GETs, 3 conditional puts             | State update; 64 MiB RSS                 |

At 100 entries, the state was 20,270 bytes; listing took 325 ms, prune planning 352 ms, and pinning 20 ms. At 1,000 entries, the state was 193,925 bytes. Listing and prune each fetch one manifest per committed snapshot to check the stored hash and, when configured, signature. Reconciliation previously repeated that full manifest pass; it now reuses the already validated state/listing for orphan classification. Independent manifest reads run in batches of at most eight.

One before/after profile on the same 1,000-entry synthetic filesystem fixture reported:

| Operation              | Before requests / elapsed             | After requests / elapsed              |
| ---------------------- | ------------------------------------- | ------------------------------------- |
| Listing                | 1 list, 1,001 GETs / 3.54 s           | 1 list, 1,001 GETs / 0.76 s           |
| Prune planning         | 1 list, 1,001 GETs / 3.34 s           | 1 list, 1,001 GETs / 0.83 s           |
| Capacity planning      | 1 list, 1,003 GETs, 2 writes / 3.49 s | 1 list, 1,003 GETs, 2 writes / 0.82 s |
| Reconciliation dry-run | 2 lists, 2,005 GETs, 2 stats / 7.55 s | 1 list, 1,002 GETs, 1 stat / 0.75 s   |

A wrapper that delayed every storage GET by 10 ms measured the updated listing at 3.12 s and reconciliation at 3.85 s, with no more than eight concurrent GETs. This is a local filesystem latency simulation, not Cloudflare R2 behavior. Each profile was a single run; CPU contention and filesystem scheduling varied. Raw before/after and simulated-latency output is retained at `internal/engineering/performance-2026-12-02-final/storage-read-optimization.json`. RSS peaks include memory retained from earlier profile operations and are not isolated per-operation allocations. No 5k/20k write, R2 latency, or large-history storage mutation benchmark is claimed.

The current one-object coordination read tests measured 196,643 bytes at 1,000 entries (18.4 ms cold, 6.0 ms warm), 980,643 bytes at 5,000 (15.8/15.7 ms), and 3,920,643 bytes at 20,000 (73.1/71.0 ms). Each read performed one GET and zero list operations. This is read-path evidence only; it does not establish write, prune, or provider latency at those sizes.

## Reproduction

Run only against a disposable PostgreSQL instance. Install the package tarball into an isolated consumer, and set `PERF_CLI` to that consumer's CLI entrypoint. The fixture requires PostgreSQL client tools, Node.js 26.13.1 or later supported by the package, Bun, and scratch capacity. For example:

```sh
PERF_ADMIN_URL=postgresql://postgres@localhost:54329/postgres bun tests/perf/seed.ts perfsmall 10
PERF_ADMIN_URL=postgresql://postgres@localhost:54329/postgres bun tests/perf/seed.ts perfmedium 100
PERF_ADMIN_URL=postgresql://postgres@localhost:54329/postgres bun tests/perf/seed.ts perflarge 200

PATH="$PWD/example/payload/.local-tools/bin:$PATH" \
PERF_ADMIN_URL=postgresql://postgres@localhost:54329/postgres \
PERF_CLI=/path/to/consumer/node_modules/@klnap/payload-backups/dist/cli/index.js \
PERF_NODE=/path/to/node-v26.13.1/bin/node \
PERF_PG_CONTAINER=disposable-postgres \
PERF_SCRATCH=/path/to/scratch \
PERF_OUT=/path/to/results.jsonl \
bun tests/perf/bench.ts perflarge 3 30

bun tests/perf/coordination.ts profile /path/to/isolated-scratch 1000
```

The checked-in harness writes raw JSONL samples and checks restored row counts. It measures local filesystem storage only. Current-candidate hosted R2 performance, remote network transfer, live storage request counts, and hosted-runner performance remain unverified.
