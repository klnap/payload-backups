/**
 * Incident deduplication for backup notifications. Pure: no I/O and no clock reads. Callers pass
 * the instant of every observation, so the same sequence always produces the same emails.
 *
 * One incident per event type and namespace. The first failure opens the incident and sends one
 * email. Further failures while it stays open send nothing, except one reminder per 24 hours. A
 * recovery closes the incident and sends one recovery email.
 *
 * Reminders are sent only when a failure is observed. A caller that needs reminders for a silent
 * incident must observe it periodically, for example on each doctor or scheduler run.
 */

export const INCIDENT_TYPES = [
  "backup-failed",
  "verification-failed",
  "capacity-exceeded",
  "capacity-warning",
  "overdue-backup",
  "cleanup-failed",
  "retention-degraded",
  "scheduler-degraded",
] as const;

export type IncidentType = (typeof INCIDENT_TYPES)[number];

export const REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type IncidentState = {
  open: boolean;
  /** Instant of the last email sent for the open incident. Null when closed. */
  lastSentAt: number | null;
};

export type IncidentAction = "open" | "reminder" | "recovery";

export type IncidentTransition = {
  state: IncidentState;
  action?: IncidentAction;
};

const CLOSED: IncidentState = { open: false, lastSentAt: null };

/** A failure was observed at `at`. Sends "open" on the first one, then at most one reminder per day. */
export const observeFailure = (
  previous: IncidentState | undefined,
  at: number,
): IncidentTransition => {
  const state = previous ?? CLOSED;
  if (!state.open || state.lastSentAt === null) {
    return { state: { open: true, lastSentAt: at }, action: "open" };
  }
  if (at - state.lastSentAt >= REMINDER_INTERVAL_MS) {
    return { state: { open: true, lastSentAt: at }, action: "reminder" };
  }
  return { state };
};

/** The incident resolved at `at`. Sends "recovery" once, and only if the incident was open. */
export const observeRecovery = (
  previous: IncidentState | undefined,
  _at: number,
): IncidentTransition => {
  const state = previous ?? CLOSED;
  if (!state.open) return { state: CLOSED };
  return { state: CLOSED, action: "recovery" };
};

/** Manual test emails: at most one per namespace every 10 minutes. */
export const TEST_EMAIL_INTERVAL_MS = 10 * 60 * 1000;

export const canSendTestEmail = (lastSentAt: number | undefined, now: number): boolean =>
  lastSentAt === undefined || now - lastSentAt >= TEST_EMAIL_INTERVAL_MS;
