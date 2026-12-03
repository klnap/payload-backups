import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RETENTION_POLICY,
  isoWeekKey,
  normalizeRetentionPolicy,
  type RetentionCandidate,
  selectRetention,
} from "../src/core/retention.js";

const snap = (
  id: string,
  createdAt: string,
  extra: Partial<Pick<RetentionCandidate, "status" | "pinned">> = {},
): RetentionCandidate => ({
  id,
  createdAt: new Date(createdAt),
  status: "completed",
  pinned: false,
  ...extra,
});

const keptIds = (decision: ReturnType<typeof selectRetention>) => decision.keep.map((k) => k.id);
const reasonsOf = (decision: ReturnType<typeof selectRetention>, id: string) =>
  decision.keep.find((k) => k.id === id)?.reasons;

describe("isoWeekKey", () => {
  test.each([
    ["2024-12-30T12:00:00Z", "2025-W01"],
    ["2026-01-01T00:00:00Z", "2026-W01"],
    ["2026-12-31T23:59:59Z", "2026-W53"],
    ["2027-01-01T00:00:00Z", "2026-W53"],
    ["2027-01-03T23:59:59Z", "2026-W53"],
    ["2027-01-04T00:00:00Z", "2027-W01"],
    ["2028-02-29T12:00:00Z", "2028-W09"],
    ["2026-11-28T12:00:00Z", "2026-W48"],
  ])("%s is ISO week %s", (iso, expected) => {
    expect(isoWeekKey(new Date(iso))).toBe(expected);
  });
});

