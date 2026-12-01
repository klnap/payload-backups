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

Install age v1.3.2 on Linux amd64 from the official release, and verify the archive before extracting it:

```sh
$ curl -fsSLO https://github.com/FiloSottile/age/releases/download/v1.3.2/age-v1.3.2-linux-amd64.tar.gz
$ echo "cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10  age-v1.3.2-linux-amd64.tar.gz" | sha256sum --check
age-v1.3.2-linux-amd64.tar.gz: OK
$ tar -xzf age-v1.3.2-linux-amd64.tar.gz
$ install -m 0755 age/age age/age-keygen ~/.local/bin/
$ age --version
v1.3.2
```

The archive contains `age/age`, `age/age-keygen`, and the plugins. Only `age` and `age-keygen` are needed.
Put `~/.local/bin` on `PATH`.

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

Chunk authentication detects ciphertext modification; it does not identify the backup producer. Anyone who
knows a public recipient can create a valid age-encrypted artifact. The stored SHA-256 and commit state bind an
artifact to its manifest and detect accidental corruption or mix-ups, but they are not a digital signature. A
principal able to replace both the artifact and authoritative coordination state can replace a backup. Treat
artifacts as trusted restore input only when the storage and coordination credentials are controlled by trusted
operators.

### Authenticate manifests independently of storage

Configure `manifestSigning` with an Ed25519 public key in PEM form to require a valid signature
on manifest reads. Give the backup writer the matching private key in PKCS#8 PEM form through
`manifestSigning.privateKey`. Keep it outside the storage account. For the CLI, set
`PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY` and supply `PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY` on
the backup runner only. Verification, download and restore need the public key.

```sh
umask 077
openssl genpkey -algorithm ED25519 -out manifest-private.pem
openssl pkey -in manifest-private.pem -pubout -out manifest-public.pem
```

The signature covers the snapshot ID, namespace, artifact key, size and digest as part of the
manifest. Readers configured with a trusted key reject missing or invalid signatures. Start a new
namespace when enabling signatures for an existing unsigned installation or rotating the signing
key. Keep the prior public key with its signed history. A storage administrator can still delete
snapshots or replay previously signed data.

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
- A PostgreSQL custom archive is executable database input during restore. Restore only artifacts from a
  trusted backup source, into an explicitly selected disposable or replacement database, using the documented
  empty-target safeguards.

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
Snapshot 2026-11-28T17-25-26Z_233475d1 integrity verified.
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
Integrity check passed.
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

## Packed-artifact check

This run checks encryption through the installed npm package, not the source tree. It was executed with
the commands below in a scratch directory under `$HOME/.cache/enc-e2e`. The consumer is a Payload 3.94.2
application. `tests/packed-encryption.test.ts` runs the same steps and asserts each result. The consumer
script `flow.ts` is the one defined there. It uses `backups({ storage, namespace, encryption })`, the
`queueBackup` path with `payload.jobs.run`, and `restoreSnapshot` from the package exports. The package
does not export its filesystem adapter, so the consumer defines a directory adapter that follows the
exported `BackupStorageAdapter` contract.

Build and pack:

```sh
$ export TMPDIR=$HOME/.cache/enc-e2e
$ RUN=$(mktemp -d "$TMPDIR/manual.XXXXXX")
$ bun run build
$ tsc -p tsconfig.build.json
$ bun pm pack --destination "$RUN/pack"
...
/home/klnap/.cache/enc-e2e/manual.n1QCtz/pack/klnap-payload-backups-0.1.0.tgz
Total files: 133
Shasum: 5479efcebfd5aa897e72cf047e30b93e93604412
Packed size: 190.88KB
```

The package listing is abbreviated. `bun pm pack` prints one line per file.

Install into the consumer:

```sh
$ cd "$RUN/consumer"
$ CI=1 bun add "$RUN/pack/klnap-payload-backups-0.1.0.tgz" payload@3.94.2 @payloadcms/db-postgres@3.94.2
installed @klnap/payload-backups@/home/klnap/.cache/enc-e2e/manual.n1QCtz/pack/klnap-payload-backups-0.1.0.tgz with binaries:
 - payload-backups
installed payload@3.94.2 with binaries:
 - payload
installed @payloadcms/db-postgres@3.94.2

335 packages installed [2.54s]
```

Create the identities and seed 40 rows through the consumer's Payload instance. The primary and recovery
identities both get a recipient. `outsider` is a third identity that was never a recipient:

```sh
$ age-keygen -o "$RUN/keys/primary.txt"
Public key: age1jjyswlwhk6zmeyvamsd3svlv2k2mqz2tl8tv9r8l48vxzdnxa9xsxaamqn
$ age-keygen -o "$RUN/keys/recovery.txt"
Public key: age1lh036e7uc0u3pcgzmjjs637ly9a2lck2meuyndk50nhk77sgdytq7uka7f
$ age-keygen -o "$RUN/keys/outsider.txt"
Public key: age18m5x9qddfy4s3apzxmcfh2xg037k833laucdutdc3w3le2rt7d4szh9a7r
$ bun flow.ts seed "$RUN/storage" packed/enc "$SOURCE" "$ROWS"
RESULT {"ok":true}
```

`$ROWS` is a JSON array of 40 objects `{ name: "item-001".."item-040", qty }`, with `qty = (i * 37) % 101 + 1`.
`$SOURCE` names the database `e_manual_src`.

Back up. The encrypted run gets two recipients. The plaintext control uses the same source:

