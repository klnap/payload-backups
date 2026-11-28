import type { BackupSchedulerAdapter } from "../core/scheduler.js";
import { assertNamespace } from "../core/storage.js";
import { parseCron } from "./cron.js";

/** Dedicated Payload queue for backup jobs. The Payload jobs autorun must process this queue. */
export const BACKUP_JOB_QUEUE = "payload-backups";

/**
 * Native Payload schedule entries for the backup task. Put the result in the task's `schedule`
 * option so the UTC cron in `backups({schedule})` is the only schedule source.
 */
export const payloadBackupSchedule = (cron: string): { cron: string; queue: string }[] => {
  parseCron(cron);
  return [{ cron, queue: BACKUP_JOB_QUEUE }];
};

/**
 * Payload-native scheduler. Its schedule is declared in the Payload config at build time, so
 * `syncSchedule` only validates the input and cannot register anything at runtime. `health` reports
 * `unknown` because this adapter cannot observe the Payload schedule.
 */
export const payloadBackupScheduler = (): BackupSchedulerAdapter => ({
  name: "payload-jobs",
  kind: "payload-jobs",
  async syncSchedule(spec) {
    parseCron(spec.cron);
    assertNamespace(spec.namespace);
  },
  async health() {
    return { status: "unknown" };
  },
});
