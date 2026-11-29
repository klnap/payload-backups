# Database compatibility

First-party database support is PostgreSQL, including Neon PostgreSQL. Other engines are not first-party integrations
or part of the release gates. Applications can provide a `BackupDatabaseAdapter` to use the same snapshot lifecycle
with a custom database implementation.

| Engine          | Backup                                               | Restore                             | Consistency          | Tools                   | Verification                                                                                                                                                                                   |
| --------------- | ---------------------------------------------------- | ----------------------------------- | -------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL      | `pg_dump` with repeatable-read snapshot              | `pg_restore` into an empty database | Transaction snapshot | `pg_dump`, `pg_restore` | Verified locally against PostgreSQL 18.6.                                                                                                                                                      |
| Neon PostgreSQL | Same PostgreSQL path using the direct connection URL | Same as PostgreSQL                  | Transaction snapshot | `pg_dump`, `pg_restore` | Live verified 2026-11-29 on PostgreSQL 18.7: three synthetic rows backed up to R2, artifact integrity/archive verified, and restored into an isolated empty database with exact data equality. |

## Restore safety

Restore requires an explicit empty target. Do not use a pooled Neon endpoint for `pg_dump` or `pg_restore`; use the
direct connection URL. Neon CLI URLs may specify `channel_binding=require`; the Postgres adapter passes this through
to libpq as `PGCHANNELBINDING` while rejecting connection-routing query parameters. See
[requirements-evidence.md](requirements-evidence.md) for live provider evidence and the inconclusive native GitHub schedule observation.

The restore preflight refuses user objects in non-system schemas, including relations, routines, types, large objects,
non-default extensions, and event triggers. It does not clean an existing database. Create a fresh database for restore;
the restored objects are owned by the target role, and original owners and ACLs are not restored. Required extensions
must be installed on the PostgreSQL server before restoring.

## Custom database adapters

The plugin defaults to PostgreSQL. A custom adapter is configured with an explicit source because Payload's database
adapter discovery is PostgreSQL-specific:

```ts
import { backups } from "@klnap/payload-backups";
import type { BackupDatabaseAdapter, BackupStorageAdapter } from "@klnap/payload-backups";

declare const databaseAdapter: BackupDatabaseAdapter; // Implement with the database's native client.
declare const storage: BackupStorageAdapter;

backups({
  storage,
  namespace: "acme/production",
  database: { connectionString: process.env.MY_DATABASE_URL! },
  databaseAdapter,
});
```

This configuration sketch assumes application-defined `databaseAdapter` and `storage` values.

The core verifies the dump before encryption or upload, records the adapter's engine, format, versions and actual
consistency in the manifest, and uses that adapter to verify and restore it. Restore remains bound to the configured
engine. Custom adapters own their database-specific consistency, archive validation, empty-target enforcement and
restore safety. The core also checks that the restore target is empty immediately before invoking the adapter; each
adapter must enforce that condition again at the point of restore to cover concurrent target changes.

The standalone `payload-backups` CLI and first-party GitHub Actions runner currently support PostgreSQL only. Custom
adapters run through the Payload plugin or the programmatic snapshot APIs. A custom remote executor must implement the
configured engine and declare `databaseEngines` so incompatible configurations fail during plugin setup.
