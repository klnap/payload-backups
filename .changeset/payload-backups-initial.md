---
"@klnap/payload-backups": minor
---

Initial implementation of the Payload backup plugin: native database backups for PostgreSQL, SQLite and libSQL, Cloudflare D1 and MongoDB, immutable snapshots with verified manifests, grandfather-father-son retention with pins, a capacity budget with adaptive reserve, an authoritative versioned coordination state, a Cloudflare R2 storage adapter, native Payload Jobs and Cloudflare Worker schedulers, notifications through the Payload email adapter, a native Admin view, and the `payload-backups` CLI. MongoDB dump and restore are verified against mongod 8.0.4 and MongoDB Database Tools 100.13.0: credentials travel in a 0600 config file, dumps are checked against the server, and restores can target renamed databases. Coordination mutations refuse storage adapters that do not declare coordinationSafe, so the R2 adapter fails closed for backup mutations until its protocol is verified. The package remains private until its release is authorized.
