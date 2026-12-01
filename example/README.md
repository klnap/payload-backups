# Payload Backups playground

A native Payload 3.94.2 and Next.js application that uses the local `@klnap/payload-backups` package. It runs actual `pg_dump` and `pg_restore` operations, stores encrypted snapshots on the local filesystem through a custom storage adapter, and uses PostgreSQL only in Docker.

## Prerequisites

- Bun 1.4.5 or newer
- Node.js 22 or newer
- Docker Engine with Compose
- PostgreSQL 17 or newer client tools on the host: `pg_dump`, `pg_restore`, `psql`, and `createdb`
- The package-tested age v1.3.2 CLI and `age-keygen` on `PATH`

Install age v1.3.2 using the package's [verified installation instructions](../docs/encryption.md#requirements). This playground checks the exact version before starting.

## Start

From the package root:

```sh
bun install --frozen-lockfile
bun install --cwd example/payload --frozen-lockfile
bun run dev
```

Open <http://localhost:3400/admin>. The starter creates `example/payload/.env`, generates a development-only Payload secret, admin password, and age keypair, starts the dedicated PostgreSQL service, builds the package, regenerates the Payload import map and types, then starts the package watcher and Payload app on the host.

Log in as the email in `PLAYGROUND_ADMIN_EMAIL` (`admin@example.local` by default). The generated password is in the ignored local `.env` file. It is never printed by the start command. Do not reuse this identity or key outside this disposable local playground.

The consuming app uses a local `file:../..` dependency and the package's public `@klnap/payload-backups` and `/admin` exports. Its own lockfile is stored in `example/payload/bun.lock`; the root package remains a single-package Changesets release. Changes under `src/` rebuild JavaScript and declarations into staging output, then replace only successfully compiled files. A failed build leaves the previous usable `dist/` in place; correcting the source triggers another build.

## Inspect a backup

Seed a few linked synthetic records once (or again safely; existing records are left untouched):

```sh
bun run seed
```

In Payload Admin, open **Backups** and choose **Create backup**. The local Payload Jobs runner executes the actual local backup job. Use the view to inspect run status, snapshot history, artifact size, encryption recipient fingerprint, integrity verification, and download behavior.

The database starts empty. Seeding creates two authors, two projects with nested milestones, two linked entries, and a local admin account. The plugin's native Admin view handles backup operations; the collection editors remain standard Payload Admin UI.

## Isolated restore round trip

Prepare a dedicated empty recovery database. This command creates it only if absent and refuses to reset it or any database that already has objects:

```sh
bun run db:prepare-recovery
```

In the Backups view, copy a completed snapshot ID. Verify it in the view or with the package CLI:

```sh
bun run --cwd example/payload backups list
bun run --cwd example/payload backups verify <snapshot-id>
```

Restore only to the separately named `payload_backups_recovery` database. The CLI requires the exact `--confirm-target` name, checks that it is empty, verifies the manifest and archive, and decrypts with the local age identity:

```sh
bun run --cwd example/payload backups restore <snapshot-id> --yes --confirm-target payload_backups_recovery --identity data/local/age-identity.txt
```

Check restored synthetic data without changing the active Payload database:

```sh
docker compose --project-name payload-backups-playground -f example/payload/compose.yaml exec postgres psql -U backups_dev -d payload_backups_recovery -c 'select slug from projects order by slug;'
```

Restore never targets the active `payload_backups_dev` database. After one restore, the recovery database is no longer empty; the helper will not clear or reuse it. Create a fresh explicitly named local recovery database if you need another round trip.

## Configuration and shutdown

- Payload Admin: `http://localhost:${BACKUPS_PAYLOAD_PORT}/admin` (default `3400`)
- PostgreSQL: `127.0.0.1:${BACKUPS_DB_PORT}` (default `55433`)
- Active database: `payload_backups_dev`
- Dedicated restore target: `payload_backups_recovery`
- Local storage: `example/payload/data/backups`
- Password-reset messages: ignored JSON files under `example/payload/data/email-outbox`
- Local uploads: `example/payload/data/media`
- Age identity and generated credentials: ignored files under `example/payload/.env` and `example/payload/data/local/`

Change the ports in `example/payload/.env`. No production API credentials, external executor, Cloudflare account, or external storage is used. The age private key is only for local restore experiments; it is stored alongside local data and is not suitable as a production recovery key.

Press Ctrl+C to stop the Payload app and package watcher. PostgreSQL remains running and its named volume persists. Stop PostgreSQL separately with `bun run db:down`; starting again with `bun run dev` reuses the data. The recovery helper never drops data. There is no automatic reset command.

## Optional integrations

Cloudflare R2 and GitHub Actions executor configuration are documented in the package guides. They are not used here and no external integration has been verified by this playground.
