# Encryption of backup artifacts

Encryption is optional and off by default. When enabled, each database dump is encrypted with
[age](https://age-encryption.org/v1) before upload. The format is specified in
[C2SP age.md](https://github.com/C2SP/C2SP/blob/main/age.md). The package does not implement any
cryptography itself: it runs the reference `age` CLI, pinned to v1.3.2, and streams the file through it.

## Requirements

- Install `age` v1.3.2 on every host that creates or restores encrypted backups, and put it on `PATH`.
  The package refuses to run encryption when `age --version` does not report a v1 release.
- Tested artifact: `age-v1.3.2-linux-amd64.tar.gz`, SHA-256
  `cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10` (the digest GitHub publishes for the
  release asset). Other platforms: use the matching release asset and check its digest the same way.
- The backup runner needs only public keys. It never needs an identity (private key).

## Configuration

```ts
backups({
  storage,
  namespace: "acme/production",
  encryption: {
    recipients: [
      "age1...primary", // daily operations key
      "age1...recovery", // recovery key, its identity stored offline
    ],
  },
});
```

Recipients must be `age1...` public keys, 62 characters each. A malformed value stops the Payload config
with an error that gives the index, not the value. Omit `encryption` to keep unencrypted artifacts.

## Key generation

Generate each identity with `age-keygen`. Run it on a trusted machine, not on the backup host.

```sh
$ age-keygen -o recovery-identity.txt
Public key: age1rzatwkg64wg747u30yen9zj0q9j7s7ag4q0xuhycm4r27xkzjaps6ldjqq
```

The identity file contains `AGE-SECRET-KEY-...` and a `# public key:` comment. Only the public key goes
into `recipients`. Read the public key back from the file:

```sh
$ grep '^# public key' recovery-identity.txt
# public key: age1rzatwkg64wg747u30yen9zj0q9j7s7ag4q0xuhycm4r27xkzjaps6ldjqq
```

Each `age-keygen` run in this document was executed once; the identity files were throwaway and are not reused.

## Storing the recovery identity

- Keep the recovery identity file offline: a password manager entry, a sealed envelope, or an encrypted
  drive kept off the backup host and out of the Git repository.
- Keep it separate from the primary identity. Losing one should not expose or block the other.
- Do not put identities in environment files, CI variables, the Payload config, or logs.
- Test the restore from the stored identity at least once after every rotation.

## What encryption protects, and what it does not

Protected: the content of database dumps in object storage or on a filesystem. Someone who reads the bucket
or directory without a recipient identity cannot read the data. age authenticates every 64 KiB chunk, so a
modified artifact fails to decrypt.

Not protected:

- Provider-side encryption at rest is a separate guarantee. Encryption here does not depend on it and does
  not replace it.
- Anyone with storage write or delete credentials can delete snapshots, replace objects, or roll back the
  coordination state. Encryption does not prevent this. Limit those credentials to the backup namespace.
- Anyone holding a recipient private key can decrypt every backup encrypted to that key, including old ones.
- Metadata stays visible: snapshot IDs, timestamps, sizes, namespace, the database engine and server
  version, and the SHA-256 fingerprints of the recipient public keys.
- The plaintext dump touches local disk during a backup and during a restore. `pg_dump` and `pg_restore`
  work on files in this package's adapter layer, so the plaintext exists in a private work directory
  (mode 0700, file mode 0600) until encryption or restore finishes. It is removed in every outcome. After
  SIGKILL, the next backup or restore sweeps work directories that have not changed for six hours. Avoiding
  the plaintext file would need the adapter to stream `pg_dump` into `age`, which this design does not do.

## Key loss

If every identity for a snapshot is lost, that snapshot is unrecoverable. No maintainer, provider, or
restore tool can decrypt it. Keep at least one recovery identity offline, and keep it for as long as any
backup encrypted to it may still be kept by retention.

## Rotation

Rotation applies to future backups only.

1. Generate a new identity with `age-keygen`. Store its identity offline.
2. Add its public key to `encryption.recipients` and deploy. Keep the old public keys in the list while
   old backups are still needed for recovery.
3. Create a backup. Check that its manifest lists the new fingerprint, and restore it with the new identity
   into a scratch database.
4. Old backups are not re-encrypted. Their artifacts and manifests keep the recipients they were created
   with, so they still need the old identity. Keep old identities until retention removes every snapshot
   that they can decrypt.
5. To revoke a key for future backups, remove its public key from `recipients` and deploy. This does not
   protect backups already encrypted to it.

## Restore

The restore needs the storage location, the snapshot ID, the identity file, and an empty target database.
It does not need the source application, the source database, or a Payload instance.

```sh
$ payload-backups verify 2026-11-28T17-25-26Z_233475d1 --storage-dir ./storage --namespace acme/demo
Verified 2026-11-28T17-25-26Z_233475d1.
```

`verify` checks the stored ciphertext against the manifest's size and SHA-256. It cannot check archive
readability without an identity, so `verify` on an encrypted snapshot skips that step. Restore does the
check after decryption.

```sh
$ PAYLOAD_BACKUPS_TARGET_URL=postgres://postgres@localhost:54329/d_doc_tgt payload-backups restore 2026-11-28T17-25-26Z_233475d1 --storage-dir ./storage --namespace acme/demo --yes --confirm-target d_doc_tgt
Snapshot 2026-11-28T17-25-26Z_233475d1 is encrypted. Pass --identity <file> or --identity-env <name>. Nothing changed.
Run payload-backups --help for usage.
```

Pass the identity with `--identity <file>`, or name an environment variable that holds it with
`--identity-env <name>`. Restore into an empty database:

```sh
$ PAYLOAD_BACKUPS_TARGET_URL=postgres://postgres@localhost:54329/d_doc_tgt payload-backups restore 2026-11-28T17-25-26Z_233475d1 --storage-dir ./storage --namespace acme/demo --identity recovery-identity.txt --yes --confirm-target d_doc_tgt
Source snapshot: 2026-11-28T17-25-26Z_233475d1 (created 2026-11-28T17:25:26.302Z, 1925 bytes)
Target: localhost:54329/d_doc_tgt
Verification: passed
Target is empty: yes
Restored 2026-11-28T17-25-26Z_233475d1 into localhost:54329/d_doc_tgt.
```

With a wrong identity, the restore stops before the target is touched:

```sh
$ PAYLOAD_BACKUPS_TARGET_URL=postgres://postgres@localhost:54329/d_doc_tgt payload-backups restore 2026-11-28T17-25-26Z_233475d1 --storage-dir ./storage --namespace acme/demo --identity other-identity.txt --yes --confirm-target d_doc_tgt
payload-backups: The identity does not match any recipient of snapshot 2026-11-28T17-25-26Z_233475d1. Use a recipient or recovery identity for this snapshot.
```

Restore without `age` in the package: decrypt the artifact with the reference binary, then restore the plain
archive with `pg_restore` into the empty database.

```sh
$ age --decrypt --identity recovery-identity.txt --output recovered.dump storage/acme/demo/snapshots/2026-11-28T17-25-26Z_233475d1/database.dump
$ pg_restore --list recovered.dump | grep "TABLE DATA"
3288; 0 122766 TABLE DATA public items postgres
```

The CLI reads only filesystem storage. For Cloudflare R2, call `restoreSnapshot(ctx, id, target, { identity })`
from code that uses the R2 storage adapter.

## Limits of this version

- The CLI `create` command does not take recipients. A snapshot created with it is unencrypted even when the
  plugin runs with `encryption`. Create encrypted backups through the plugin runner.
- The CLI `verify` does not check archive readability of encrypted snapshots, as described above.
- Encrypted snapshots cannot be read by builds that predate this option. Their archive check fails, so the
  error is visible rather than silent.
