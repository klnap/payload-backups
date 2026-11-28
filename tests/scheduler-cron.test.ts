import { describe, expect, test } from "bun:test";
import { CronError, nextCronOccurrence, parseCron } from "../src/scheduler/cron.js";

const MINUTE = 60_000;
const DAY = 86_400_000;
const WINDOW_START = Date.UTC(2026, 0, 1);
const WINDOW_DAYS = 40;

const iso = (ms: number) => new Date(ms).toISOString();

const occurrences = (expression: string, fromMs: number, untilMs: number): number[] => {
  const spec = parseCron(expression);
  const result: number[] = [];
  let cursor = fromMs;
  for (;;) {
    try {
      cursor = nextCronOccurrence(spec, cursor);
    } catch (error) {
      // No further occurrence within five years: the list is complete.
      if (error instanceof CronError) {
        return result;
      }
      throw error;
    }
    if (cursor > untilMs) {
      return result;
    }
    result.push(cursor);
  }
};

/** Reference: the set of values one field expression selects within [min, max]. */
const selectedValues = (field: string, min: number, max: number): Set<number> => {
  const selected = new Set<number>();
  for (let value = min; value <= max; value++) {
    const matches = field.split(",").some((part) => {
      const [range, step] = part.split("/") as [string, string | undefined];
      let start = min;
      let end = max;
      if (range !== "*") {
        const [a, b] = range.split("-") as [string, string | undefined];
        start = Number(a);
        end = b !== undefined ? Number(b) : step !== undefined ? max : start;
      }
      const stride = step === undefined ? 1 : Number(step);
      return value >= start && value <= end && (value - start) % stride === 0;
    });
    if (matches) {
      selected.add(value);
    }
  }
  return selected;
};

/** Brute force: visit every minute of the window and test it against the raw expression. */
const bruteForce = (expression: string, fromMs: number, days: number): number[] => {
  const [minute, hour, dom, month, dow] = expression.split(" ") as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minutes = selectedValues(minute, 0, 59);
  const hours = selectedValues(hour, 0, 23);
  const doms = selectedValues(dom, 1, 31);
  const months = selectedValues(month, 1, 12);
  const dows = selectedValues(dow, 0, 7);
  const domWildcard = dom.startsWith("*");
  const dowWildcard = dow.startsWith("*");

  const result: number[] = [];
  // Strictly after fromMs, matching nextCronOccurrence.
  for (let instant = fromMs + MINUTE; instant <= fromMs + days * DAY; instant += MINUTE) {
    const date = new Date(instant);
    const weekday = date.getUTCDay();
    const domOk = doms.has(date.getUTCDate());
    const dowOk = dows.has(weekday) || (weekday === 0 && dows.has(7));
    const dayOk = domWildcard || dowWildcard ? domOk && dowOk : domOk || dowOk;
    if (
      minutes.has(date.getUTCMinutes()) &&
      hours.has(date.getUTCHours()) &&
      months.has(date.getUTCMonth() + 1) &&
      dayOk
    ) {
      result.push(instant);
    }
  }
  return result;
};

