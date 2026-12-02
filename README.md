# @klnap/payload-backups

PostgreSQL backups for Payload CMS with storage-owned namespaces, configurable retention, integrity verification, optional encryption, and independent recovery.

> **Pre-release:** This candidate configuration is not compatible with published `0.2.0`, which takes `namespace` at the root. Wait for the next release before using it from npm. See [MIGRATING.md](MIGRATING.md).

## Install

Requires a supported Node.js version (`^22.23.5`, `^24.22.3`, or `>=26.13.1`), Payload `~3.94.2`, PostgreSQL and PostgreSQL client tools (`pg_dump`, `pg_restore`, and `psql`) on backup and recovery hosts. Encryption also requires age CLI 1.x.

```sh
bun add @klnap/payload-backups
# or: npm install @klnap/payload-backups
```

Add the plugin to your server-side Payload config. The `hasRole` helper checks authenticated Payload users whose roles are set only by a trusted administrator or identity bootstrap. New users receive only `editor`; only administrators can change roles. Adapt the access functions to your identity and authorization system.

```ts
import { postgresAdapter } from "@payloadcms/db-postgres";
import { buildConfig, type CollectionConfig, type PayloadRequest } from "payload";
import { BACKUP_JOB_QUEUE, backups, cloudflareR2BackupStorage } from "@klnap/payload-backups";

const hasRole =
  (role: string) =>
  ({ req }: { req: PayloadRequest }) => {
    const roles = (req.user as { roles?: unknown } | null)?.roles;
    return Array.isArray(roles) && roles.includes(role);
  };

const Users: CollectionConfig = {
  slug: "users",
  auth: true,
  access: {
    create: hasRole("admin"),
    read: hasRole("admin"),
    update: hasRole("admin"),
    delete: hasRole("admin"),
  },
  fields: [
    {
      name: "roles",
      type: "select",
      hasMany: true,
      required: true,
      saveToJWT: true,
      defaultValue: ["editor"],
      options: ["admin", "backup-operator", "editor"],
      access: { update: hasRole("admin") },
    },
  ],
};

export default buildConfig({
  secret: process.env.PAYLOAD_SECRET!,
  db: postgresAdapter({ pool: { connectionString: process.env.DATABASE_URL! } }),
  collections: [Users],
  plugins: [
    backups({
      storage: cloudflareR2BackupStorage({
        accountId: process.env.PAYLOAD_BACKUPS_R2_ACCOUNT_ID!,
        bucket: process.env.PAYLOAD_BACKUPS_R2_BUCKET!,
        accessKeyId: process.env.PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID!,
        secretAccessKey: process.env.PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY!,
        namespace: "acme/production",
      }),
      retention: { daily: 14, weekly: 8, monthly: 6 },
      access: { manage: hasRole("backup-operator"), download: hasRole("backup-operator") },
    }),
  ],
  jobs: { autoRun: [{ cron: "* * * * *", queue: BACKUP_JOB_QUEUE, limit: 10 }] },
});
```

Provision the first administrator and assign `backup-operator` through a trusted bootstrap or identity-management process. Do not let ordinary users set their own roles. Set `DATABASE_URL`, `PAYLOAD_SECRET`, and the four `PAYLOAD_BACKUPS_R2_*` values in a protected server environment. A backup operator can create and download backups; scheduled and headless recovery do not require Admin.

## Headless operation

The CLI does not initialize Payload or Next.js. For local storage:

```sh
export PAYLOAD_BACKUPS_STORAGE_DIR=/secure/backups
export PAYLOAD_BACKUPS_NAMESPACE=acme/production
export PAYLOAD_BACKUPS_DATABASE_URL='postgresql://backup_user@db.example/app'
bunx payload-backups create
bunx payload-backups list
bunx payload-backups verify <snapshot-id>
```

For R2, configure the four R2 variables instead of `PAYLOAD_BACKUPS_STORAGE_DIR`. See [Deployment](docs/deployment.md) for native scheduling and remote execution. `verify` checks the stored manifest and artifact; it does not restore PostgreSQL.

## Configuration and recovery

The trigger decides when to start; the executor decides where and how execution starts; the storage adapter owns credentials and namespace. The shared engine creates, encrypts, verifies, retains, and restores snapshots. Storage receives keys already scoped by the engine.

Retention defaults to daily 14, weekly 8, monthly 6 periods. Omitted fields use those defaults; zero disables that calendar tier. Pinned snapshots, active restore holds, and the newest three completed snapshots remain protected. Configure the same policy for all independent runners sharing a namespace.

Keep recovery independent from the application. Restore only to a selected, isolated, empty PostgreSQL database. Keep encryption identities and trusted signing keys outside the storage account. See [Recovery](docs/recovery.md) for key handling, retention, integrity levels, and offline restore.

## Documentation

- [Deployment and scheduling](docs/deployment.md)
- [Recovery and operations](docs/recovery.md)
- [Performance measurements](docs/performance.md)
- [Migration from published 0.2.0](MIGRATING.md)
- [Security policy](SECURITY.md)
- [Changelog](CHANGELOG.md)

## License

MIT
