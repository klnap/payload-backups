# Security policy

Only the latest published version receives security fixes. Report vulnerabilities through [GitHub private vulnerability reporting](https://github.com/klnap/payload-backups/security/advisories/new); do not disclose an unpatched issue in a public tracker.

Relevant reports include wrong-database backup or restore, authorization or signature bypass, credential exposure, unsafe archive handling, integrity failures, and bypasses of retention, coordination, or restore protections.

Operators are responsible for restricting database and storage credentials, protecting age identities and Ed25519 signing keys outside the storage account, and restoring only trusted archives into isolated empty databases. See [the security and recovery guidance](README.md#manual-operations-and-restore).
