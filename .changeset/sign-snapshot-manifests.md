---
"@klnap/payload-backups": minor
---

Add opt-in Ed25519 snapshot manifest signatures. Backup writers sign with a key kept outside storage. Readers configured with the matching trusted public key reject unsigned or modified manifests.