describe("selectRetention", () => {
  test("daily keeps the newest snapshot per UTC day, across a month boundary", () => {
    const decision = selectRetention(
      [
        snap("r1", "2026-01-30T10:00:00Z"),
        snap("r2", "2026-01-31T01:00:00Z"),
        snap("r3", "2026-01-31T23:00:00Z"),
        snap("r4", "2026-02-01T00:30:00Z"),
        snap("r5", "2026-02-01T12:00:00Z"),
      ],
      { daily: 2, weekly: 0, monthly: 0 },
    );
    // Protected recent: r5, r4, r3. Daily: r5 (Feb 1) and r3 (Jan 31).
    expect(reasonsOf(decision, "r5")).toEqual(["recent", "daily"]);
    expect(reasonsOf(decision, "r4")).toEqual(["recent"]);
    expect(reasonsOf(decision, "r3")).toEqual(["recent", "daily"]);
    expect(decision.prune).toEqual(["r2", "r1"]);
  });

  test("days without snapshots do not consume daily slots", () => {
    const decision = selectRetention(
      [
        snap("d1", "2026-02-01T10:00:00Z"),
        snap("d2", "2026-02-10T10:00:00Z"),
        snap("d3", "2026-02-20T10:00:00Z"),
        snap("d4", "2026-02-25T10:00:00Z"),
        snap("d5", "2026-03-20T10:00:00Z"),
      ],
      { daily: 4, weekly: 0, monthly: 0 },
    );
    // Four distinct days with snapshots: d5, d4, d3, d2. d1 is outside the window.
    expect(decision.prune).toEqual(["d1"]);
    expect(reasonsOf(decision, "d2")).toEqual(["daily"]);
  });

  test("weekly keeps one snapshot per ISO week across the year boundary", () => {
    const decision = selectRetention(
      [
        snap("w51", "2026-12-21T03:00:00Z"), // 2026-W52 (Monday)
        snap("w52", "2026-12-28T03:00:00Z"), // 2026-W53 (Monday, same week as w53a/w53b)
        snap("w53a", "2026-12-31T03:00:00Z"), // 2026-W53
        snap("w53b", "2027-01-01T03:00:00Z"), // 2026-W53
        snap("w1", "2027-01-05T03:00:00Z"), // 2027-W01
      ],
      { daily: 0, weekly: 3, monthly: 0 },
    );
    expect(reasonsOf(decision, "w1")).toEqual(["recent", "weekly"]);
    expect(reasonsOf(decision, "w53b")).toEqual(["recent", "weekly"]);
    expect(reasonsOf(decision, "w53a")).toEqual(["recent"]);
    // w52 shares ISO week 2026-W53 with w53a/w53b, so it is folded into that week's pick.
    expect(reasonsOf(decision, "w51")).toEqual(["weekly"]);
    expect(decision.prune).toEqual(["w52"]);
  });

  test("monthly treats December and January as distinct months", () => {
    const decision = selectRetention(
      [
        snap("sep", "2026-09-15T00:00:00Z"),
        snap("oct", "2026-10-15T00:00:00Z"),
        snap("nov", "2026-11-15T00:00:00Z"),
        snap("dec", "2026-12-15T00:00:00Z"),
        snap("jan", "2027-01-15T00:00:00Z"),
      ],
      { daily: 0, weekly: 0, monthly: 2 },
    );
    expect(reasonsOf(decision, "jan")).toEqual(["recent", "monthly"]);
    expect(reasonsOf(decision, "dec")).toEqual(["recent", "monthly"]);
    expect(reasonsOf(decision, "nov")).toEqual(["recent"]);
    expect(decision.prune).toEqual(["oct", "sep"]);
  });

  test("leap day is its own UTC day", () => {
    const decision = selectRetention(
      [
        snap("fm", "2028-02-26T10:00:00Z"),
        snap("f0", "2028-02-27T10:00:00Z"),
        snap("f1", "2028-02-28T10:00:00Z"),
        snap("f2", "2028-02-29T10:00:00Z"),
      ],
      { daily: 2, weekly: 0, monthly: 0 },
    );
    expect(reasonsOf(decision, "f2")).toEqual(["recent", "daily"]);
    expect(reasonsOf(decision, "f1")).toEqual(["recent", "daily"]);
    expect(decision.prune).toEqual(["fm"]);
  });

  test("multiple snapshots in one period: the newest wins", () => {
    const decision = selectRetention(
      [
        snap("early", "2026-05-02T00:00:00Z"),
        snap("mid", "2026-05-02T12:00:00Z"),
        snap("late", "2026-05-02T23:00:00Z"),
        snap("older", "2026-04-20T00:00:00Z"),
        snap("oldest", "2026-04-19T00:00:00Z"),
      ],
      { daily: 1, weekly: 0, monthly: 0 },
    );
    expect(reasonsOf(decision, "late")).toEqual(["recent", "daily"]);
    expect(reasonsOf(decision, "mid")).toEqual(["recent"]);
    expect(decision.prune).toEqual(["older", "oldest"]);
  });

  test("failed and cancelled runs are neither kept nor pruned", () => {
    const decision = selectRetention(
      [
        snap("ok", "2026-06-01T00:00:00Z"),
        snap("failed", "2026-06-02T00:00:00Z", { status: "failed" }),
        snap("cancelled", "2026-06-03T00:00:00Z", { status: "cancelled" }),
      ],
      { daily: 5, weekly: 0, monthly: 0 },
    );
    expect(keptIds(decision)).toEqual(["ok"]);
    expect(decision.prune).toEqual([]);
  });

  test("pinned snapshots are kept and do not consume period slots", () => {
    const decision = selectRetention(
      [
        snap("pin", "2026-07-01T00:00:00Z", { pinned: true }),
        snap("n", "2026-07-02T00:00:00Z"),
        snap("o", "2026-07-03T00:00:00Z"),
        snap("oo", "2026-07-04T00:00:00Z"),
        snap("ooo", "2026-07-05T00:00:00Z"),
      ],
      { daily: 1, weekly: 0, monthly: 0 },
    );
    expect(reasonsOf(decision, "pin")).toEqual(["pinned"]);
    expect(reasonsOf(decision, "ooo")).toEqual(["recent", "daily"]);
    expect(decision.prune).toEqual(["n"]);
  });

  test("the three newest completed snapshots survive a zero-retention policy", () => {
    const decision = selectRetention(
      [
        snap("1", "2026-08-01T00:00:00Z"),
        snap("2", "2026-08-02T00:00:00Z"),
        snap("3", "2026-08-03T00:00:00Z"),
        snap("4", "2026-08-04T00:00:00Z"),
      ],
      { daily: 0, weekly: 0, monthly: 0 },
    );
    expect(keptIds(decision)).toEqual(["4", "3", "2"]);
    expect(decision.prune).toEqual(["1"]);
  });

  test("duplicate IDs are counted once and input order does not change the decision", () => {
    const a = snap("a", "2026-09-01T00:00:00Z");
    const b = snap("b", "2026-09-05T00:00:00Z");
    const c = snap("c", "2026-09-10T00:00:00Z");
    const d = snap("d", "2026-08-01T00:00:00Z");
    const policy = { daily: 2, weekly: 2, monthly: 2 };
    const sorted = selectRetention([a, b, c, d], policy);
    const shuffled = selectRetention([c, d, c, a, b], policy);
    expect(shuffled).toEqual(sorted);
    expect(sorted.keep.filter((k) => k.id === "c")).toHaveLength(1);
  });

  test("equal timestamps use stable ID ordering for the protected recent selection", () => {
    const records = ["d", "c", "b", "a"].map((id) => snap(id, "2026-09-10T12:00:00Z"));
    const decision = selectRetention(records, { daily: 0, weekly: 0, monthly: 0 });
    expect(keptIds(decision)).toEqual(["a", "b", "c"]);
    expect(decision.prune).toEqual(["d"]);
  });

  test("omitted fields use defaults; explicit zero disables a rule", () => {
    const records = Array.from({ length: 40 }, (_, i) =>
      snap(`s${i}`, new Date(Date.UTC(2026, 0, 1 + i)).toISOString()),
    );
    expect(selectRetention(records)).toEqual(selectRetention(records, DEFAULT_RETENTION_POLICY));
    expect(selectRetention(records, { daily: 0, weekly: 0, monthly: 0 }).keep).toHaveLength(3);
  });

  test("default policy keeps at most 28 GFS-selected snapshots beyond the protected recent ones", () => {
    const records = Array.from({ length: 400 }, (_, i) =>
      snap(`s${i}`, new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString()),
    );
    const decision = selectRetention(records);
    const gfs = decision.keep.filter((k) => k.reasons.some((r) => r !== "recent"));
    expect(gfs.length).toBeLessThanOrEqual(28);
  });

  test("rejects invalid policy values and invalid dates", () => {
    expect(() => selectRetention([], { daily: -1 })).toThrow(RangeError);
    expect(() => selectRetention([], { weekly: 1.5 })).toThrow(RangeError);
    expect(() => selectRetention([snap("x", "not-a-date")])).toThrow(RangeError);
  });

  test("normalizes partial policy values without treating zero as missing", () => {
    expect(normalizeRetentionPolicy()).toEqual({ daily: 14, weekly: 8, monthly: 6 });
    expect(normalizeRetentionPolicy({ weekly: 0 })).toEqual({ daily: 14, weekly: 0, monthly: 6 });
    expect(normalizeRetentionPolicy({ daily: 0, weekly: 0, monthly: 0 })).toEqual({
      daily: 0,
      weekly: 0,
      monthly: 0,
    });
  });

  test("rejects unknown fields and malformed policy objects", () => {
    for (const invalid of [{ daily: 1, yearly: 2 }, null, [], "daily:1"]) {
      expect(() => normalizeRetentionPolicy(invalid as never)).toThrow();
    }
  });

  test("rejects non-finite, fractional, negative and unsafe integer values", () => {
    for (const daily of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => normalizeRetentionPolicy({ daily })).toThrow(RangeError);
    }
  });

  test("selectRetention rejects unknown runtime fields instead of silently ignoring them", () => {
    expect(() => selectRetention([], { daily: 1, unexpected: 2 } as never)).toThrow(/unexpected/);
  });
});
