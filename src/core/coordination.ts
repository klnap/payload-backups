import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNamespace, type BackupStorageAdapter } from "./storage.js";

/**
 * Coordination ledger: the single authority for namespace state.
 *
 * Model. The ledger is a sequence of immutable entries `<ns>/ledger/<index>.json`. An entry is
 * appended by creating index N+1 with a no-overwrite put. Two appenders can never both create
 * the same index, so the ledger is linearizable with respect to the storage adapter's atomic
 * create. Validity is a pure function of the ledger prefix, evaluated when the ledger is read:
 *
 * - `takeover` E is valid iff E is the next epoch and the previous lease was released, or had
 *   expired by the taker's clock (`acquiredAt >= expiresAt` of the previous lease).
 * - `release` for E is valid iff E is the active epoch.
 * - Every other entry (commit, reserve, abort, delete, pin) is valid iff its epoch is the active
 *   epoch at its position in the ledger.
 *
 * Publication, deletion, pinning, and reservation are authorized by the ledger position, not by a
 * check made before a separate write. A stale holder whose takeover entry is already superseded
 * produces entries that every reader treats as invalid, so it cannot publish or delete, even if
 * its storage writes succeed.
 *
 * Timing assumption: lease expiry uses the clocks of the runners. Clock skew shorter than the
 * lease TTL margin is required. A holder that is delayed beyond its reservation deadline must stop
 * uploading (enforced by `reservedUntil`); after that deadline its in-flight bytes are the only
 * physical objects left, and they are counted by listing.
 *
 * Limitations: every reader replays the whole ledger, so cost grows with history. Compaction into a
 * checkpoint entry is not implemented yet.
 */

export class LeaseError extends Error {
  /** "unknown": the entry was appended but its validity could not be read. Confirm before retrying. */
  readonly code: "busy" | "lost" | "unknown";
  readonly entryIndex: number | undefined;

  constructor(code: LeaseError["code"], message: string, entryIndex?: number) {
    super(message);
    this.name = "LeaseError";
    this.code = code;
    this.entryIndex = entryIndex;
  }
}

type Positioned = { index: number; epoch: number };

export type LedgerEntry =
  | (Positioned & {
      type: "takeover";
      owner: string;
      token: string;
      acquiredAt: number;
      expiresAt: number;
    })
  | (Positioned & { type: "release" })
  | (Positioned & { type: "commit"; snapshotId: string; manifestSha256: string; bytes: number })
  | (Positioned & { type: "reserve"; snapshotId: string; bytes: number; reservedUntil: number })
  | (Positioned & { type: "abort"; snapshotId: string })
  | (Positioned & { type: "delete"; snapshotId: string })
  | (Positioned & { type: "pin"; snapshotId: string; pinned: boolean });

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Fields supplied by a holder. `epoch` is filled by the lease, `index` by the ledger. */
export type EntryBody = DistributiveOmit<LedgerEntry, "index" | "epoch">;

export type LeaseContext = {
  storage: BackupStorageAdapter;
  namespace: string;
  now?: () => Date;
};

export type Lease = {
  readonly epoch: number;
  readonly owner: string;
  readonly token: string;
  readonly expiresAt: number;
  /** Throws `LeaseError("lost")` unless this lease is the active epoch right now. */
  assertHeld: () => Promise<void>;
  /**
   * Appends an entry under this lease and confirms it is valid in the ledger. Throws
   * `LeaseError("lost")` if the entry was superseded. The entry is then inert for every reader.
   */
  record: (body: EntryBody) => Promise<LedgerEntry>;
};

const MAX_APPEND_ATTEMPTS = 64;
/**
 * Extra margin a taker must wait beyond the previous expiry. It covers bounded clock skew between
 * runners. A taker whose clock runs ahead by more than this margin can still break fencing.
 */
export const SKEW_MARGIN_MS = 60_000;
const indexedKey = (ns: string, index: number) =>
  `${ns}/ledger/${String(index).padStart(12, "0")}.json`;
const nowMs = (ctx: LeaseContext) => (ctx.now ?? (() => new Date()))().getTime();

/**
 * Ledger entries are immutable and never deleted, so a decoded entry can be cached per adapter
 * instance and namespace. Only the key listing is repeated on each read. Each reader still derives
 * validity from the full ledger, so the cache affects cost, not semantics.
 */
