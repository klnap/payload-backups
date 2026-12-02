# Historical integration scope (2026-11-29)

This record predates the current candidate. Current hosted R2 verification is blocked, and hosted GitHub Actions execution has not been performed.

This status document records the first-party integration scope. Implementation details and operator procedures live in
the linked guides.

## Supported first-party integrations

- PostgreSQL, including Neon, through `pg_dump` and `pg_restore`. Restore requires an empty target.
- Cloudflare R2 object storage, with coordination-safe mutations enabled after disposable-bucket live verification.
- Local execution by default and GitHub Actions as a remote executor; Payload Jobs, Cloudflare
  Workers and native GitHub schedules remain independent schedule sources.

The package keeps generic database, storage, scheduler and executor adapter contracts for custom integrations. Retention, capacity
management, encryption, notifications, Admin UI, CLI and restore safeguards are included. See
[requirements evidence](requirements-evidence.md), [database and restore limits](../../docs/recovery.md),
[R2 verification](r2.md), and [deployment guide](../../docs/deployment.md).

## Live verification limits

Neon verification used an isolated disposable project. Cloudflare Worker verification used the existing local Payload
fixture and PostgreSQL instance, exposed only its authenticated dispatch route through a temporary tunnel, and used a
disposable Worker, shared secret, and R2 prefix. These temporary resources were removed after the checks. No production
resources are used for verification.
