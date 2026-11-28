# Database compatibility

Status values follow [requirements-evidence.md](requirements-evidence.md). "Verified locally" means a
real engine and the native tools ran in this repository's test environment. "Opt-in live" means a
test exists but was not executed against a provider. "BLOCKED" means no supported path was found in
primary sources.

| Engine                     | Deployment topology          | Backup mechanism                                                                      | Restore mechanism                                                  | Consistency class                        | Required permissions                                          | Required tools                               | Tested versions                       | Verification status                                                           |
| -------------------------- | ---------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------- | ------------------------------------------------------------- | -------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------- |
| PostgreSQL                 | Standalone server            | `pg_dump` with a repeatable-read snapshot, libpq env from the URI                     | `pg_restore` into an empty database                                | `transaction-snapshot`                   | Read on the source database; `CREATE` on an empty target      | `pg_dump`, `pg_restore`                      | PostgreSQL 18.6 (local)               | Verified locally (`tests/postgres.integration.test.ts`)                       |
| Vercel Postgres (now Neon) | Hosted Neon endpoint         | Same `pg_dump` path, with the URI from Payload's `poolOptions.connectionString`       | Same as PostgreSQL                                                 | `transaction-snapshot` if `pg_dump` runs | Same as PostgreSQL                                            | `pg_dump`, `pg_restore`                      | None                                  | Not verified: no credential, so pooled and direct URIs are unmeasured         |
| MongoDB                    | Standalone `mongod`          | `mongodump --db <name> --archive --gzip`                                              | `mongorestore --nsFrom/--nsTo` into an empty database              | `maintenance-window`                     | `read` on the source database; `readWrite` on an empty target | `mongodump`, `mongorestore` (Database Tools) | mongod 8.0.4, Database Tools 100.13.0 | Verified locally, no auth (`tests/db-mongodb-live.test.ts`)                   |
| MongoDB                    | Replica set                  | Same as standalone; `--oplog` is not used because it cannot be scoped to one database | Same as standalone                                                 | `maintenance-window`                     | Same as standalone                                            | Same as standalone                           | None                                  | Not tested                                                                    |
| MongoDB                    | Sharded cluster              | Same as standalone, through `mongos`                                                  | Same as standalone                                                 | `maintenance-window`                     | Same as standalone                                            | Same as standalone                           | None                                  | Not tested                                                                    |
| SQLite                     | Local file                   | Online Backup API or `VACUUM INTO`                                                    | Restore into an empty file                                         | `engine-snapshot`                        | File-system read and write                                    | Built-in `@libsql/client`                    | libSQL client 0.14.0                  | Verified locally (`tests/db-sqlite.test.ts`)                                  |
| libSQL                     | Local file                   | Same as SQLite                                                                        | Same as SQLite                                                     | `engine-snapshot`                        | File-system read and write                                    | Built-in `@libsql/client`                    | libSQL client 0.14.0                  | Verified locally                                                              |
| libSQL / Turso             | Remote (Turso cloud)         | None supported. See the gap below                                                     | None                                                               | None                                     | Not applicable                                                | Not applicable                               | Not applicable                        | BLOCKED                                                                       |
| Cloudflare D1              | Local (`wrangler dev` state) | `wrangler d1 export --local --output`                                                 | `wrangler d1 execute --local --file`                               | `provider-export`                        | Local file access                                             | `wrangler` 4.168.0                           | wrangler 4.168.0                      | Verified locally (`tests/db-d1.test.ts`)                                      |
| Cloudflare D1              | Remote                       | `wrangler d1 export --remote --output` (writes blocked while it runs)                 | `wrangler d1 execute --remote --file --yes` into an empty database | `provider-export`                        | Cloudflare API token with D1 access (scope not verified)      | `wrangler` 4.168.0                           | wrangler 4.168.0                      | Opt-in live test written (`tests/db-d1-live.test.ts`), NOT EXECUTED: no token |

## Evidence and sources

### MongoDB

- Dump: `mongodump --db <database> --archive=<tmp> --gzip`. The database is the path segment of
  the URI, and the URI reaches the tool only through a 0600 config file, never through argv.
- Restore: `mongorestore --archive --gzip --nsFrom=<source>.* --nsTo=<target>.*`. The source is
  read from the archive's `archive prelude` lines. `--db` alone does not remap namespaces, and a
  URI database path makes the tool restore nothing, so the adapter strips the path from the URI.
- Verified: a dump of a database with users, posts, `_posts_versions`, unique and compound
  indexes, Decimal128, Long, Binary, Date, ObjectId, and nested arrays restored into an empty
  database. Every document matched in EJSON form (`relaxed: false`, which keeps int32 and double
  apart), every collection's index definitions matched, and counts matched.
- Concurrent writes: see the consistency finding below.

#### Install the tools and a disposable server (outside the repository)

Use `~/.cache/b-mongo` or another directory outside the repository. Keep the server data
directory on a disk with more than 500 MB free, because mongod refuses to write when the free space
is below that limit.

1. Server: `https://fastdl.mongodb.org/linux/mongodb-linux-x86_64-ubuntu2204-8.0.4.tgz`.
   SHA-256 `379af0b4faeb8d5263ed4024ff0781021578fbbc0744b368c245fa8045824155`, the same value as
   the publisher's `.sha256` file on fastdl.
2. Database Tools: `https://fastdl.mongodb.org/tools/db/mongodb-database-tools-ubuntu2404-x86_64-100.13.0.tgz`.
   SHA-256 `49f00ac68f25451c3e936b06011df38009f8418dafb5aa425c2810e59fd02029`, computed locally.
   The publisher's checksum file returned HTTP 403 when fetched, so this value is not confirmed
   against a published checksum.
