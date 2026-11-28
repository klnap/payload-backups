/**
 * Capacity planning. Pure functions only: callers supply measured bytes and candidates, and the
 * functions return what to remove. Nothing here touches storage.
 */

/** Initial heuristic: reserve 150% of the largest of the most recent successful snapshots. */
export const RESERVE_WINDOW = 7;

/** Integer arithmetic, rounded up: reserve = ceil(max * 3 / 2). */
export const reserveBytesFor = (recentSuccessfulBytes: readonly number[]): number => {
  const window = recentSuccessfulBytes.slice(0, RESERVE_WINDOW);
  const largest = window.reduce((max, bytes) => Math.max(max, bytes), 0);
  return Math.ceil((largest * 3) / 2);
};

/** Lower rank is removed first. Rank is derived from the highest retention tier a snapshot fills. */
export type ReductionRank = 1 | 2 | 3;

export type ReductionCandidate = {
  id: string;
  createdAt: number;
  storedBytes: number;
  rank: ReductionRank;
};

export type ReductionPlan = {
  delete: string[];
  projectedUsedBytes: number;
  /** False when even removing every eligible candidate cannot reach the target. */
  satisfied: boolean;
};

/**
 * Chooses the minimum set of candidates to remove so that `usedBytes - removed + requiredBytes`
 * fits within `budgetBytes`. Order: lowest rank first, then oldest first, then ID for determinism.
 * Candidates must already exclude pinned snapshots and the protected recent floor.
 */
export const planAdaptiveReduction = (input: {
  budgetBytes: number;
  usedBytes: number;
  requiredBytes: number;
  candidates: readonly ReductionCandidate[];
}): ReductionPlan => {
  const ordered = [...input.candidates].sort(
    (a, b) =>
      a.rank - b.rank || a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  let used = input.usedBytes;
  const removed: string[] = [];
  for (const candidate of ordered) {
    if (used + input.requiredBytes <= input.budgetBytes) {
      break;
    }
    removed.push(candidate.id);
    used -= candidate.storedBytes;
  }
  return {
    delete: removed,
    projectedUsedBytes: used,
    satisfied: used + input.requiredBytes <= input.budgetBytes,
  };
};

/** Maps retention reasons to a removal rank. Returns `undefined` for snapshots that must never be reduced. */
export const reductionRankOf = (
  reasons: readonly string[],
  pinned: boolean,
): ReductionRank | undefined => {
  if (pinned || reasons.includes("recent") || reasons.includes("pinned")) {
    return undefined;
  }
  if (reasons.includes("daily")) return 3;
  if (reasons.includes("weekly")) return 2;
  if (reasons.includes("monthly")) return 1;
  return undefined;
};