const entryCache = new WeakMap<BackupStorageAdapter, Map<string, Map<number, LedgerEntry>>>();

/** Reads every ledger entry in index order. */
export const readLedger = async (
  storage: BackupStorageAdapter,
  namespace: string,
): Promise<LedgerEntry[]> => {
  assertNamespace(namespace);
  const keys: { index: number; key: string }[] = [];
  // Exact match on direct children only: a nested namespace's ledger must never read as ours.
  const entryPattern = new RegExp(`^${namespace}/ledger/(\\d{12})\\.json$`);
  for await (const object of storage.list(`${namespace}/ledger/`)) {
    const match = entryPattern.exec(object.key);
    if (match) keys.push({ index: Number(match[1]), key: object.key });
  }
  keys.sort((x, y) => x.index - y.index);
  let perNamespace = entryCache.get(storage);
  if (!perNamespace) {
    perNamespace = new Map();
    entryCache.set(storage, perNamespace);
  }
  let cache = perNamespace.get(namespace);
  if (!cache) {
    cache = new Map();
    perNamespace.set(namespace, cache);
  }
  const missing = keys.filter(({ index }) => !cache.has(index));
  if (missing.length > 0) {
    const dir = await mkdtemp(join(tmpdir(), "pb-ledger-"));
    try {
      for (const { index, key } of missing) {
        const file = join(dir, `${index}.json`);
        await storage.get(key, file);
        cache.set(index, JSON.parse(await readFile(file, "utf8")) as LedgerEntry);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return keys.map(({ index }) => cache.get(index) as LedgerEntry);
};

/** Atomically appends one entry: the index is the next free one, claimed by a no-overwrite create. */
const appendLedger = async (
  storage: BackupStorageAdapter,
  namespace: string,
  body: Record<string, unknown>,
): Promise<LedgerEntry> => {
  for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt++) {
    const entries = await readLedger(storage, namespace);
    const index = (entries.at(-1)?.index ?? 0) + 1;
    const entry = { ...body, index } as LedgerEntry;
    const dir = await mkdtemp(join(tmpdir(), "pb-ledger-"));
    try {
      const file = join(dir, "entry.json");
      await writeFile(file, `${JSON.stringify(entry)}\n`);
      await storage.put(indexedKey(namespace, index), file, { overwrite: false });
      return entry;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "exists")) throw error;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  throw new LeaseError("busy", `Ledger contention for ${namespace}: append did not succeed.`);
};

export type LedgerState = {
  /** Indices of entries valid under the ledger's rules. */
  valid: Set<number>;
  /** The most recent valid takeover, if any. `active` is false after a valid release. */
  current:
    | { epoch: number; active: boolean; expiresAt: number; owner: string; token: string }
    | undefined;
};

/** Pure replay of the ledger. Used by every reader and by every holder after appending. */
export const replayLedger = (entries: readonly LedgerEntry[]): LedgerState => {
  let epoch = 0;
  let active = false;
  let expiresAt = 0;
  let owner = "";
  let token = "";
  const valid = new Set<number>();
  for (const entry of entries) {
    let ok: boolean;
    if (entry.type === "takeover") {
      ok = entry.epoch === epoch + 1 && (!active || entry.acquiredAt >= expiresAt + SKEW_MARGIN_MS);
      if (ok) {
        epoch = entry.epoch;
        active = true;
        expiresAt = entry.expiresAt;
        owner = entry.owner;
        token = entry.token;
      }
    } else if (entry.type === "release") {
      ok = active && entry.epoch === epoch;
      if (ok) active = false;
    } else {
      ok = active && entry.epoch === epoch;
    }
    if (ok) valid.add(entry.index);
  }
  return {
    valid,
    current: epoch > 0 ? { epoch, active, expiresAt, owner, token } : undefined,
  };
};

const readState = async (ctx: LeaseContext) => {
  const entries = await readLedger(ctx.storage, ctx.namespace);
  return { entries, state: replayLedger(entries) };
};

/**
 * Confirms whether an entry appended by a holder is valid, after an "unknown" outcome. The ledger is
 * the only evidence: an object existing in storage proves nothing about publication.
 */
export const confirmLedgerEntry = async (ctx: LeaseContext, index: number): Promise<boolean> =>
  (await readStateRetrying(ctx)).valid.has(index);

/**
 * Read-only check: true while a holder's lease is active by the same rule acquisition uses. It never
 * writes, so it cannot disturb a live holder.
 */
export const namespaceLeaseHeld = async (ctx: LeaseContext): Promise<boolean> => {
  const { state } = await readState(ctx);
  return Boolean(state.current?.active && nowMs(ctx) < state.current.expiresAt + SKEW_MARGIN_MS);
};

/** Creates a lease handle. Every method re-reads the ledger, so no cached state is trusted. */
const readStateRetrying = async (ctx: LeaseContext): Promise<LedgerState> => {
  // A failed read after a successful append must not be reported as a failed write. Retry the read.
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return (await readState(ctx)).state;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};

const makeLease = (
  ctx: LeaseContext,
  info: { epoch: number; owner: string; token: string; expiresAt: number },
): Lease => ({
  ...info,
  assertHeld: async () => {
    const { state } = await readState(ctx);
    const expired = nowMs(ctx) >= info.expiresAt;
    if (expired || !state.current || !state.current.active || state.current.epoch !== info.epoch) {
      throw new LeaseError("lost", `Lease ${info.epoch} for ${ctx.namespace} is no longer held.`);
    }
  },
  record: async (body) => {
    // Fail closed past our own expiry. A takeover cannot start before expiry plus the skew margin.
    if (nowMs(ctx) >= info.expiresAt) {
      throw new LeaseError(
        "lost",
        `Lease ${info.epoch} for ${ctx.namespace} expired before this write.`,
      );
    }
    const entry = await appendLedger(ctx.storage, ctx.namespace, { ...body, epoch: info.epoch });
    let state: LedgerState;
    try {
      state = await readStateRetrying(ctx);
    } catch (error) {
      throw new LeaseError(
        "unknown",
        `Ledger entry ${entry.index} (${body.type}) was appended, but its validity could not be read: ${String(error)}`,
        entry.index,
      );
    }
    if (!state.valid.has(entry.index)) {
      throw new LeaseError("lost", `Ledger entry ${entry.index} (${body.type}) was superseded.`);
    }
    return entry;
  },
});

/**
 * Acquires the namespace lease or throws `LeaseError("busy")`. A takeover is valid only after the
 * previous lease has been released or has expired by the taker's clock.
 */
export const acquireLease = async (
  ctx: LeaseContext,
  owner: string,
  ttlMs: number,
): Promise<Lease> => {
  assertNamespace(ctx.namespace);
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("Lease TTL must be a positive integer number of milliseconds.");
  }
  const { state } = await readState(ctx);
  const now = nowMs(ctx);
  if (state.current?.active && now < state.current.expiresAt + SKEW_MARGIN_MS) {
    throw new LeaseError("busy", `Namespace ${ctx.namespace} is leased by ${state.current.owner}.`);
  }
  const epoch = (state.current?.epoch ?? 0) + 1;
  const token = randomBytes(16).toString("hex");
  const expiresAt = now + ttlMs;
  const entry = await appendLedger(ctx.storage, ctx.namespace, {
    type: "takeover",
    epoch,
    owner,
    token,
    acquiredAt: now,
    expiresAt,
  });
  const after = await readState(ctx);
  if (!after.state.valid.has(entry.index)) {
    throw new LeaseError("busy", `Namespace ${ctx.namespace} was leased concurrently.`);
  }
  return makeLease(ctx, { epoch, owner, token, expiresAt });
};

/** Releases the lease. A superseded lease cannot release the newer holder: its entry is inert. */
export const releaseLease = async (ctx: LeaseContext, lease: Lease): Promise<void> => {
  await appendLedger(ctx.storage, ctx.namespace, { type: "release", epoch: lease.epoch });
};

/** Runs `work` under the namespace lease and always attempts release. */
export const withLease = async <T>(
  ctx: LeaseContext,
  owner: string,
  ttlMs: number,
  work: (lease: Lease) => Promise<T>,
): Promise<T> => {
  const lease = await acquireLease(ctx, owner, ttlMs);
  try {
    return await work(lease);
  } finally {
    await releaseLease(ctx, lease).catch(() => undefined);
  }
};