```sh
$ bun flow.ts backup "$RUN/storage" packed/enc "$SOURCE" "$PRIMARY_PUB" "$RECOVERY_PUB"
RESULT {"ok":true,"snapshots":["2026-11-28T18-36-00Z_82de6e42"],"jobErrors":0}
$ bun flow.ts backup "$RUN/storage" packed/plain "$SOURCE"
RESULT {"ok":true,"snapshots":["2026-11-28T18-36-05Z_65b60fbd"],"jobErrors":0}
```

Inspect what is stored. The stored object is ciphertext. The manifest has fingerprints, and no key material:

```sh
$ head -1 "$RUN/storage/packed/enc/snapshots/2026-11-28T18-36-00Z_82de6e42/database.dump"
age-encryption.org/v1
$ head -c 5 "$RUN/storage/packed/plain/snapshots/2026-11-28T18-36-05Z_65b60fbd/database.dump"
PGDMP
$ grep -c "AGE-SECRET-KEY" "$RUN/storage/packed/enc/snapshots/2026-11-28T18-36-00Z_82de6e42/manifest.json"
0
$ printf %s "$PRIMARY_PUB" | sha256sum
ef50211a058aaf95fa2ee8b9dfbe023a2c90449cb57360cd0ab5cbb8aab43168  -
```

The manifest `encryption` block reads `"format": "age-v1"`, `"recipientCount": 2`, and the two
`recipientFingerprints`. The first fingerprint matches the `sha256sum` line above.

Verify without an identity, with the installed CLI:

```sh
$ node node_modules/.bin/payload-backups verify 2026-11-28T18-36-00Z_82de6e42 --storage-dir "$RUN/storage" --namespace packed/enc
Verified 2026-11-28T18-36-00Z_82de6e42.
```

Drop the source and restore into an empty target with the primary identity, through the installed CLI:

```sh
$ psql postgres://postgres@localhost:54329/postgres -v ON_ERROR_STOP=1 -tAX -c 'drop database "e_manual_src" with (force)'
DROP DATABASE
$ psql postgres://postgres@localhost:54329/postgres -v ON_ERROR_STOP=1 -tAX -c 'create database "e_manual_tgt"'
CREATE DATABASE
$ PAYLOAD_BACKUPS_TARGET_URL=postgres://postgres@localhost:54329/e_manual_tgt node node_modules/.bin/payload-backups restore 2026-11-28T18-36-00Z_82de6e42 --storage-dir "$RUN/storage" --namespace packed/enc --identity "$RUN/keys/primary.txt" --yes --confirm-target e_manual_tgt
Source snapshot: 2026-11-28T18-36-00Z_82de6e42 (created 2026-11-28T18:36:00.779Z, 45804 bytes)
Target: localhost:54329/e_manual_tgt
Verification: passed
Target is empty: yes
Restored 2026-11-28T18-36-00Z_82de6e42 into localhost:54329/e_manual_tgt.
```

Check the restored table. The expected values come from the 40 seeded rows, sorted by name and computed
outside the package. The restored table must match them:

```text
expected: count 40, sha256 af2872f119ff0bf37bc45a16a91eb246c14ec61dc1e33ec7d42033ca3f2cec40
restored: count 40, sha256 af2872f119ff0bf37bc45a16a91eb246c14ec61dc1e33ec7d42033ca3f2cec40
```

The checksum is the SHA-256 of the lines `name|qty`, ordered by name, joined with `\n`.

Refusals through the CLI. Each one leaves the target empty:

```sh
$ payload-backups restore 2026-11-28T18-36-00Z_82de6e42 ... --yes --confirm-target e_manual_bad   # no --identity
Snapshot 2026-11-28T18-36-00Z_82de6e42 is encrypted. Pass --identity <file> or --identity-env <name>. Nothing changed.
exit 2
$ payload-backups restore 2026-11-28T18-36-00Z_82de6e42 ... --identity "$RUN/keys/outsider.txt" --yes --confirm-target e_manual_bad
payload-backups: The identity does not match any recipient of snapshot 2026-11-28T18-36-00Z_82de6e42. Use a recipient or recovery identity for this snapshot.
exit 1
```

Unencrypted control, through the same CLI, needs no identity:

```sh
$ PAYLOAD_BACKUPS_TARGET_URL=postgres://postgres@localhost:54329/e_manual_bad node node_modules/.bin/payload-backups restore 2026-11-28T18-36-05Z_65b60fbd --storage-dir "$RUN/storage" --namespace packed/plain --yes --confirm-target e_manual_bad
Source snapshot: 2026-11-28T18-36-05Z_65b60fbd (created 2026-11-28T18:36:05.779Z, 45507 bytes)
Target: localhost:54329/e_manual_bad
Verification: passed
Target is empty: yes
Restored 2026-11-28T18-36-05Z_65b60fbd into localhost:54329/e_manual_bad.
```

The test also covers the corrupted-ciphertext refusal (`artifact-mismatch`) and the recovery identity after
the primary identity is removed. Those cases are asserted in `tests/packed-encryption.test.ts`, not in this
transcript.

## Limits of this version

- The CLI `create` command does not take recipients. A snapshot created with it is unencrypted even when the
  plugin runs with `encryption`. Create encrypted backups through the plugin runner.
- The CLI `verify` does not check archive readability of encrypted snapshots, as described above.
- Encrypted snapshots cannot be read by builds that predate this option. Their archive check fails, so the
  error is visible rather than silent.
