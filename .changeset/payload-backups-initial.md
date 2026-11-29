---
"@klnap/payload-backups": minor
---

Initial release scope: PostgreSQL backups (including Neon), Cloudflare R2 storage, native Payload Jobs and Cloudflare Worker schedulers. Includes immutable snapshots with verified manifests, retention and capacity controls, encryption, notifications, Admin UI, CLI, and restore safeguards. Generic database, storage and scheduler adapter contracts remain available for custom integrations. MongoDB, SQLite, libSQL/Turso and D1 are deferred from this release. R2 mutations are enabled after disposable-bucket verification of conditional writes, multipart behavior, capacity accounting, and ambiguous completion handling. No release or publish was performed.
