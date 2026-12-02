import type { Config, Endpoint, Plugin, TaskConfig } from "payload";
import { handleBackupDispatch } from "../scheduler/dispatch.js";
import { BACKUP_JOB_QUEUE } from "../scheduler/payload.js";
import { DISPATCH_PATH } from "../scheduler/protocol.js";
import { assertSecret } from "../scheduler/signing.js";
import { acceptDispatch, CUSTOM_KEY, executeBackup } from "./operations.js";
import {
  BACKUP_TASK_SLUG,
  type BackupsPluginOptions,
  type ResolvedBackupsOptions,
  resolveBackupsOptions,
} from "./options.js";

/**
 * Signed dispatch from the Cloudflare Worker. Payload mounts endpoints under `/api`, so the endpoint
 * path is DISPATCH_PATH without that prefix.
 */
const dispatchEndpoint = (secret: string, resolved: ResolvedBackupsOptions): Endpoint => ({
  path: DISPATCH_PATH.slice("/api".length),
  method: "post",
  handler: (req) =>
    // PayloadRequest is a Request at runtime; its members are typed optional, so the cast is explicit.
    handleBackupDispatch(req as Request, {
      secret,
      accept: (occurrence) => acceptDispatch(req.payload, resolved, occurrence),
    }),
});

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
        const trigger = (input as { trigger?: unknown }).trigger;
        if (typeof occurrenceKey !== "string" || occurrenceKey.length === 0) {
          throw new Error(`payload-backups: job ${job.id} has no occurrenceKey in its input.`);
        }
        const result = await executeBackup(req.payload, {
          ...resolved,
          occurrenceKey,
          trigger: trigger === "manual" ? "manual" : "schedule",
        });
        return { output: result };
      },
      ...(resolved.schedule && {
        schedule: [
          {
            cron: resolved.schedule.cron,
            queue: BACKUP_JOB_QUEUE,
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

    if (options.scheduler) assertSecret(options.scheduler.secret);

    return {
      ...config,
      custom: { ...config.custom, [CUSTOM_KEY]: resolved },
      endpoints: [
        ...(config.endpoints ?? []),
        ...(options.scheduler ? [dispatchEndpoint(options.scheduler.secret, resolved)] : []),
      ],
      jobs: { ...config.jobs, tasks: [...existing, task] },
    };
  };
};
