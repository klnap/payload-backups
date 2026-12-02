# Contributing

Check `git status` first and preserve unrelated work. Read [AGENTS.md](AGENTS.md) for repository workflow and release rules. Work on a focused branch and keep changes scoped to the issue.

Install the locked dependencies and run the quality gate before proposing code changes:

```sh
bun install --frozen-lockfile
bun run check
```

The full check requires `age`, `age-keygen`, `pg_dump`, `pg_restore`, `psql`, and `PAYLOAD_BACKUPS_TEST_POSTGRES_URL`. Live provider checks require their own disposable infrastructure and credentials; report skipped or blocked checks accurately. Documentation-only changes should validate links, anchors, examples, formatting, and npm-facing README navigation as relevant.

Consumer-visible behavior changes normally need a Changeset (`bun run changeset`); repository-only documentation changes do not. Do not change versions or publish outside the reviewed release process.

Before a release, remove or update any unreleased-candidate version warnings in README, migration guidance, and the changelog. Inspect the packed documentation against the version being released.

## Release recovery

If publication has an ambiguous result, check the npm version, dist-tag, provenance, Git tag, GitHub Release, and changelog before retrying. Never publish a duplicate version or move an existing tag. Follow the authorized release workflow in [AGENTS.md](AGENTS.md#changesets-and-publication).
