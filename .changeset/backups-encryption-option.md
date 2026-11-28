---
"@klnap/payload-backups": minor
---

Encryption: `backups({ encryption: { recipients } })` encrypts each database dump with age before upload. Omitting the option keeps artifacts unencrypted. Requires the `age` v1 CLI on `PATH`; see `docs/encryption.md`.
