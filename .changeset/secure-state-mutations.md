---
"@klnap/payload-backups": patch
---

Refuse coordination mutations when snapshot state is missing or malformed, validate persisted and in-memory state before writes, and keep unresolved multipart capacity charged until storage obligations are resolved.
