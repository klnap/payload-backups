import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Forbidden, type Payload, type PayloadRequest } from "payload";
import { BackupStorageError, type BackupStorageAdapter, assertNamespace } from "../core/storage.js";
import type { BackupAccessFunction } from "../plugin/options.js";
import {
  BACKUP_SETTINGS_SLUG,
  type BackupSettings,
  type NotificationEvent,
  parseBackupSettings,
} from "./settings.js";
import {
  canSendTestEmail,
  type IncidentRecord,
  type IncidentType,
  observeFailure,
  observeRecovery,
  PENDING_RETRY_MS,
  type PendingAction,
  settle,
} from "./state.js";

/**
 * Runs notification calls one at a time per namespace inside this process. Cross-process dedup does not
 * depend on it: incident records are created with a no-overwrite put, so only one process can record
 * each transition. The user-facing notification behavior is summarized in the deployment guide.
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

/** Incident records are versioned like coordination state: version N+1 is created only if absent. */
const MAX_RECORD_ATTEMPTS = 64;
const READ_ATTEMPTS = 3;
const RETAINED_RECORDS = 3;
const recordPrefix = (namespace: string, type: IncidentType) =>
  `${namespace}/notifications/${type}/`;
const recordKey = (namespace: string, type: IncidentType, version: number) =>
  `${recordPrefix(namespace, type)}${String(version).padStart(12, "0")}.json`;
/** Version of a record key under `prefix`, or undefined for any other object. */
const versionOf = (prefix: string, key: string): number | undefined => {
  const match = /^(\d{12})\.json$/.exec(key.slice(prefix.length));
  return key.startsWith(prefix) && match ? Number(match[1]) : undefined;
};
const EMPTY_RECORD: IncidentRecord = { open: false, lastSentAt: null, pending: null };

const parseRecord = (text: string): IncidentRecord => {
  const value = JSON.parse(text) as Partial<IncidentRecord>;
  if (
    typeof value.open !== "boolean" ||
    !(value.lastSentAt === null || typeof value.lastSentAt === "number")
  ) {
    throw new Error("Malformed incident record.");
  }
  return { open: value.open, lastSentAt: value.lastSentAt, pending: value.pending ?? null };
};

