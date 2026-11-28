import type { GlobalConfig } from "payload";
import type { BackupAccessFunction } from "../plugin/options.js";
import { type IncidentState, INCIDENT_TYPES, type IncidentType } from "./state.js";

export const BACKUP_SETTINGS_SLUG = "backup-settings";

/** Events that the operator can enable. `backup-completed` is off by default. */
export const NOTIFICATION_EVENTS = [
  ...INCIDENT_TYPES,
  "service-recovered",
  "backup-completed",
] as const;

export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/** Payload field names cannot contain hyphens, so each event maps to a camelCase checkbox. */
export const eventFieldName = (event: NotificationEvent): string =>
  event.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());

const MAX_RECIPIENTS = 20;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Server-owned dedup state. Kept in the global so incidents survive process restarts. */
export type DedupState = {
  /** Keyed by `<namespace>:<incident type>`. */
  incidents: Record<string, IncidentState>;
  /** Keyed by namespace: instant of the last test email. */
  testEmailAt: Record<string, number>;
};

export type BackupSettings = {
  recipients: string[];
  events: Record<NotificationEvent, boolean>;
  dedup: DedupState;
};

const DEFAULT_EVENTS: Record<NotificationEvent, boolean> = {
  ...(Object.fromEntries(INCIDENT_TYPES.map((type) => [type, true])) as Record<
    IncidentType,
    boolean
  >),
  "service-recovered": true,
  "backup-completed": false,
};

const EMPTY_DEDUP: DedupState = { incidents: {}, testEmailAt: {} };

const invalid = (message: string): never => {
  throw new Error(`payload-backups: backup-settings ${message}`);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Validates the stored global and fills defaults. Throws on any unexpected shape, so corrupt
 * settings stop notifications instead of sending to unintended addresses.
 */
export const parseBackupSettings = (input: unknown): BackupSettings => {
  const data = isRecord(input) ? input : {};
  const recipients = data.recipients ?? [];
  if (!Array.isArray(recipients) || recipients.length > MAX_RECIPIENTS) {
    invalid(`recipients must be a list of at most ${MAX_RECIPIENTS} addresses.`);
  }
  for (const row of recipients as unknown[]) {
    const email = isRecord(row) ? row.email : undefined;
    if (typeof email !== "string" || !EMAIL.test(email)) {
      invalid("recipients contain an invalid email address.");
    }
  }
  const events = { ...DEFAULT_EVENTS };
  if (data.events !== undefined) {
    if (!isRecord(data.events)) invalid("events must be an object.");
    for (const event of NOTIFICATION_EVENTS) {
      const value = (data.events as Record<string, unknown>)[eventFieldName(event)];
      if (typeof value === "boolean") events[event] = value;
      else if (value !== undefined) invalid(`event ${event} must be true or false.`);
    }
  }
  const dedup = isRecord(data.dedup) ? (data.dedup as Partial<DedupState>) : {};
  return {
    recipients: (recipients as { email: string }[]).map((row) => row.email),
    events,
    dedup: {
      incidents: isRecord(dedup.incidents) ? { ...dedup.incidents } : { ...EMPTY_DEDUP.incidents },
      testEmailAt: isRecord(dedup.testEmailAt)
        ? { ...dedup.testEmailAt }
        : { ...EMPTY_DEDUP.testEmailAt },
    },
  };
};

/**
 * Payload global holding recipients and enabled events. Reading and updating require
 * `access.manage`. Dedup state is hidden from the Admin and never readable through the API.
 */
export const backupSettingsGlobal = (manage: BackupAccessFunction): GlobalConfig => ({
  slug: BACKUP_SETTINGS_SLUG,
  access: {
    read: manage,
    update: manage,
  },
  fields: [
    {
      name: "recipients",
      type: "array",
      maxRows: MAX_RECIPIENTS,
      fields: [{ name: "email", type: "email", required: true }],
    },
    {
      name: "events",
      type: "group",
      fields: NOTIFICATION_EVENTS.map((event) => ({
        name: eventFieldName(event),
        type: "checkbox" as const,
        defaultValue: DEFAULT_EVENTS[event],
      })),
    },
    {
      name: "dedup",
      type: "json",
      admin: { hidden: true },
      access: { read: () => false, update: () => false },
    },
  ],
});
