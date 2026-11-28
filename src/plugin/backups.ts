import type { Config, Plugin, TaskConfig } from "payload";
import {
  BACKUP_QUEUE,
  BACKUP_TASK_SLUG,
  type BackupsPluginOptions,
  resolveBackupsOptions,
} from "./options.js";
import { backupEndpoints } from "../admin/endpoints.js";
import { BACKUPS_NAV_LINK, BACKUPS_VIEW, BACKUPS_VIEW_KEY } from "../admin/constants.js";
import { backupSettingsGlobal, BACKUP_SETTINGS_SLUG } from "../notifications/settings.js";
import { CUSTOM_KEY, runBackupReported } from "./operations.js";

/**
 * Payload plugin that backs up the Postgres database behind the initialized adapter. It adds one
 * task on the `payload-backups` queue and, when `schedule` is set, a cron that queues it.
 */
export const backups = (options: BackupsPluginOptions): Plugin => {
  return (config: Config): Config => {
    if (options.enabled === false) return config;

    const resolved = resolveBackupsOptions(options, config);
    const existing = config.jobs?.tasks ?? [];
    if (existing.some((task) => task.slug === BACKUP_TASK_SLUG)) {
      throw new Error(
        `payload-backups: a task named "${BACKUP_TASK_SLUG}" already exists. Rename the host task.`,
      );
    }

    const task: TaskConfig = {
      slug: BACKUP_TASK_SLUG,
      label: "Payload backup",
      handler: async ({ input, job, req }) => {
        const occurrenceKey = (input as { occurrenceKey?: unknown }).occurrenceKey;
        if (typeof occurrenceKey !== "string" || occurrenceKey.length === 0) {
          throw new Error(`payload-backups: job ${job.id} has no occurrenceKey in its input.`);
        }
        const result = await runBackupReported(req.payload, {
          ...resolved,
          occurrenceKey,
        });
        return { output: result };
      },
      ...(resolved.schedule && {
        schedule: [
          {
            cron: resolved.schedule.cron,
            queue: BACKUP_QUEUE,
            hooks: {
              // Keeps Payload's default constraints and gives each scheduled slot a stable occurrence key.
              beforeSchedule: async (args) => {
                const decision = await args.defaultBeforeSchedule({ ...args });
                const slot = args.queueable.waitUntil;
                if (!slot) return { shouldSchedule: false };
                return {
                  ...decision,
                  input: { occurrenceKey: `schedule:${slot.toISOString()}`, trigger: "schedule" },
                };
              },
            },
          },
        ],
      }),
    };

    if (config.globals?.some((global) => global.slug === BACKUP_SETTINGS_SLUG)) {
      throw new Error(
        `payload-backups: a global named "${BACKUP_SETTINGS_SLUG}" already exists. Rename the host global.`,
      );
    }
    if (config.admin?.components?.views?.[BACKUPS_VIEW_KEY]) {
      throw new Error(
        `payload-backups: an admin view named "${BACKUPS_VIEW_KEY}" already exists. Rename the host view.`,
      );
    }
    // Without a manage function, the settings global denies every read and update.
    const manage = resolved.access.manage ?? (() => false);
    const components = config.admin?.components;

    return {
      ...config,
      admin: {
        ...config.admin,
        components: {
          ...components,
          afterNavLinks: [...(components?.afterNavLinks ?? []), BACKUPS_NAV_LINK],
          views: {
            ...components?.views,
            [BACKUPS_VIEW_KEY]: {
              Component: BACKUPS_VIEW,
              path: "/backups",
              meta: { title: "Backups" },
            },
          },
        },
      },
      custom: { ...config.custom, [CUSTOM_KEY]: resolved },
      endpoints: [...(config.endpoints ?? []), ...backupEndpoints()],
      globals: [...(config.globals ?? []), backupSettingsGlobal(manage)],
      jobs: { ...config.jobs, tasks: [...existing, task] },
    };
  };
};
