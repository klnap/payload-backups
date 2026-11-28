---
"@klnap/payload-backups": patch
---

Scheduled backups use one occurrence key for Cloudflare dispatch and Payload schedule runs, so a repeated delivery of the same occurrence is skipped instead of creating a second snapshot.
