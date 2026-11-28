---
"@klnap/payload-backups": minor
---

CLI: `payload-backups cleanup [--dry-run]` aborts reservations whose upload window has passed and removes orphaned uploads older than 24 hours. It runs under the namespace lease, confirms before changing anything unless `--yes` is passed, and never touches committed snapshots.
