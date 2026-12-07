---
"@klnap/payload-backups": patch
---

Stop deleting the work directory of a running operation. Cleanup no longer treats directory age as proof that its owner is gone: work directories now record the owning PID namespace and process, and only a directory from the same PID namespace whose owner process no longer exists and that has had no heartbeat for six hours is reclaimed. Directories without a recorded owner, including those left by earlier versions, and directories from other PID namespaces are kept. The README documents the temporary-directory isolation that mixed-version runners and separate containers need.
