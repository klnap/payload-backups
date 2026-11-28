import { describe, expect, test } from "bun:test";
import {
  type SchedulerState,
  alarmRepair,
  healthOf,
  initialState,
  onDispatchResult,
  onWake,
  plannedAlarm,
  registerSchedule,
} from "../src/cloudflare/machine.js";
import { MAX_DISPATCH_ATTEMPTS, occurrenceKey, retryDelayMs } from "../src/scheduler/protocol.js";

const MINUTE = 60_000;
const T0 = Date.UTC(2026, 10, 28, 12, 0, 0);
const schedule = { cron: "*/10 * * * *", namespace: "site-a" };
const ok = { ok: true as const };
const fail = { ok: false as const, category: "http-500" };

const registered = (): SchedulerState => registerSchedule(initialState(), schedule, T0);

describe("registerSchedule", () => {
  test("the same schedule leaves the state unchanged (idempotent sync)", () => {
    const state = registered();
    expect(registerSchedule(state, { ...schedule }, T0 + MINUTE)).toBe(state);
  });

  test("a changed schedule restarts from registration time without backfill", () => {
    const changed = registerSchedule(
      registered(),
      { cron: "0 * * * *", namespace: "site-a" },
      T0 + 5 * MINUTE,
    );
    expect(changed.cursor).toBe(T0 + 5 * MINUTE);
    expect(plannedAlarm(changed)?.at).toBe(Date.UTC(2026, 10, 28, 13, 0, 0));
  });
});

describe("onWake and the dispatch decision", () => {
  test("no dispatch before the first occurrence", () => {
    const step = onWake(registered(), T0 + 5 * MINUTE);
    expect(step.dispatch).toBeUndefined();
  });

  test("an occurrence at its exact instant dispatches once with no skipped count", () => {
    const at = T0 + 10 * MINUTE;
    const step = onWake(registered(), at);
    expect(step.dispatch).toEqual({
      key: "site-a@2026-11-28T12:10:00.000Z",
      namespace: "site-a",
      scheduledFor: "2026-11-28T12:10:00.000Z",
    });
    expect(step.state.skippedCount).toBe(0);
    expect(step.state.pending?.attempts).toBe(0);
  });

  test("after downtime, only the most recent missed occurrence is dispatched and the rest are counted", () => {
    // Occurrences at :10, :20, ... up to 15:00 are due after a three-hour outage (18 in total).
    const step = onWake(registered(), T0 + 3 * 60 * MINUTE + 5 * MINUTE);
    expect(step.dispatch?.scheduledFor).toBe("2026-11-28T15:00:00.000Z");
    expect(step.state.skippedCount).toBe(17);
    expect(step.state.cursor).toBe(Date.UTC(2026, 10, 28, 15, 0, 0));
  });

  test("a second wake while the occurrence is pending re-sends the same key, not a new one", () => {
    const first = onWake(registered(), T0 + 10 * MINUTE);
    const failed = onDispatchResult(first.state, fail, T0 + 10 * MINUTE, () => 0);
    const early = onWake(failed, T0 + 10 * MINUTE + 1000);
    expect(early.dispatch).toBeUndefined();
    const due = onWake(failed, failed.pending?.nextAttemptAt ?? 0);
    expect(due.dispatch?.key).toBe(first.dispatch?.key);
  });
});

describe("dispatch results", () => {
  test("a failure keeps the occurrence pending and does not advance the schedule", () => {
    const first = onWake(registered(), T0 + 10 * MINUTE);
    const failed = onDispatchResult(first.state, fail, T0 + 10 * MINUTE, () => 0.5);
    expect(failed.pending?.attempts).toBe(1);
    expect(failed.pending?.key).toBe("site-a@2026-11-28T12:10:00.000Z");
    expect(failed.cursor).toBe(first.state.cursor);
    expect(failed.lastError?.category).toBe("http-500");
    expect(failed.lastError?.abandoned).toBeUndefined();
  });

  test("a success clears the pending occurrence and the last error", () => {
    const first = onWake(registered(), T0 + 10 * MINUTE);
    const failed = onDispatchResult(first.state, fail, T0 + 10 * MINUTE, () => 0);
    const recovered = onDispatchResult(failed, ok, T0 + 11 * MINUTE);
    expect(recovered.pending).toBeUndefined();
    expect(recovered.lastError).toBeUndefined();
    expect(recovered.lastDispatchAt).toBe(T0 + 11 * MINUTE);
  });

  test("after the maximum attempts the occurrence is abandoned and reported as unavailable", () => {
    let state = onWake(registered(), T0 + 10 * MINUTE).state;
    for (let attempt = 1; attempt <= MAX_DISPATCH_ATTEMPTS; attempt++) {
      state = onDispatchResult(state, fail, T0 + 10 * MINUTE + attempt * 1000, () => 0);
    }
    expect(MAX_DISPATCH_ATTEMPTS).toBe(8);
    expect(state.pending).toBeUndefined();
    expect(state.lastError?.abandoned).toBe(true);
    expect(healthOf(state, plannedAlarm(state)?.at ?? null).status).toBe("unavailable");
  });
});

