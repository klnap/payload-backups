# Cloudflare Worker: generation and first deployment

`payload-backups init cloudflare` writes a Worker project that owns the backup schedule. The
command works offline. It never deploys and never contacts Cloudflare. Deployment is a separate,
manual procedure.

## Generate the project

Run the command from the Payload application root (the directory with `payload.config.ts`):

```sh
bunx payload-backups init cloudflare
bunx payload-backups init cloudflare --name payload-backups-secondary --dir workers/payload-backups-secondary
```

- `--name` sets the Worker name. Default: `payload-backups`.
- `--dir` sets the target directory, relative to the application root or absolute inside it.
  Default: `workers/payload-backups`. Without `--dir`, the default directory is used even with a
  custom `--name`.
- `--overwrite` updates generated files that are unchanged since the previous generation. It
  asks for confirmation unless `--yes` is passed.
- `--target-dir` is accepted as an alias of `--dir`.

### Naming rules

A Worker name uses lowercase letters, digits and hyphens. It starts with a letter, does not end with
a hyphen, and is at most 63 characters. Wrangler deploys each environment as its own Worker named
`<name>-<environment>`, so each effective name must pass the same rule. An invalid name fails with
`INVALID_WORKER_NAME` and shows the failing effective name. The generated template defines no
environments.

### Generated files

| File                            | Content                                                                                                   |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `src/index.ts`                  | Re-exports `BackupScheduler` and the default handler from `@klnap/payload-backups/cloudflare-worker`.     |
| `wrangler.jsonc`                | Worker name, SQLite Durable Object binding and migration, hourly cron, `BACKUP_DISPATCH_URL` placeholder. |
| `package.json`                  | Private package, exact `@klnap/payload-backups` version, pinned `wrangler`.                               |
| `.dev.vars.example`             | Secret name with an empty value. Mode 0600.                                                               |
| `.gitignore`                    | Ignores `node_modules/`, `.dev.vars`, `.wrangler/`.                                                       |
| `README.md`                     | Deployment steps.                                                                                         |
| `payload-backups.manifest.json` | Package version, Worker name and the SHA-256 of each generated file. Decides re-runs.                     |

No file contains a secret value.

### Re-running and customized files

- An unchanged project is a no-op and reports success.
- A directory that is not empty and has no manifest for the same Worker name is `DIRECTORY_CONFLICT`.
- A generated file edited by hand counts as customized. Without `--overwrite`, customized files
  cause `DIRECTORY_CONFLICT`. With `--overwrite`, customized files are reported and left alone; only
  files that still match the hash recorded in the manifest are replaced.

### Locks and interrupted attempts

A run holds `<parent>/.<name>.payload-backups-init.lock` while it writes. The lock contains the
process ID and a start time, and it is removed on exit. Concurrent runs for the same name are
refused with `INIT_IN_PROGRESS`. Runs for different names in sibling directories do not interfere.

A lock older than 10 minutes means an earlier run was interrupted. The command reports
`SCAFFOLD_INCOMPLETE` and never removes the lock. After confirming that no init is running, remove
the lock and any partial files in the target directory, then run the command again. On failure, the
command removes only the files and directories that the same attempt created.

## Error codes

