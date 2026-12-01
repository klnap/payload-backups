---
"@klnap/payload-backups": minor
---

Protect snapshots from concurrent prune, capacity reduction and delete during restores, including between independent processes. Restore runners need conditional write access to coordination state. A hold survives a process crash and can be released with the documented operator command.