describe("retryDelayMs", () => {
  test("doubles per attempt with jitter between half and the full delay, capped at one hour", () => {
    expect(retryDelayMs(1, () => 0)).toBe(15_000);
    expect(retryDelayMs(1, () => 0.999999)).toBe(29_999);
    expect(retryDelayMs(2, () => 0)).toBe(30_000);
    expect(retryDelayMs(3, () => 0)).toBe(60_000);
    expect(retryDelayMs(20, () => 0)).toBe(1_800_000);
    expect(retryDelayMs(20, () => 0.999999)).toBeLessThanOrEqual(3_600_000);
  });
});

describe("alarm planning and health", () => {
  test("the plan is the next occurrence, and retries take over while pending", () => {
    const state = registered();
    expect(plannedAlarm(state)).toEqual({ at: Date.UTC(2026, 10, 28, 12, 10), kind: "schedule" });
    const pending = onWake(state, T0 + 10 * MINUTE).state;
    const failed = onDispatchResult(pending, fail, T0 + 10 * MINUTE, () => 0);
    expect(plannedAlarm(failed)).toEqual({ at: T0 + 10 * MINUTE + 15_000, kind: "retry" });
  });

  test("unknown without a schedule", () => {
    expect(healthOf(initialState(), null)).toEqual({ status: "unknown", skippedCount: 0 });
  });

  test("nextRunAt appears only when the stored alarm matches the plan", () => {
    const state = registered();
    const plan = plannedAlarm(state);
    expect(healthOf(state, plan?.at ?? null).nextRunAt).toBe(new Date(plan?.at ?? 0).toISOString());
    expect(healthOf(state, null).nextRunAt).toBeUndefined();
    expect(healthOf(state, null).status).toBe("degraded");
    expect(healthOf(state, (plan?.at ?? 0) + MINUTE).nextRunAt).toBeUndefined();
  });

  test("healthy after registration when the alarm is consistent", () => {
    const state = registered();
    expect(healthOf(state, plannedAlarm(state)?.at ?? null).status).toBe("healthy");
  });

  test("a pending retry reports degraded with the attempt count and no nextRunAt", () => {
    const pending = onWake(registered(), T0 + 10 * MINUTE).state;
    const failed = onDispatchResult(pending, fail, T0 + 10 * MINUTE, () => 0);
    const report = healthOf(failed, plannedAlarm(failed)?.at ?? null);
    expect(report.status).toBe("degraded");
    expect(report.nextRunAt).toBeUndefined();
    expect(report.retry?.attempts).toBe(1);
    expect(report.lastError?.category).toBe("http-500");
  });
});

describe("alarmRepair", () => {
  test("no-op when the alarm matches, set when it differs or is missing, delete when unplanned", () => {
    const planned = { at: T0, kind: "schedule" as const };
    expect(alarmRepair(T0, planned)).toEqual({ action: "none" });
    expect(alarmRepair(null, planned)).toEqual({ action: "set", at: T0 });
    expect(alarmRepair(T0 + 1, planned)).toEqual({ action: "set", at: T0 });
    expect(alarmRepair(null, undefined)).toEqual({ action: "none" });
    expect(alarmRepair(T0, undefined)).toEqual({ action: "delete" });
  });
});

describe("occurrenceKey", () => {
  test("is deterministic: namespace and canonical UTC instant", () => {
    expect(occurrenceKey("site-a", T0)).toBe("site-a@2026-11-28T12:00:00.000Z");
    expect(occurrenceKey("site-a", T0)).toBe(occurrenceKey("site-a", T0));
  });
});
