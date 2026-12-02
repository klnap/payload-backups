# Migrating from 0.2.0

The repository candidate targets `0.3.0`; its package metadata remains `0.2.0` until a reviewed release. Published `0.2.0` is unchanged. The next release is breaking because namespace ownership moves to storage and the Admin backup interface is removed. Do not publish this candidate as `0.2.0`.

## Move namespace into storage

The published API accepts `namespace` on root `backups(...)` options. The candidate removes it from the plugin configuration, `BackupConfiguration`, snapshot contexts, and doctor configuration. Set it on the storage adapter instead:

```ts
import { backups, cloudflareR2BackupStorage } from "@klnap/payload-backups";

backups({
  storage: cloudflareR2BackupStorage({
    accountId: process.env.PAYLOAD_BACKUPS_R2_ACCOUNT_ID!,
    bucket: process.env.PAYLOAD_BACKUPS_R2_BUCKET!,
    accessKeyId: process.env.PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY!,
    namespace: "acme/production",
  }),
});
```

Custom storage adapters expose a validated `BackupStorageAdapter.namespace`. The engine scopes keys exactly once and passes those keys to storage. The CLI's `--namespace` and `PAYLOAD_BACKUPS_NAMESPACE` configure its selected storage adapter.

## Existing snapshots

For the same storage and namespace, snapshot object keys, identifiers, manifest identity, pins, and stored artifacts are unchanged. Existing objects and manifests need no rewrite. The coordination object does require explicit migration so every runner shares one retention policy. Retain the age identities and trusted signing public keys needed by older snapshots.

## Adopt a namespace policy

Before migrating an existing namespace, stop all backup, prune, and cleanup runners. Install the candidate on the recovery host and every runner that will continue operating the namespace. Published 0.2.0 cannot read the migrated coordination state, so do not restart an old runner after adoption.

Choose the namespace's policy and run the explicit adoption command once:

```sh
export PAYLOAD_BACKUPS_STORAGE_DIR=/secure/backup-copy
export PAYLOAD_BACKUPS_NAMESPACE=acme/production
export PAYLOAD_BACKUPS_RETENTION='{"daily":14,"weekly":8,"monthly":6}'
bunx payload-backups retention-policy show
bunx payload-backups retention-policy adopt --yes
bunx payload-backups retention-policy show
```

Adoption writes a normalized policy, revision 1, and a versioned coordination marker in one authoritative state transition. A crash before that transition leaves the legacy state and can be retried after any lease expires. A crash after it is confirmed with `retention-policy show`; the policy is not silently replaced. Snapshot objects, manifests, keys, and pins are not rewritten. Historical snapshots remain discoverable and restorable with the candidate.

Every independent runner must use the adopted policy. A mismatch fails closed before policy-driven pruning or capacity deletion. To change it deliberately, stop the runners, use `show` to inspect the revision, update runner configuration, and run `retention-policy set --from-revision <shown-revision> --yes` with the selected JSON policy in `PAYLOAD_BACKUPS_RETENTION`. The command increments the revision and does not itself prune. Resume only runners configured with the new policy.

Other root API removals in the 0.2.0 changelog were already part of the published 0.2.0 package; they are not new in this candidate.

## Admin and notifications

The `0.3.0` candidate no longer registers the Backups Admin view, navigation entry, backup REST routes, or notification settings global. Remove generated import-map entries for `@klnap/payload-backups/admin`; the `./admin` package export is removed. The plugin continues to register its Payload Job and optional signed scheduler dispatch endpoint.

Move notification settings from the old `backup-settings` Payload global to server-side plugin configuration:

```ts
backups({
  storage,
  notifications: {
    recipients: ["ops@example.com"],
    events: { "backup-completed": true, "capacity-warning": true },
  },
});
```

The package no longer reads or updates the old global; keep its historical application data only if your application still needs it. `queueBackup` and `listBackups` remain programmatic helpers and retain their configured application access checks. Use the CLI or your own authenticated server code for manual operations; the package provides no replacement HTTP endpoints.

## Retention

The candidate adds optional `retention` to `backups(...)` and `BackupConfiguration`. Defaults are daily 14, weekly 8, monthly 6; omitted fields inherit defaults and zero disables that calendar tier. This does not change the stored snapshot format:

```ts
backups({ storage, retention: { daily: 7, weekly: 4, monthly: 12 } });
```

The CLI reads the policy from `PAYLOAD_BACKUPS_RETENTION` as JSON. A Payload-dispatched run transports the normalized Payload policy; independent CLI, local cron, and GitHub schedule runners must match the namespace's adopted policy. See [Recovery](docs/recovery.md#retention-capacity-pins-and-namespace-isolation) for policy precedence, adoption, and protected snapshot behavior.