| Code                          | Exit | Meaning                                                                                                                                              |
| ----------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DIRECTORY_CONFLICT`          | 2    | Target is not empty and not a previous initialization of this Worker, or it holds customized files and `--overwrite` is missing. Nothing is changed. |
| `WORKER_NAME_CONFLICT`        | 2    | Another directory in the same `workers/` folder already holds this Worker name.                                                                      |
| `INVALID_WORKER_NAME`         | 2    | The name or a composed environment name breaks the naming rules.                                                                                     |
| `INVALID_TARGET_PATH`         | 2    | Target is outside the application root, is the root itself, or has a symbolic link on its path, including the target.                                |
| `SCAFFOLD_INCOMPLETE`         | 2    | A stale lock shows an interrupted attempt. Not resumed automatically.                                                                                |
| `INIT_IN_PROGRESS`            | 2    | Another init of the same Worker holds a fresh lock. Retry later.                                                                                     |
| `MISSING_CONFIGURATION`       | 2    | No `payload.config.*` in the application root.                                                                                                       |
| `PERMISSION_DENIED`           | 1    | A write or directory creation failed with a permission error. Owned partial files are removed.                                                       |
| `CLOUDFLARE_ACCOUNT_MISMATCH` | 1    | Used by the deployment procedure: the logged-in account is not the expected one. Stop.                                                               |
| `WORKER_DEPLOYMENT_FAILED`    | 1    | Used by the deployment procedure: `wrangler deploy` failed. Read the Wrangler error before retrying.                                                 |

With `--json`, errors are written to stderr as `{"error": "...", "code": "..."}`.

## First deployment

Offline initialization does not prove that the Worker name is free on the account. Check before the
first deployment:

1. Install dependencies: `bun install`. For a consumer deployment, the `@klnap/payload-backups` version in
   `package.json` must be published on npm. Disposable live verification can install the locally packed tarball in the
   generated Worker project instead; no npm publication is needed.
2. Log in: `bunx wrangler login`.
3. Confirm the account: `bunx wrangler whoami`. If it is not the expected account, stop with
   `CLOUDFLARE_ACCOUNT_MISMATCH` and log in to the correct account.
4. Check for an existing remote Worker: `bunx wrangler deployments list --name <name>`.
   - Any listed deployment means the name is in use. Stop unless you created that Worker. Never
     adopt or overwrite a Worker you did not create; choose another name.
   - If the command fails, read the error. Do not assume the name is free.
5. Set the shared secret: `bunx wrangler secret put BACKUP_SCHEDULER_SECRET`. Use at least 32
   random bytes and the same value as `backups({ scheduler: { secret }, scheduleSource: "cloudflare-worker" })`
   in the Payload config. Do not also set Payload's `schedule`.
6. Set `BACKUP_DISPATCH_URL` in `wrangler.jsonc` to the Payload dispatch endpoint (see below).
7. Deploy: `bunx wrangler deploy`. If it fails, stop with `WORKER_DEPLOYMENT_FAILED` and read the
   Wrangler output.

### Dispatch endpoint

The Worker sends each scheduled occurrence to this URL with a signed `POST`:

```
https://<payload-host>/api/payload-backups/dispatch
```

Replace `<payload-host>` with the public origin of the Payload application. The path uses Payload's
default `/api` prefix; if the Payload config sets `routes.api`, use that prefix instead.

The endpoint exists only when the Payload config passes `scheduler: { secret }` to `backups()`. It
answers `401` to unsigned requests and to signatures outside the 300-second window, `202` when it
queues the occurrence, and `200` with `"duplicate": true` for an occurrence it already queued. Each
occurrence key is `<namespace>@<scheduledFor>`, and the job runs through the same occurrence claim
as every other backup. The Worker treats `202` and `200` as success.

### Occurrence semantics

Each scheduled occurrence has one key. Its markers live under `<namespace>/occurrences/`:

| Scenario                                                 | Outcome                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------ |
| First delivery                                           | Runs; one snapshot is committed; done marker written.              |
| Repeat delivery after completion (lost response)         | Skipped as `occurrence-already-handled`; no second snapshot.       |
| Repeat delivery while the first run is in progress       | Skipped as `occurrence-in-progress` (claim younger than 6 hours).  |
| Two processes retry at once                              | Exactly one run claims; the other is skipped.                      |
| Failure after the claim                                  | Failed marker written; the job fails; a re-run throws.             |
| Successful retry after a failed attempt                  | Throws `not retried automatically`; it never reports success.      |
| Process killed after the claim, claim older than 6 hours | Throws `interrupted before it recorded completion`; never skipped. |

Register the Worker schedule through `cloudflareBackupScheduler(...).syncSchedule({ cron, namespace })`.
Do not configure a Payload cron at the same time. If GitHub Actions owns the schedule, use
`scheduleSource: "github-actions"` with the GitHub executor and do not configure this Worker scheduler.

A failed or interrupted occurrence is not retried automatically. The dispatch endpoint answers `200`
for a repeat of any occurrence it already queued, so the Worker stops. Later occurrences and manual
backups use new keys and are not blocked. To recover: inspect the failure in the Payload job log and
`payload-backups doctor --namespace <ns> --storage-dir <dir>`, then take a new snapshot with
`payload-backups create`. The leftover occurrence marker is inert and needs no command.

The check in step 4 is not atomic against concurrent deployments. Another deployment can create the
same name after the check and before step 7.

### Live disposable verification (2026-11-29)

The Worker was generated from the local scaffold, installed from the local package tarball, and deployed with
Wrangler 4.168.0. A dedicated shared secret authenticated `/sync`, `/health`, and the Payload dispatch. The local
Payload test fixture used a fresh database on the existing local PostgreSQL instance and an isolated R2 namespace.
A temporary [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) exposed a
local gateway restricted to `POST /api/payload-backups/dispatch`; other paths returned 404 and unsigned dispatches
returned 401.

The Durable Object alarm dispatched one occurrence. The gateway forwarded Payload's first 202 response but returned
503 to the Worker to simulate a lost response. The alarm retried the same occurrence; Payload returned 200 as a
duplicate, and Worker health recovered to `healthy`. The fixture job runner created one snapshot. Its archive and
manifest integrity verified, with one queued marker and one completion marker. The Worker and Durable Object
namespace, tunnel, disposable database, and R2 namespace were removed after the check. No npm publication or production
resource was used.
