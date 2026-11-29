# Database compatibility

Initial first-party database support is PostgreSQL, including Neon PostgreSQL. Other engines are deferred and are not
part of the initial public API or release gates. The generic `BackupDatabaseAdapter` contract remains available for
custom integrations.

| Engine | Backup | Restore | Consistency | Tools | Verification |
| --- | --- | --- | --- | --- | --- |
| PostgreSQL | `pg_dump` with repeatable-read snapshot | `pg_restore` into an empty database | Transaction snapshot | `pg_dump`, `pg_restore` | Verified locally against PostgreSQL 18.6. |
| Neon PostgreSQL | Same PostgreSQL path using Payload's connection string | Same as PostgreSQL | Transaction snapshot when direct PostgreSQL connection supports `pg_dump` | `pg_dump`, `pg_restore` | Live verification pending isolated Neon credentials and databases. |

## Restore safety

Restore requires an explicit empty target. Do not use a pooled Neon endpoint for `pg_dump` or `pg_restore`; use the
direct connection URL. See [requirements-evidence.md](requirements-evidence.md) for the exact outstanding live gate.