3. Extract both with `tar -xzf <file> -C <dir> --strip-components=1`.
4. Start one standalone server on an unused port:
   `<server>/bin/mongod --dbpath <data-dir> --bind_ip 127.0.0.1 --port 27717 --fork --logpath <log>`.
   The data directory must be empty or previously created by mongod.
5. Run the opt-in tests:
   `PAYLOAD_BACKUPS_MONGO_TOOLS=<tools>/bin PAYLOAD_BACKUPS_MONGO_URI=mongodb://127.0.0.1:27717/ bun test tests/db-mongodb-live.test.ts`.
   The tests create only databases prefixed `b_live_` and drop them afterward.

Without the two environment variables, the live file prints a skip message and runs nothing.

#### Consistency finding (concurrent writes during dump)

Two writers were started against the disposable server during a single-database dump. The writer
inserted one document into `first` and then one into `second` for each sequence number.

- Run 1: the archive held 2464 sequence numbers in `first` and 2472 in `second`. Eight pairs
  appeared in `second` only and none appeared in `first` only. The live database held 3078 pairs
  after the writer stopped.
- Run 2 (opt-in live test, 31 pairs written while the dump ran): the archive held 7 in `first` and
  6 in `second`.

Conclusion: a single-database dump is not point-in-time. Writes during the dump can split related
documents across collections, in either direction. The `maintenance-window` class and the
`requires-quiesced-writes` acknowledgement remain the correct controls. The adapter does not claim
otherwise.

#### Unsafe restore targets

- Target that already has collections: refused with `target-not-empty`, nothing written.
- Target equal to the live source database (`b_src` with data): refused with `target-not-empty`.
  Source counts were unchanged after the refusal.
- Target on an unreachable port: fails with `tool-failed` before any write.
- Target on a different host or port than a configured one: not implemented. The adapter has no
  configured target. Restore takes the URI it is given, so a host or port guard needs a new
  option that the caller supplies. Open.

#### Credential lifecycle

- The config directory is created with mode 0700 and the file with mode 0600, created exclusively
  (`wx`). Both are removed in `finally` on success and on failure.
- A SIGKILL of the Node process skips `finally`. Measured: the directory `payload-backups-mongo-*`
  under the system temp directory remained, mode 700 for the directory and 600 for the file, with
  the connection URI and password inside. The tool process, which was blocked, kept running as an
  orphan. This is residual exposure to any process running as the same user.
- Startup sweep: each tool run first removes directories with this package's prefix, owned by the
  current uid, and older than two hours (twice the process timeout). Measured: an aged orphan was
  removed by the next dump. A recent directory is kept (unit test).
- Password not present in argv: checked with `ps -o args` while a fake `mongodump` was blocked.
  The arguments showed the config path and no password. Error messages and stderr are masked.

### Turso and libSQL remote: BLOCKED

- `@libsql/client` 0.14.0 (installed): the client methods are `execute`, `executeMultiple`,
  `batch`, `transaction`, `migrate`, `sync`, and `close`. None exports or backs up a database.
- Turso CLI `turso db export` (https://docs.turso.tech/cli/db/export, fetched 2026-11-28): "exports
  a snapshot of the current generation ... Note that the exported file may not contain the latest
  changes." It writes a local SQLite file. It documents no consistency class, so it cannot be
  mapped to one without inventing a guarantee.
- Turso point-in-time recovery (https://docs.turso.tech/features/point-in-time-recovery.md)
  creates a new database. It is not an export.
- The Turso documentation index (https://docs.turso.tech/llms.txt) lists no REST endpoint for an
  export.

Gap: Turso does not document a consistency guarantee for `turso db export`, and it lists no
remote export endpoint. Remote libSQL support stays BLOCKED until a provider source states a
consistency mode.

### Vercel Postgres

- The Vercel Postgres product is no longer available. Its databases were moved to Neon in December
  2024 (https://vercel.com/docs/storage/vercel-postgres, fetched 2026-11-28).
- `@payloadcms/db-vercel-postgres` 3.94.2 (installed) reads `poolOptions.connectionString`, then
  `POSTGRES_URL`. A host of `localhost` or `127.0.0.1` uses `pg.Pool`. Other hosts use
  `@vercel/postgres` `VercelPool` or the `sql` tag. `@vercel/postgres` 0.10.0 reads `POSTGRES_URL`
  (pooled) and `POSTGRES_URL_NON_POOLING` (direct).
- The adapter's `pg_dump` path takes any PostgreSQL URI, and Payload already exposes that URI
  through `poolOptions.connectionString`, so no new adapter option is needed. Whether `pg_dump`
  works through `POSTGRES_URL` or `POSTGRES_URL_NON_POOLING` was not measured: no Neon credential
  was available. Treat Vercel Postgres as unverified until a live run succeeds.

### Cloudflare D1

- Export (https://developers.cloudflare.com/d1/best-practices/import-export-data/, fetched
  2026-11-28): `wrangler d1 export <name> --remote --output=<file>`, with `--table`, `--no-schema`,
  and `--no-data` as options. The page states: "A running export will block other database
  requests." Export is not supported for virtual tables.
- `wrangler` 4.168.0 (installed) help confirms `--remote`, `--output`, and `-y, --skip-confirmation`.
  The adapter's `--skip-confirmation` is the long form of `-y`.
- The remote path needs `CLOUDFLARE_API_TOKEN`. Its required token scope was not verified.
- `tests/db-d1-live.test.ts` runs only with `CLOUDFLARE_API_TOKEN` and
  `PAYLOAD_BACKUPS_D1_LIVE_DATABASE`, a database created for the test. It was not executed.
