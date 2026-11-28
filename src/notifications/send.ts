import { Forbidden, type Payload, type PayloadRequest } from "payload";
import type { BackupAccessFunction } from "../plugin/options.js";
import {
  BACKUP_SETTINGS_SLUG,
  type BackupSettings,
  type NotificationEvent,
  parseBackupSettings,
} from "./settings.js";
import { canSendTestEmail, type IncidentType, observeFailure, observeRecovery } from "./state.js";

/**
 * Runs notification state changes one at a time per namespace inside this process, so concurrent
 * requests (Admin polling in several tabs, parallel job runs) cannot interleave read-modify-write of the
 * dedup state. Cross-process serialization is not provided: see docs/requirements-evidence.md.
 */
const chains = new Map<string, Promise<unknown>>();
const serialize = <T>(key: string, work: () => Promise<T>): Promise<T> => {
  const previous = chains.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  chains.set(
    key,
    next.catch(() => undefined),
  );
  return next;
};

const TITLES: Record<NotificationEvent, string> = {
  "backup-failed": "Backup failed",
  "verification-failed": "Backup verification failed",
  "capacity-exceeded": "Backup capacity exceeded",
  "capacity-warning": "Backup capacity warning (80%)",
  "overdue-backup": "Backup overdue",
  "cleanup-failed": "Backup cleanup failed",
  "retention-degraded": "Backup retention degraded",
  "scheduler-degraded": "Backup scheduler degraded",
  "service-recovered": "Backup service recovered",
  "backup-completed": "Backup completed",
};

type Message = { subject: string; text: string; html: string };

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Plain body with no recipients, connection strings, or secrets. `detail` must be free of them. */
const compose = (namespace: string, title: string, detail: string, at: number): Message => {
  const when = new Date(at).toISOString();
  const text = [`${title}`, `Namespace: ${namespace}`, `Time: ${when}`, "", detail, ""].join("\n");
  return {
    subject: `[payload-backups] ${title} (${namespace})`,
    text,
    html: `<p>${escapeHtml(title)}</p><p>Namespace: ${escapeHtml(namespace)}<br>Time: ${when}</p><p>${escapeHtml(detail)}</p>`,
  };
};

const readSettings = async (payload: Payload): Promise<BackupSettings> =>
  parseBackupSettings(
    await payload.findGlobal({ slug: BACKUP_SETTINGS_SLUG as never, overrideAccess: true }),
  );

const saveDedup = (payload: Payload, dedup: BackupSettings["dedup"]) =>
  payload.updateGlobal({
    slug: BACKUP_SETTINGS_SLUG as never,
    overrideAccess: true,
    data: { dedup } as never,
  });

/**
 * Sends one email to every recipient when the event is enabled. Delivery is attempted after the
 * dedup state is saved, so a failed send cannot cause a repeat on the next observation.
 */
const deliver = async (
  payload: Payload,
  settings: BackupSettings,
  event: NotificationEvent,
  message: Message,
): Promise<void> => {
  if (!settings.events[event] || settings.recipients.length === 0) return;
  await payload.sendEmail({ to: settings.recipients, ...message });
};

/**
 * Never throws: a notification problem must not fail a committed backup. The log entry carries
 * the namespace, event, and error name only.
 */
const safely = async (
  payload: Payload,
  namespace: string,
  event: NotificationEvent,
  work: () => Promise<void>,
): Promise<void> => {
  try {
    await work();
  } catch (error) {
    payload.logger.error({
      msg: "payload-backups notification failed",
      namespace,
      event,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
};

const transition = async (
  payload: Payload,
  namespace: string,
  type: IncidentType,
  at: number,
  detail: string,
  failed: boolean,
): Promise<void> => {
  const settings = await readSettings(payload);
  const key = `${namespace}:${type}`;
  const previous = settings.dedup.incidents[key];
  const next = failed ? observeFailure(previous, at) : observeRecovery(previous, at);
  if (next.action === undefined) return; // no transition: nothing to store or send
  await saveDedup(payload, {
    ...settings.dedup,
    incidents: { ...settings.dedup.incidents, [key]: next.state },
  });
  if (next.action === "open" || next.action === "reminder") {
    const title = next.action === "reminder" ? `${TITLES[type]} (still open)` : TITLES[type];
    await deliver(payload, settings, type, compose(namespace, title, detail, at));
  } else if (next.action === "recovery") {
    await deliver(
      payload,
      settings,
      "service-recovered",
      compose(namespace, `${TITLES["service-recovered"]}: ${TITLES[type]}`, detail, at),
    );
  }
};

/** Reports that an incident is occurring now. Opens it, or reminds once a day while it stays open. */
export const reportIncident = (
  payload: Payload,
  namespace: string,
  type: IncidentType,
  detail: string,
  at: number = Date.now(),
): Promise<void> =>
  serialize(namespace, () =>
    safely(payload, namespace, type, () => transition(payload, namespace, type, at, detail, true)),
  );

/** Reports that an incident has resolved. Sends one recovery email, and only if it was open. */
export const resolveIncident = (
  payload: Payload,
  namespace: string,
  type: IncidentType,
  detail: string,
  at: number = Date.now(),
): Promise<void> =>
  serialize(namespace, () =>
    safely(payload, namespace, type, () => transition(payload, namespace, type, at, detail, false)),
  );

/** Sends the backup-completed event when enabled. It is not an incident, so it is not deduplicated. */
export const notifyBackupCompleted = (
  payload: Payload,
  namespace: string,
  snapshotId: string,
  at: number = Date.now(),
): Promise<void> =>
  safely(payload, namespace, "backup-completed", async () => {
    const settings = await readSettings(payload);
    await deliver(
      payload,
      settings,
      "backup-completed",
      compose(namespace, TITLES["backup-completed"], `Snapshot ${snapshotId} committed.`, at),
    );
  });

/**
 * Sends a test email to the configured recipients. Authorized by `access.manage` and limited to one
 * per namespace every 10 minutes. Unlike the other notifications, delivery errors are returned.
 */
export const sendTestEmail = async (
  payload: Payload,
  args: { req: PayloadRequest; namespace: string; manage: BackupAccessFunction; now?: number },
): Promise<{ sent: boolean; reason?: "no-recipients" | "rate-limited" }> => {
  if ((await args.manage({ req: args.req })) !== true) throw new Forbidden(args.req.t);
  const at = args.now ?? Date.now();
  return serialize(args.namespace, async () => {
    const settings = await readSettings(payload);
    if (!canSendTestEmail(settings.dedup.testEmailAt[args.namespace], at)) {
      return { sent: false, reason: "rate-limited" as const };
    }
    if (settings.recipients.length === 0) return { sent: false, reason: "no-recipients" as const };
    // Reserve the rate-limit slot before sending, so a concurrent request sees it.
    await saveDedup(payload, {
      ...settings.dedup,
      testEmailAt: { ...settings.dedup.testEmailAt, [args.namespace]: at },
    });
    await payload.sendEmail({
      to: settings.recipients,
      ...compose(
        args.namespace,
        "Backup notification test",
        "Test email from payload-backups.",
        at,
      ),
    });
    return { sent: true };
  });
};
