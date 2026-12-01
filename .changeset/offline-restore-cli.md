---
"@klnap/payload-backups": minor
---

Make offline disaster recovery a CLI-only operation. Replace calls to the former public `restoreSnapshot` API with `payload-backups restore <id>` on a recovery runner. Set `PAYLOAD_BACKUPS_TARGET_URL` to the new isolated database, including one host, user and database name. Verify the restored data before manually switching the application connection. Disposable recovery drills remain available through `verifySnapshotRestore`.
