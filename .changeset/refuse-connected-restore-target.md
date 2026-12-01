---
"@klnap/payload-backups": minor
---

Refuse PostgreSQL restore when the target has another client connection at preflight. Disconnect application pools and keep traffic off the recovery database until the restore finishes. Preserve punctuation in target database names when passing them to `pg_restore`.
