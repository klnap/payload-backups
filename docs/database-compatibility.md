# Database compatibility

Initial first-party database support is PostgreSQL, including Neon PostgreSQL. Other engines are deferred and are not
part of the initial public API or release gates. The generic `BackupDatabaseAdapter` contract remains available for
custom integrations.

| Engine          | Backup                                               | Restore                             | Consistency          | Tools                   | Verification                                                                                                                                                                                   |
| --------------- | ---------------------------------------------------- | ----------------------------------- | -------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL      | `pg_dump` with repeatable-read snapshot              | `pg_restore` into an empty database | Transaction snapshot | `pg_dump`, `pg_restore` | Verified locally against PostgreSQL 18.6.                                                                                                                                                      |
| Neon PostgreSQL | Same PostgreSQL path using the direct connection URL | Same as PostgreSQL                  | Transaction snapshot | `pg_dump`, `pg_restore` | Live verified 2026-11-29 on PostgreSQL 18.7: three synthetic rows backed up to R2, artifact integrity/archive verified, and restored into an isolated empty database with exact data equality. |

## Restore safety

Restore requires an explicit empty target. Do not use a pooled Neon endpoint for `pg_dump` or `pg_restore`; use the
direct connection URL. Neon CLI URLs may specify `channel_binding=require`; the Postgres adapter passes this through
to libpq as `PGCHANNELBINDING` while rejecting connection-routing query parameters. See
[requirements-evidence.md](requirements-evidence.md) for live provider evidence and the inconclusive native GitHub schedule observation.
