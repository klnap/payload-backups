# Payload playground

This Payload 3.94.2 and Next.js example uses the local package, PostgreSQL Jobs, standalone CLI recovery, filesystem storage, and optional age encryption. Payload Admin manages only ordinary synthetic application content; the backup package adds no Admin UI or backup routes.

## Requirements and start

- Bun 1.4.5 or later, Node.js supported by the package, Docker Compose, PostgreSQL client tools, and age CLI 1.3.2.

From the package root:

```sh
bun install --frozen-lockfile
bun install --cwd example/payload --frozen-lockfile
bun run dev
```

The launcher creates an ignored local `.env`, generates development-only credentials and an age keypair, starts the dedicated PostgreSQL service, builds the package, and runs Payload in UTC. Never reuse the generated password or private key outside this disposable playground.

Seed linked synthetic Payload records:

```sh
bun run seed
```

The Payload plugin registers a scheduled Job that runs every five minutes. Confirm its result in Payload's Jobs collection or logs. Backups use the playground filesystem namespace at `example/payload/data/backups`; `BACKUP_NOTIFICATION_RECIPIENTS` optionally configures server-side email notifications.

The standalone CLI is independent of Payload and Next.js:

```sh
bun run --cwd example/payload backups list
bun run --cwd example/payload backups verify <snapshot-id>
```

## Recovery round trip

Prepare an empty, separately named recovery database. The helper creates it only if absent and never resets an existing database:

```sh
bun run db:prepare-recovery
bun run --cwd example/payload backups restore <snapshot-id> --yes --confirm-target payload_backups_recovery --identity data/local/age-identity.txt
```

Inspect recovered records without switching the active Payload database:

```sh
docker compose --project-name payload-backups-playground -f example/payload/compose.yaml exec postgres psql -U backups_dev -d payload_backups_recovery -c 'select slug from projects order by slug;'
```

The helper never drops data. After restoring, the target is no longer empty; create a new explicitly named local recovery database for another drill. The local private key is stored alongside local data for convenience and is not suitable as a production recovery key.

## Shutdown and local state

Press Ctrl+C to stop Payload and the package watcher. PostgreSQL remains running with its named volume; stop it with `bun run db:down`. The ignored `example/payload/.env` and `example/payload/data/local/` contain generated local credentials and keys. Do not copy their values into issues, docs, or source control.

Cloudflare R2 and GitHub Actions are not used by this playground. See [deployment](../docs/deployment.md) for those integrations and [recovery](../docs/recovery.md) for key handling and restore safeguards.
