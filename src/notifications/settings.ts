import { INCIDENT_TYPES, type IncidentType } from "./state.js";

/** Events emitted by the Payload server integration. */
export const NOTIFICATION_EVENTS = [
  ...INCIDENT_TYPES,
  "service-recovered",
  "backup-completed",
] as const;

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

export type BackupNotificationsOptions = {
  recipients?: string[];
  events?: Partial<Record<NotificationEvent, boolean>>;
};

export type BackupSettings = {
  recipients: string[];
  events: Record<NotificationEvent, boolean>;
};

const DEFAULT_EVENTS: Record<NotificationEvent, boolean> = {
  ...(Object.fromEntries(INCIDENT_TYPES.map((type) => [type, true])) as Record<
    IncidentType,
    boolean
  >),
  "service-recovered": true,
  "backup-completed": false,
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Validates server-owned notification configuration and fills event defaults. */
export const parseBackupSettings = (input: unknown): BackupSettings => {
  if (input === undefined) input = {};
  if (!isRecord(input)) throw new TypeError("payload-backups: notifications must be an object.");
  for (const key of Object.keys(input)) {
    if (key !== "recipients" && key !== "events") {
      throw new TypeError(`payload-backups: unknown notifications option "${key}".`);
    }
  }

  const recipients = input.recipients ?? [];
  if (
    !Array.isArray(recipients) ||
    recipients.length > 20 ||
    recipients.some((email) => typeof email !== "string" || !EMAIL.test(email))
  ) {
    throw new TypeError(
      "payload-backups: notifications.recipients must contain at most 20 email addresses.",
    );
  }

  const events = { ...DEFAULT_EVENTS };
  if (input.events !== undefined) {
    if (!isRecord(input.events)) {
      throw new TypeError("payload-backups: notifications.events must be an object.");
    }
    for (const [event, value] of Object.entries(input.events)) {
      if (!(NOTIFICATION_EVENTS as readonly string[]).includes(event)) {
        throw new TypeError(`payload-backups: unknown notification event "${event}".`);
      }
      if (typeof value !== "boolean") {
        throw new TypeError(
          `payload-backups: notification event "${event}" must be true or false.`,
        );
      }
      events[event as NotificationEvent] = value;
    }
  }

  return { recipients: [...recipients] as string[], events };
};
