/**
 * Pure scheduling state machine behind the Durable Object. It decides which occurrence to dispatch,
 * when the next alarm fires, and what health reports. It performs no I/O, so the Durable Object
 * only persists the returned state and calls the dispatch endpoint.
 */

import { nextCronOccurrence, parseCron } from "../scheduler/cron.js";
import {
  type OccurrenceDispatch,
  MAX_DISPATCH_ATTEMPTS,
  occurrenceKey,
  retryDelayMs,
} from "../scheduler/protocol.js";

/** Upper bound on occurrences counted in one wake, so a very long outage stays bounded. */
export const MAX_OCCURRENCE_SCAN = 1_000_000;

export type Schedule = { cron: string; namespace: string };

export type PendingOccurrence = {
  key: string;
  namespace: string;
  scheduledFor: number;
  attempts: number;
  nextAttemptAt: number;
};

export type SchedulerState = {
  schedule?: Schedule;
  /** Instant of the last occurrence taken for dispatch. Registration time before the first one. */
  cursor: number;
  pending?: PendingOccurrence;
  lastDispatchAt?: number;
  lastError?: { category: string; at: number; abandoned?: boolean };
  skippedCount: number;
};

export type DispatchResult = { ok: true } | { ok: false; category: string };

export type PlannedAlarm = { at: number; kind: "retry" | "schedule" };

export type AlarmRepair = { action: "none" } | { action: "set"; at: number } | { action: "delete" };

export type HealthReport = {
  status: "healthy" | "degraded" | "unavailable" | "unknown";
  lastDispatchAt?: string;
  lastError?: { category: string; at: string };
  nextRunAt?: string;
  skippedCount: number;
  retry?: { attempts: number; nextAttemptAt: string };
};

export const initialState = (): SchedulerState => ({ cursor: 0, skippedCount: 0 });

/** Stores the schedule. The same schedule leaves the state unchanged, so repeated syncs are no-ops. */
export const registerSchedule = (
  state: SchedulerState,
  schedule: Schedule,
  nowMs: number,
): SchedulerState => {
  if (state.schedule?.cron === schedule.cron && state.schedule.namespace === schedule.namespace) {
    return state;
  }
  return { ...state, schedule: { ...schedule }, cursor: nowMs };
};

/** The alarm the Worker should hold: a retry for a pending occurrence, else the next occurrence. */
export const plannedAlarm = (state: SchedulerState): PlannedAlarm | undefined => {
  if (state.pending) {
    return { at: state.pending.nextAttemptAt, kind: "retry" };
  }
  if (!state.schedule) {
    return undefined;
  }
  const at = nextCronOccurrence(parseCron(state.schedule.cron), state.cursor);
  return { at, kind: "schedule" };
};

/** Compares the stored alarm with the plan. Repairs only when they differ. */
export const alarmRepair = (
  currentAlarm: number | null,
  planned: PlannedAlarm | undefined,
): AlarmRepair => {
  if (!planned) {
    return currentAlarm === null ? { action: "none" } : { action: "delete" };
  }
  return currentAlarm === planned.at ? { action: "none" } : { action: "set", at: planned.at };
};

const toDispatch = (pending: PendingOccurrence): OccurrenceDispatch => ({
  key: pending.key,
  namespace: pending.namespace,
  scheduledFor: new Date(pending.scheduledFor).toISOString(),
});

/**
 * Called on every alarm. Dispatches the most recent due occurrence only. Earlier occurrences that
 * came due during downtime are counted in `skippedCount`, not replayed.
 */
export const onWake = (
  state: SchedulerState,
  nowMs: number,
): { state: SchedulerState; dispatch?: OccurrenceDispatch } => {
  if (!state.schedule) {
    return { state };
  }
  if (state.pending) {
    if (nowMs < state.pending.nextAttemptAt) {
      return { state };
    }
    return { state, dispatch: toDispatch(state.pending) };
  }

  const spec = parseCron(state.schedule.cron);
  let count = 0;
  let latest: number | undefined;
  let next = nextCronOccurrence(spec, state.cursor);
  while (next <= nowMs && count < MAX_OCCURRENCE_SCAN) {
    latest = next;
    count++;
    next = nextCronOccurrence(spec, next);
  }
  if (latest === undefined) {
    return { state };
  }

  const pending: PendingOccurrence = {
    key: occurrenceKey(state.schedule.namespace, latest),
    namespace: state.schedule.namespace,
    scheduledFor: latest,
    attempts: 0,
    nextAttemptAt: nowMs,
  };
  return {
    state: { ...state, cursor: latest, pending, skippedCount: count - 1 },
    dispatch: toDispatch(pending),
  };
};

/**
 * Records one dispatch attempt. A failure keeps the occurrence pending with exponential backoff.
 * After `MAX_DISPATCH_ATTEMPTS` failures the occurrence is abandoned and health reports
 * `unavailable` until a later dispatch succeeds.
 */
export const onDispatchResult = (
  state: SchedulerState,
  result: DispatchResult,
  nowMs: number,
  random: () => number = Math.random,
): SchedulerState => {
  const pending = state.pending;
  if (!pending) {
    return state;
  }
  if (result.ok) {
    return { ...state, pending: undefined, lastDispatchAt: nowMs, lastError: undefined };
  }

  const attempts = pending.attempts + 1;
  const error = { category: result.category, at: nowMs };
  if (attempts >= MAX_DISPATCH_ATTEMPTS) {
    return { ...state, pending: undefined, lastError: { ...error, abandoned: true } };
  }
  return {
    ...state,
    pending: { ...pending, attempts, nextAttemptAt: nowMs + retryDelayMs(attempts, random) },
    lastError: error,
  };
};

const iso = (ms: number): string => new Date(ms).toISOString();

export const healthOf = (state: SchedulerState, alarmAt: number | null): HealthReport => {
  if (!state.schedule) {
    return { status: "unknown", skippedCount: state.skippedCount };
  }

  const planned = plannedAlarm(state);
  const alarmMatchesPlan = alarmAt !== null && planned !== undefined && alarmAt === planned.at;
  const report: HealthReport = { status: "healthy", skippedCount: state.skippedCount };
  if (state.lastDispatchAt !== undefined) {
    report.lastDispatchAt = iso(state.lastDispatchAt);
  }
  if (state.lastError) {
    report.lastError = { category: state.lastError.category, at: iso(state.lastError.at) };
  }
  if (state.pending) {
    report.retry = {
      attempts: state.pending.attempts,
      nextAttemptAt: iso(state.pending.nextAttemptAt),
    };
  } else if (alarmAt !== null && alarmMatchesPlan) {
    report.nextRunAt = iso(alarmAt);
  }

  if (state.lastError?.abandoned) {
    report.status = "unavailable";
  } else if (state.pending || state.lastError || !alarmMatchesPlan) {
    report.status = "degraded";
  }
  return report;
};
