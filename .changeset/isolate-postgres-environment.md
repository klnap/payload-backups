---
"@klnap/payload-backups": patch
---

Isolate the environment of PostgreSQL tools so inherited connection settings cannot redirect a backup or restore. If your runner provided TLS files or a password file through environment variables, configure them in the connection URL.
