import { describe, expect, test } from "bun:test";
import { type RetentionCandidate, selectRetention } from "../src/core/retention.js";

/**
 * Independent reference model. It shares no code with the implementation:
 * - ISO weeks are identified by their Monday's date, not by Thursday arithmetic.
 * - Each rule is a brute-force scan over sorted candidates with explicit Sets.
 * It exists to catch regressions in the production algorithm, not to be fast.
 */
const DAY = 86_400_000;
const mondayOf = (d: Date): string => {
  const weekday = (d.getUTCDay() + 6) % 7; // Monday 0
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - weekday))
    .toISOString()
    .slice(0, 10);
};
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const monthOf = (d: Date) => d.toISOString().slice(0, 7);

const referenceKeep = (
  candidates: RetentionCandidate[],
  policy: { daily: number; weekly: number; monthly: number },
): Set<string> => {
  const completed = candidates.filter((c) => c.status === "completed");
  const unique = [...new Map(completed.map((c) => [c.id, c])).values()];
  const newestFirst = [...unique].sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id),
  );
  const keep = new Set<string>();
  for (const c of newestFirst.slice(0, 3)) keep.add(c.id);
  for (const c of newestFirst) if (c.pinned) keep.add(c.id);

  const rule = (limit: number, key: (d: Date) => string) => {
    const chosen = new Set<string>();
    const picked: string[] = [];
    for (const c of newestFirst) {
      const k = key(c.createdAt);
      if (chosen.has(k)) continue;
      if (chosen.size === limit) break;
      chosen.add(k);
      picked.push(c.id);
    }
    for (const id of picked) keep.add(id);
  };
  rule(policy.daily, dayOf);
  rule(policy.weekly, mondayOf);
  rule(policy.monthly, monthOf);
  return keep;
};

const mulberry = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe("retention against an independent reference model", () => {
  test("daily history across six calendar years, including leap days, matches the reference", () => {
    const start = Date.parse("2020-01-01T02:00:00Z");
    const candidates: RetentionCandidate[] = Array.from({ length: 6 * 366 }, (_, i) => ({
      id: `d${String(i).padStart(5, "0")}`,
      createdAt: new Date(start + i * DAY),
      status: "completed",
      pinned: false,
    }));
    for (const policy of [
      { daily: 14, weekly: 8, monthly: 6 },
      { daily: 7, weekly: 4, monthly: 12 },
      { daily: 0, weekly: 0, monthly: 0 },
    ]) {
      const decision = selectRetention(candidates, policy);
      expect(new Set(decision.keep.map((k) => k.id))).toEqual(referenceKeep(candidates, policy));
    }
  });

  test("irregular random histories with pins, duplicates, failures, and shuffled input match the reference", () => {
    const random = mulberry(20260301);
    for (let run = 0; run < 300; run++) {
      const count = 1 + Math.floor(random() * 120);
      const base = Date.parse("2024-02-10T00:00:00Z");
      const candidates: RetentionCandidate[] = [];
      for (let i = 0; i < count; i++) {
        // Gaps of 0 to 40 days, with occasional same-day clusters and a leap-day span.
        const createdAt = new Date(
          base + Math.floor(random() * 1200) * DAY + Math.floor(random() * DAY),
        );
        candidates.push({
          id: `r${run}-${i}`,
          createdAt,
          status: random() < 0.85 ? "completed" : random() < 0.5 ? "failed" : "cancelled",
          pinned: random() < 0.1,
        });
      }
      // Duplicate records and reordering must not change the answer.
      candidates.push(...candidates.slice(0, Math.floor(count / 5)));
      candidates.sort(() => random() - 0.5);
      const policy = {
        daily: Math.floor(random() * 16),
        weekly: Math.floor(random() * 10),
        monthly: Math.floor(random() * 8),
      };
      const decision = selectRetention(candidates, policy);
      const implementation = new Set(decision.keep.map((k) => k.id));
      const reference = referenceKeep(candidates, policy);
      expect(implementation).toEqual(reference);
    }
  });

  test("ISO week boundary: Sunday and Monday fall in different weeks, year-end week 53 is handled", () => {
    const candidates: RetentionCandidate[] = [
      {
        id: "sun",
        createdAt: new Date("2026-12-27T23:00:00Z"),
        status: "completed",
        pinned: false,
      },
      {
        id: "mon",
        createdAt: new Date("2026-12-28T01:00:00Z"),
        status: "completed",
        pinned: false,
      },
      {
        id: "new1",
        createdAt: new Date("2027-01-04T01:00:00Z"),
        status: "completed",
        pinned: false,
      },
      {
        id: "new2",
        createdAt: new Date("2027-01-05T01:00:00Z"),
        status: "completed",
        pinned: false,
      },
    ];
    const policy = { daily: 0, weekly: 3, monthly: 0 };
    expect(new Set(selectRetention(candidates, policy).keep.map((k) => k.id))).toEqual(
      referenceKeep(candidates, policy),
    );
  });
});
