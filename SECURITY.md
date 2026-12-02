# Security policy

Report a vulnerability through [GitHub private vulnerability reporting](https://github.com/klnap/payload-backups/security/advisories/new). Do not open a public issue for an unpatched vulnerability.

For backup operators: restrict database and storage credentials, keep encryption identities and manifest signing keys outside the storage account, and restore only trusted archives into isolated empty databases. See the [recovery guide](docs/recovery.md) for the trust model and key lifecycle.
