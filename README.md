# @klnap/payload-backups

Database backups for Payload CMS. Status: early development, not released.

Implemented so far:

- `selectRetention()`: deterministic grandfather-father-son (GFS) retention selection over UTC
  calendar periods, with pinned snapshots and protection of the three newest completed snapshots.

Not implemented yet: database adapters, storage adapters, snapshot lifecycle, capacity budgets,
scheduling, Admin Panel, notifications, CLI, and restore. See [docs/design.md](docs/design.md) for
the design, the verified upstream facts, and the open blockers. Optional age encryption of artifacts is
described in [docs/encryption.md](docs/encryption.md).

## Retention

```ts
import { DEFAULT_RETENTION_POLICY, selectRetention } from "@klnap/payload-backups";

const decision = selectRetention(snapshots, { daily: 14, weekly: 8, monthly: 6 });
decision.keep; // { id, reasons: ("recent" | "pinned" | "daily" | "weekly" | "monthly")[] }[]
decision.prune; // snapshot IDs outside every rule, newest first
```

- Only `status: "completed"` candidates take part. Failed and cancelled runs are ignored.
- Duplicate IDs count once. Input order does not change the result.
- Periods are UTC: days are UTC dates, weeks are ISO-8601 (Monday start), months are calendar months.
- A rule keeps the newest snapshot of each of the most recent N periods that contain a snapshot.
  Periods without snapshots do not consume a slot.
- The three newest completed snapshots are always kept. Pinned snapshots are always kept and do not
  consume a slot.
- An omitted field uses the default. `0` disables that rule.

## Development

Bun is the development runtime; the package targets Node.js `>=22.14.0` and Payload `~3.94.2`.

```sh
bun install --frozen-lockfile
bun run check
```

## License

MIT
