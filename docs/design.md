# Initial release design status

This status document records the first-party integration scope. Implementation details and operator procedures live in
the linked guides.

## Supported first-party integrations

- PostgreSQL, including Neon, through `pg_dump` and `pg_restore`. Restore requires an empty target.
- Cloudflare R2 object storage, with coordination-safe mutations enabled after disposable-bucket live verification.
- Payload Jobs and Cloudflare Workers as schedulers.

The package keeps generic database, storage and scheduler adapter contracts for custom integrations. Retention, capacity
management, encryption, notifications, Admin UI, CLI and restore safeguards are included. See
[requirements evidence](requirements-evidence.md), [database compatibility](database-compatibility.md),
[R2 verification](r2.md), and [Cloudflare deployment](cloudflare-deployment.md).

## Deferred

MongoDB, SQLite, libSQL/Turso and D1 are outside the initial release support scope and release gates. Their implementations
remain in Git history.

## Live verification limits

Neon requires a disposable branch and isolated source and restore databases. The Cloudflare Worker requires a disposable
Worker name and staging Payload dispatch endpoint plus shared secret. No production resources are used for verification.
