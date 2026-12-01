---
"@klnap/payload-backups": minor
---

Remove low-level deletion and scaffolding helpers, scheduler and dispatch internals, and adapter validation/default factories from the public root API. Remove test-only Cloudflare R2 options and stale internal exports. Retain `BACKUP_JOB_QUEUE` for queue-filtered Payload job runners. See the 0.2 migration guide for replacements and retained extension points.