/** Deterministic PRNG (mulberry32) so the property test is reproducible. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const randomField = (min: number, max: number, next: () => number): string => {
  const atom = (): string => {
    const a = min + Math.floor(next() * (max - min + 1));
    const b = a + Math.floor(next() * (max - a + 1));
    const step = 1 + Math.floor(next() * Math.min(7, max - min + 1));
    switch (Math.floor(next() * 6)) {
      case 0:
        return "*";
      case 1:
        return `*/${step}`;
      case 2:
        return String(a);
      case 3:
        return `${a}-${b}`;
      case 4:
        return `${a}-${b}/${step}`;
      default:
        return `${a}/${step}`;
    }
  };
  const count = 1 + Math.floor(next() * 2);
  return Array.from({ length: count }, atom).join(",");
};

describe("parseCron", () => {
  test("accepts *, lists, ranges, steps and day-of-week 7 as Sunday", () => {
    const spec = parseCron("*/15 0-6,12 1,15 */2 0-7/7");
    expect(spec.minutes).toEqual([0, 15, 30, 45]);
    expect(spec.hours).toEqual([0, 1, 2, 3, 4, 5, 6, 12]);
    expect(spec.daysOfMonth).toEqual([1, 15]);
    expect(spec.months).toEqual([1, 3, 5, 7, 9, 11]);
    expect(spec.daysOfWeek).toEqual([0]);
    expect(spec.domIsWildcard).toBe(false);
    expect(spec.dowIsWildcard).toBe(false);
  });

  test("rejects unsupported syntax and out-of-range values with CronError", () => {
    for (const expression of [
      "0 0 * * MON",
      "0 0 L * *",
      "0 0 ? * *",
      "0 0 1W * *",
      "0 0 * * 1#2",
      "0 0 * JAN *",
      "0 0 * * 1-",
      "0 0 * * */0",
      "60 0 * * *",
      "0 24 * * *",
      "0 0 0 * *",
      "0 0 * 13 *",
      "5-1 * * * *",
      "0 0 * *",
      "0 0 * * * *",
      "",
    ]) {
      expect(() => parseCron(expression), expression).toThrow(CronError);
    }
  });

  test("names the field that failed", () => {
    expect(() => parseCron("0 0 * * MON")).toThrow(/day-of-week/);
    expect(() => parseCron("0 0 * * * *")).toThrow(/5 fields/);
  });
});

describe("nextCronOccurrence", () => {
  test("returns the next minute-aligned instant strictly after the given time", () => {
    const at = Date.UTC(2026, 2, 1, 10, 0, 30);
    expect(iso(nextCronOccurrence(parseCron("*/15 * * * *"), at))).toBe("2026-03-01T10:15:00.000Z");
    expect(iso(nextCronOccurrence(parseCron("0 9 * * 1-5"), at))).toBe("2026-03-02T09:00:00.000Z");
    expect(iso(nextCronOccurrence(parseCron("0 0 1 * *"), at))).toBe("2026-04-01T00:00:00.000Z");
  });

  test("an exact occurrence is not returned again", () => {
    const at = Date.UTC(2026, 2, 1, 10, 15);
    expect(iso(nextCronOccurrence(parseCron("*/15 * * * *"), at))).toBe("2026-03-01T10:30:00.000Z");
  });

  test("handles leap days", () => {
    expect(iso(nextCronOccurrence(parseCron("0 0 29 2 *"), Date.UTC(2026, 2, 1)))).toBe(
      "2028-02-29T00:00:00.000Z",
    );
  });

  test("restricted day-of-month and day-of-week combine with OR (Vixie)", () => {
    const days = occurrences("0 0 13 * 5", WINDOW_START, WINDOW_START + 60 * DAY);
    expect(days.length).toBeGreaterThan(0);
    for (const instant of days) {
      const date = new Date(instant);
      expect(date.getUTCDate() === 13 || date.getUTCDay() === 5).toBe(true);
    }
  });

  test("a wildcard day field combines with AND", () => {
    const mondays = occurrences("0 0 * * 1", WINDOW_START, WINDOW_START + 30 * DAY);
    expect(mondays.every((instant) => new Date(instant).getUTCDay() === 1)).toBe(true);
    expect(mondays.length).toBe(4);
  });

  test("throws CronError for an expression that never matches", () => {
    expect(() => nextCronOccurrence(parseCron("0 0 31 2 *"), WINDOW_START)).toThrow(CronError);
  });
});

describe("property: parser against brute-force minute iteration", () => {
  test("1,000 random expressions match the brute-force minutes in a 40-day window", () => {
    const next = random(20260101);
    for (let run = 0; run < 1000; run++) {
      const expression = [
        randomField(0, 59, next),
        randomField(0, 23, next),
        randomField(1, 31, next),
        randomField(1, 12, next),
        randomField(0, 7, next),
      ].join(" ");
      const expected = bruteForce(expression, WINDOW_START, WINDOW_DAYS);
      const actual = occurrences(expression, WINDOW_START, WINDOW_START + WINDOW_DAYS * DAY);
      expect(actual, expression).toEqual(expected);
    }
  }, 60_000);
});
