/**
 * Grandfather-father-son retention. Pure and deterministic: no I/O, no host-timezone access.
 * All calendar periods are UTC. Daily periods are UTC dates, weekly periods are ISO-8601 weeks
 * (Monday start), monthly periods are UTC calendar months.
 */

export type RetentionPolicy = {
  /** Newest eligible snapshot of each of the most recent N UTC days that contain one. */
  daily?: number;
  /** Newest eligible snapshot of each of the most recent N ISO weeks that contain one. */
  weekly?: number;
  /** Newest eligible snapshot of each of the most recent N UTC months that contain one. */
  monthly?: number;
};

export const DEFAULT_RETENTION_POLICY = {
  daily: 14,
  weekly: 8,
  monthly: 6,
} as const satisfies Required<RetentionPolicy>;

/** Newest completed snapshots that are always kept, regardless of the policy. */
export const PROTECTED_RECENT_SNAPSHOTS = 3;

export type RetentionCandidate = {
  id: string;
  createdAt: Date;
  /** Only `completed` snapshots take part in retention. Other statuses are ignored here. */
  status: string;
  pinned: boolean;
};

export type RetentionReason = "recent" | "pinned" | "daily" | "weekly" | "monthly";

export type RetentionDecision = {
  /** Kept snapshot IDs, newest first, with every reason that keeps them. */
  keep: ReadonlyArray<{ id: string; reasons: ReadonlyArray<RetentionReason> }>;
  /** Completed, unpinned snapshot IDs outside every retention rule, newest first. */
  prune: ReadonlyArray<string>;
};

const REASON_ORDER: ReadonlyArray<RetentionReason> = [
  "recent",
  "pinned",
  "daily",
  "weekly",
  "monthly",
];

const assertCount = (name: keyof RetentionPolicy, value: number): number => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`retention.${name} must be a non-negative integer, received ${value}.`);
  }
  return value;
};

const pad = (value: number): string => String(value).padStart(2, "0");

const dayKey = (date: Date): string =>
  `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;

const monthKey = (date: Date): string => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;

/** ISO-8601 week-numbering year and week, computed from the UTC calendar date. */
export const isoWeekKey = (date: Date): string => {
  const day = (date.getUTCDay() + 6) % 7; // Monday = 0 … Sunday = 6
  const thursday = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  thursday.setUTCDate(thursday.getUTCDate() - day + 3);
  const isoYear = thursday.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(isoYear, 0, 4));
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3);
  const week = 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * 86_400_000));
  return `${isoYear}-W${pad(week)}`;
};

const compareNewestFirst = (a: RetentionCandidate, b: RetentionCandidate): number =>
  b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Selects the snapshots to keep and prune. Input order does not matter, duplicate IDs are counted
 * once (the first occurrence wins), and a snapshot can satisfy several rules at once.
 */
export const selectRetention = (
  candidates: ReadonlyArray<RetentionCandidate>,
  policy: RetentionPolicy = DEFAULT_RETENTION_POLICY,
): RetentionDecision => {
  const limits = {
    daily: assertCount("daily", policy.daily ?? DEFAULT_RETENTION_POLICY.daily),
    weekly: assertCount("weekly", policy.weekly ?? DEFAULT_RETENTION_POLICY.weekly),
    monthly: assertCount("monthly", policy.monthly ?? DEFAULT_RETENTION_POLICY.monthly),
  };

  const seen = new Set<string>();
  const snapshots: RetentionCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.id)) {
      continue;
    }
    seen.add(candidate.id);
    if (candidate.status !== "completed") {
      continue;
    }
    if (Number.isNaN(candidate.createdAt.getTime())) {
      throw new RangeError(`Snapshot "${candidate.id}" has an invalid createdAt date.`);
    }
    snapshots.push(candidate);
  }
  snapshots.sort(compareNewestFirst);

  const reasons = new Map<string, Set<RetentionReason>>();
  const mark = (id: string, reason: RetentionReason) => {
    const set = reasons.get(id) ?? new Set<RetentionReason>();
    set.add(reason);
    reasons.set(id, set);
  };

  for (const snapshot of snapshots.slice(0, PROTECTED_RECENT_SNAPSHOTS)) {
    mark(snapshot.id, "recent");
  }
  for (const snapshot of snapshots) {
    if (snapshot.pinned) {
      mark(snapshot.id, "pinned");
    }
  }

  const selectPeriods = (
    limit: number,
    keyOf: (date: Date) => string,
    reason: "daily" | "weekly" | "monthly",
  ) => {
    const periods = new Set<string>();
    for (const snapshot of snapshots) {
      if (periods.size >= limit) {
        break;
      }
      const key = keyOf(snapshot.createdAt);
      if (periods.has(key)) {
        continue;
      }
      periods.add(key);
      mark(snapshot.id, reason);
    }
  };
  selectPeriods(limits.daily, dayKey, "daily");
  selectPeriods(limits.weekly, isoWeekKey, "weekly");
  selectPeriods(limits.monthly, monthKey, "monthly");

  const keep: RetentionDecision["keep"][number][] = [];
  const prune: string[] = [];
  for (const snapshot of snapshots) {
    const set = reasons.get(snapshot.id);
    if (set) {
      keep.push({ id: snapshot.id, reasons: REASON_ORDER.filter((r) => set.has(r)) });
    } else {
      prune.push(snapshot.id);
    }
  }
  return { keep, prune };
};
