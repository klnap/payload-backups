---
"@klnap/payload-backups": patch
---

Connect to PostgreSQL servers addressed by a bracketed IPv6 URL such as `postgres://user@[::1]/db`. The brackets were passed to libpq in `PGHOST`, which failed hostname resolution. Redacted targets in messages now show IPv6 hosts as `[::1]:5432/db`.
