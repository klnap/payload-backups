---
"@klnap/payload-backups": minor
---

Move namespace configuration from root backup options into storage adapters, add configurable calendar retention, and expose native Local and GitHub Actions trigger providers. Persist one normalized retention policy and revision per namespace, with explicit adoption for existing namespaces and fail-closed behavior for mismatched runners. Version coordination writes so published 0.2.0 runners cannot mutate an adopted namespace. Preserve snapshot keys, manifests, pins, and restore safeguards.