const loadRecord = async (
  storage: BackupStorageAdapter,
  namespace: string,
  type: IncidentType,
  version: number,
): Promise<IncidentRecord> => {
  const dir = await mkdtemp(join(tmpdir(), "pb-incident-"));
  try {
    const file = join(dir, "record.json");
    await storage.get(recordKey(namespace, type, version), file);
    return parseRecord(await readFile(file, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Reads the highest version. A version pruned between listing and fetch is retried. */
const readRecord = async (
  storage: BackupStorageAdapter,
  namespace: string,
  type: IncidentType,
): Promise<{ version: number; record: IncidentRecord }> => {
  assertNamespace(namespace);
  const prefix = recordPrefix(namespace, type);
  let lastError: unknown;
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    try {
      let latest = 0;
      for await (const object of storage.list(prefix)) {
        latest = Math.max(latest, versionOf(prefix, object.key) ?? 0);
      }
      if (latest === 0) return { version: 0, record: EMPTY_RECORD };
      return { version: latest, record: await loadRecord(storage, namespace, type, latest) };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};

/**
 * Creates one record version. Returns false when that version already exists, which means another
 * process recorded a transition first. Old versions are pruned best effort.
 */
const createRecord = async (
  storage: BackupStorageAdapter,
  namespace: string,
  type: IncidentType,
  version: number,
  record: IncidentRecord,
): Promise<boolean> => {
  const dir = await mkdtemp(join(tmpdir(), "pb-incident-"));
  try {
    const file = join(dir, "record.json");
    await writeFile(file, `${JSON.stringify(record)}\n`);
    await storage.put(recordKey(namespace, type, version), file, { overwrite: false });
  } catch (error) {
    if (error instanceof BackupStorageError && error.code === "exists") return false;
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  try {
    const prefix = recordPrefix(namespace, type);
    for await (const object of storage.list(prefix)) {
      const old = versionOf(prefix, object.key);
      if (old !== undefined && old <= version - RETAINED_RECORDS) await storage.delete(object.key);
    }
  } catch {
    // Retried by the next successful create.
  }
  return true;
};

/** Sends the email for a recorded action. Called only after the action is recorded. */
const sendPending = async (
  payload: Payload,
  namespace: string,
  type: IncidentType,
  pending: PendingAction,
): Promise<void> => {
  const settings = await readSettings(payload);
  if (pending.action === "recovery") {
    await deliver(
      payload,
      settings,
      "service-recovered",
      compose(
        namespace,
        `${TITLES["service-recovered"]}: ${TITLES[type]}`,
        pending.detail,
        pending.at,
      ),
    );
    return;
  }
  const title = pending.action === "reminder" ? `${TITLES[type]} (still open)` : TITLES[type];
  await deliver(payload, settings, type, compose(namespace, title, pending.detail, pending.at));
};

/**
 * Attempts the pending email, then records it as settled. `version` is the pending record's version.
 * A crash before the settle record leaves the pending action, and the next observation retries it.
 */
const sendAndSettle = async (
  payload: Payload,
  storage: BackupStorageAdapter,
  namespace: string,
  type: IncidentType,
  version: number,
  pending: PendingAction,
): Promise<void> => {
  await sendPending(payload, namespace, type, pending);
  await createRecord(storage, namespace, type, version + 1, {
    ...settle(pending),
    pending: null,
  });
};

const transition = async (
  payload: Payload,
  storage: BackupStorageAdapter,
  namespace: string,
  type: IncidentType,
  at: number,
  detail: string,
  failed: boolean,
): Promise<void> => {
  for (let attempt = 0; attempt < MAX_RECORD_ATTEMPTS; attempt++) {
    const { version, record } = await readRecord(storage, namespace, type);
    if (record.pending) {
      // A recent pending action belongs to a live holder. A stale one is retried here.
      if (at - record.pending.at < PENDING_RETRY_MS) return;
      await sendAndSettle(payload, storage, namespace, type, version, record.pending);
      return;
    }
    const next = failed ? observeFailure(record, at) : observeRecovery(record, at);
    if (next.action === undefined) return;
    const pending: PendingAction = { action: next.action, at, detail };
    if (await createRecord(storage, namespace, type, version + 1, { ...record, pending })) {
      await sendAndSettle(payload, storage, namespace, type, version + 1, pending);
      return;
    }
  }
  throw new Error(`payload-backups: incident state contention for ${namespace}:${type}.`);
};

/**
 * Reports that an incident is occurring now. Opens it, or reminds once a day while it stays open.
 * Writes nothing to storage that fails the coordination gate: an unsafe adapter records no incident.
 */
export const reportIncident = (
  payload: Payload,
  storage: BackupStorageAdapter,
  namespace: string,
  type: IncidentType,
  detail: string,
  at: number = Date.now(),
): Promise<void> =>
  storage.coordinationSafe !== true
    ? Promise.resolve()
    : serialize(namespace, () =>
        safely(payload, namespace, type, () =>
          transition(payload, storage, namespace, type, at, detail, true),
        ),
      );

/** Reports that an incident has resolved. Sends one recovery email, and only if it was open. */
export const resolveIncident = (
  payload: Payload,
  storage: BackupStorageAdapter,
  namespace: string,
  type: IncidentType,
  detail: string,
  at: number = Date.now(),
): Promise<void> =>
  storage.coordinationSafe !== true
    ? Promise.resolve()
    : serialize(namespace, () =>
        safely(payload, namespace, type, () =>
          transition(payload, storage, namespace, type, at, detail, false),
        ),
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
