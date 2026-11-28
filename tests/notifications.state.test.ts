import { describe, expect, test } from "bun:test";
import {
  canSendTestEmail,
  INCIDENT_TYPES,
  type IncidentAction,
  type IncidentState,
  observeFailure,
  observeRecovery,
  REMINDER_INTERVAL_MS,
  TEST_EMAIL_INTERVAL_MS,
} from "../src/notifications/state.js";

const HOUR = 60 * 60 * 1000;

/** Deterministic PRNG (mulberry32) so a failing sequence can be replayed from its seed. */
const random = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

type Step = { type: "fail" | "recover"; at: number };
type Emitted = { action: IncidentAction; at: number };

/** Random event sequence with time moving forward by 0 to 3 days per step. */
const sequence = (rand: () => number, length: number): Step[] => {
  const steps: Step[] = [];
  let at = 1_700_000_000_000;
  for (let i = 0; i < length; i++) {
    at += Math.floor(rand() * 3 * 24 * HOUR);
    steps.push({ type: rand() < 0.55 ? "fail" : "recover", at });
  }
  return steps;
};

/** Runs one incident through a sequence and returns every email it would send. */
const run = (steps: Step[]): Emitted[] => {
  let state: IncidentState | undefined;
  const emitted: Emitted[] = [];
  for (const step of steps) {
    const transition =
      step.type === "fail" ? observeFailure(state, step.at) : observeRecovery(state, step.at);
    state = transition.state;
    if (transition.action) emitted.push({ action: transition.action, at: step.at });
  }
  return emitted;
};

describe("incident state machine", () => {
  test("first failure opens the incident and sends once", () => {
    const first = observeFailure(undefined, 1000);
    expect(first).toEqual({ state: { open: true, lastSentAt: 1000 }, action: "open" });
    const repeat = observeFailure(first.state, 1000 + HOUR);
    expect(repeat.action).toBeUndefined();
  });

  test("reminder is sent once 24 hours after the last email, not earlier", () => {
    let state = observeFailure(undefined, 0).state;
    expect(observeFailure(state, REMINDER_INTERVAL_MS - 1).action).toBeUndefined();
    const reminder = observeFailure(state, REMINDER_INTERVAL_MS);
    expect(reminder.action).toBe("reminder");
    state = reminder.state;
    expect(observeFailure(state, REMINDER_INTERVAL_MS + HOUR).action).toBeUndefined();
  });

  test("recovery is sent once, and only for an open incident", () => {
    expect(observeRecovery(undefined, 0).action).toBeUndefined();
    const open = observeFailure(undefined, 0).state;
    const recovered = observeRecovery(open, HOUR);
    expect(recovered.action).toBe("recovery");
    expect(recovered.state).toEqual({ open: false, lastSentAt: null });
    expect(observeRecovery(recovered.state, 2 * HOUR).action).toBeUndefined();
  });

  test("a new failure after recovery opens a new incident", () => {
    const closed = observeRecovery(observeFailure(undefined, 0).state, 1).state;
    expect(observeFailure(closed, 2).action).toBe("open");
  });

  test("property: random sequences keep the email invariants for every event type", () => {
    const seeds = 300;
    const length = 250;
    for (let seed = 1; seed <= seeds; seed++) {
      for (const type of INCIDENT_TYPES) {
        const rand = random(seed * 31 + type.length);
        const steps = sequence(rand, length);
        const emitted = run(steps);

        // Opens and recoveries alternate, so there is never more than one open email per open period.
        const opens = emitted.filter((e) => e.action === "open").length;
        const recoveries = emitted.filter((e) => e.action === "recovery").length;
        const failures = steps.filter((s) => s.type === "fail").length;
        expect(opens).toBeLessThanOrEqual(recoveries + 1);
        expect(recoveries).toBeLessThanOrEqual(opens);
        expect(opens).toBeLessThanOrEqual(failures);

        // Walk the emitted sequence: reminders need an open period and 24 hours since the last email.
        let lastEmailAt: number | undefined;
        let isOpen = false;
        for (const email of emitted) {
          if (email.action === "open") {
            expect(isOpen).toBe(false);
            isOpen = true;
          } else if (email.action === "reminder") {
            expect(isOpen).toBe(true);
            expect(email.at - (lastEmailAt ?? Number.NEGATIVE_INFINITY)).toBeGreaterThanOrEqual(
              REMINDER_INTERVAL_MS,
            );
          } else {
            expect(isOpen).toBe(true);
            isOpen = false;
          }
          lastEmailAt = email.action === "recovery" ? undefined : email.at;
        }
      }
    }
  });

  test("property: an open incident never repeats its opening email within one period", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const steps = sequence(random(seed), 300);
      const emitted = run(steps);
      const opens = emitted.filter((e) => e.action === "open");
      for (let i = 1; i < opens.length; i++) {
        const between = emitted.slice(
          emitted.indexOf(opens[i - 1]!) + 1,
          emitted.indexOf(opens[i]!),
        );
        expect(between.some((e) => e.action === "recovery")).toBe(true);
      }
    }
  });
});

describe("test email rate limit", () => {
  test("allows one test email per namespace every 10 minutes", () => {
    expect(canSendTestEmail(undefined, 0)).toBe(true);
    expect(canSendTestEmail(0, TEST_EMAIL_INTERVAL_MS - 1)).toBe(false);
    expect(canSendTestEmail(0, TEST_EMAIL_INTERVAL_MS)).toBe(true);
  });
});
