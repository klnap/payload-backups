# Payload playground

This example runs Payload with PostgreSQL Jobs, filesystem snapshots, optional age encryption, and standalone CLI recovery. Payload's Admin manages ordinary synthetic application content only.

## Requirements and start

Install Bun 1.4.5 or later, a supported Node.js version, Docker Compose, PostgreSQL client tools, and age 1.3.2 if testing encrypted recovery.

From the package root:

```sh
bun install --frozen-lockfile
bun install --cwd example/payload --frozen-lockfile
bun run dev
```

The launcher creates an ignored local environment file and development-only credentials, generates an age keypair, starts the dedicated PostgreSQL service, builds the package, and starts Payload in UTC. Never reuse the generated password or private key outside this disposable playground.

Seed linked synthetic Payload records:

```sh
bun run seed
```

The plugin schedules a Payload Job every five minutes. Check the job result or process logs. Snapshots are written to `example/payload/data/backups`; `BACKUP_NOTIFICATION_RECIPIENTS` optionally configures local email notifications.

## Independent CLI

The CLI does not start Payload or Next.js:

```sh
bun run --cwd example/payload backups list
bun run --cwd example/payload backups verify <snapshot-id>
```

For a recovery drill, prepare a separate empty database and restore without changing the source database:

```sh
bun run db:prepare-recovery
bun run --cwd example/payload backups restore <snapshot-id> --yes --confirm-target payload_backups_recovery --identity data/local/age-identity.txt
```

Inspect recovered records:

```sh
docker compose --project-name payload-backups-playground -f example/payload/compose.yaml exec postgres psql -U backups_dev -d payload_backups_recovery -c 'select slug from projects order by slug;'
```

The helper creates the recovery database only when it is absent; it never resets or drops an existing database. Create a new, explicitly named recovery database for another drill. The local private key is stored beside playground data for convenience and is not suitable for production.

## Shutdown and local state

Press Ctrl+C to stop Payload and the package watcher. PostgreSQL remains running with its named volume; stop it with `bun run db:down`. The ignored `example/payload/.env` and `example/payload/data/local/` contain generated credentials and keys. Do not copy their values into issues, documentation, or source control.
