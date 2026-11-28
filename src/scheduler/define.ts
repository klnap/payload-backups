import type { BackupSchedulerAdapter } from "../core/scheduler.js";

const KINDS: readonly BackupSchedulerAdapter["kind"][] = ["payload-jobs", "cloudflare", "custom"];

/** Validates a custom scheduler adapter and returns it unchanged. Typing is structural. */
export const defineBackupScheduler = <T extends BackupSchedulerAdapter>(adapter: T): T => {
  if (typeof adapter !== "object" || adapter === null) {
    throw new TypeError("defineBackupScheduler expects an adapter object.");
  }
  if (typeof adapter.name !== "string" || adapter.name.trim() === "") {
    throw new TypeError("Backup scheduler name must be a non-empty string.");
  }
  if (!KINDS.includes(adapter.kind)) {
    throw new TypeError(`Backup scheduler kind must be one of: ${KINDS.join(", ")}.`);
  }
  if (typeof adapter.syncSchedule !== "function") {
    throw new TypeError("Backup scheduler syncSchedule must be a function.");
  }
  if (typeof adapter.health !== "function") {
    throw new TypeError("Backup scheduler health must be a function.");
  }
  return adapter;
};
