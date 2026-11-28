---
"@klnap/payload-backups": minor
---

Cloudflare scheduler: the Payload route `/api/payload-backups/dispatch` accepts signed dispatches from the Cloudflare Worker when `backups({ scheduler: { secret } })` is set. It answers `202` when it queues an occurrence, `200` with `"duplicate": true` for an occurrence it already queued, and `401` for unsigned requests or signatures outside the 300-second window.
