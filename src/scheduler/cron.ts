/**
 * UTC five-field cron parser. Supported per field: `*`, numbers, lists (`1,5`), ranges (`1-5`),
 * and steps (`*\/15`, `0-30/5`, `10/5` meaning 10 through the field maximum). Day-of-week accepts
 * 0-7 where 0 and 7 both mean Sunday. Names, `?`, `L`, `W`, `#`, and seconds are rejected.
 *
 * Day matching follows Vixie cron: when neither day field starts with `*`, a day matches if either
 * field matches; otherwise both fields must match.
 */

export type CronSpec = {
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: readonly number[];
  readonly months: readonly number[];
  readonly daysOfWeek: readonly number[];
  readonly domIsWildcard: boolean;
  readonly dowIsWildcard: boolean;
};

export class CronError extends Error {
  override readonly name = "CronError";
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** A valid expression matches at least once within this span, including leap-day cases. */
const SEARCH_SPAN_MS = 5 * 366 * DAY_MS;

const FIELD_NAMES = ["minute", "hour", "day-of-month", "month", "day-of-week"] as const;
const FIELD_RANGES: readonly (readonly [number, number])[] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

const parseField = (token: string, index: number): number[] => {
  const name = FIELD_NAMES[index] as string;
  const [min, max] = FIELD_RANGES[index] as readonly [number, number];
  const values = new Set<number>();

  for (const part of token.split(",")) {
    const pieces = part.split("/");
    if (pieces.length > 2 || part.length === 0) {
      throw new CronError(`Unsupported cron syntax "${part}" in the ${name} field.`);
    }
    const [range, stepText] = pieces as [string, string | undefined];
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        throw new CronError(`Invalid step "${stepText}" in the ${name} field.`);
      }
      step = Number(stepText);
    }

    let start: number;
    let end: number;
    if (range === "*") {
      start = min;
      end = max;
    } else if (/^\d+-\d+$/.test(range)) {
      [start, end] = range.split("-").map(Number) as [number, number];
    } else if (/^\d+$/.test(range)) {
      start = Number(range);
      end = stepText === undefined ? start : max;
    } else {
      throw new CronError(
        `Unsupported cron syntax "${part}" in the ${name} field: use *, numbers, lists, ranges and steps.`,
      );
    }

    if (start < min || end > max || start > end) {
      throw new CronError(`Value out of range ${min}-${max} in the ${name} field: "${part}".`);
    }
    for (let value = start; value <= end; value += step) {
      values.add(index === 4 && value === 7 ? 0 : value);
    }
  }

  return [...values].sort((a, b) => a - b);
};

/** Parses a five-field UTC cron expression. Throws `CronError` on unsupported or invalid input. */
export const parseCron = (expression: string): CronSpec => {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new CronError(
      `Cron expression must have 5 fields (minute hour day-of-month month day-of-week), got ${fields.length}.`,
    );
  }
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  return {
    minutes: parseField(minute, 0),
    hours: parseField(hour, 1),
    daysOfMonth: parseField(dom, 2),
    months: parseField(month, 3),
    daysOfWeek: parseField(dow, 4),
    domIsWildcard: dom.startsWith("*"),
    dowIsWildcard: dow.startsWith("*"),
  };
};

/** Validates and canonicalizes a single-line five-field cron expression for generated config. */
export const normalizeCronExpression = (expression: string): string => {
  if (/[\r\n\0\v\f\u0085\u2028\u2029]/.test(expression)) {
    throw new CronError("Cron expression must be a single line.");
  }
  const normalized = expression
    .trim()
    .split(/[ \t]+/)
    .join(" ");
  parseCron(normalized);
  return normalized;
};

const dayMatches = (spec: CronSpec, date: Date): boolean => {
  const domOk = spec.daysOfMonth.includes(date.getUTCDate());
  const dowOk = spec.daysOfWeek.includes(date.getUTCDay());
  if (spec.domIsWildcard || spec.dowIsWildcard) {
    return domOk && dowOk;
  }
  return domOk || dowOk;
};

/**
 * Returns the first occurrence (epoch ms, minute-aligned, UTC) strictly after `afterMs`.
 * Throws `CronError` when the expression never matches within five years.
 */
export const nextCronOccurrence = (spec: CronSpec, afterMs: number): number => {
  const limit = afterMs + SEARCH_SPAN_MS;
  let cursor = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;

  while (cursor <= limit) {
    const date = new Date(cursor);
    const year = date.getUTCFullYear();
    const monthIndex = date.getUTCMonth();
    const day = date.getUTCDate();

    if (!spec.months.includes(monthIndex + 1)) {
      cursor = Date.UTC(year, monthIndex + 1, 1);
      continue;
    }
    if (!dayMatches(spec, date)) {
      cursor = Date.UTC(year, monthIndex, day + 1);
      continue;
    }

    const hour = date.getUTCHours();
    const minute = date.getUTCMinutes();
    for (const candidateHour of spec.hours) {
      if (candidateHour < hour) {
        continue;
      }
      const fromMinute = candidateHour === hour ? minute : 0;
      const candidateMinute = spec.minutes.find((value) => value >= fromMinute);
      if (candidateMinute !== undefined) {
        return Date.UTC(year, monthIndex, day, candidateHour, candidateMinute);
      }
    }
    cursor = Date.UTC(year, monthIndex, day + 1);
  }

  throw new CronError("Cron expression has no occurrence within five years.");
};
