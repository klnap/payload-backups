import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNamespace, type BackupStorageAdapter } from "./storage.js";

/**
 * Coordination state: the single authority for namespace state.
 *
 * Model. The authoritative state is a bounded JSON object per version, `<ns>/state/<version>.json`.
 * Version V+1 is written only by creating that object with a no-overwrite put, so at most one
 * writer can create it. That create is a compare-and-swap on the version number. A writer reads the
 * highest version, computes the next state, and creates V+1. If V+1 exists, another writer won: the
 * writer re-reads and recomputes. Nothing is ever overwritten.
 *
 * Authority. Every write re-checks the lease (epoch and token) against the freshest version it reads,
 * inside the same create loop. A superseded holder either fails its create or is rejected on the
 * re-check, so it cannot publish or delete, even if its storage writes succeed.
 *
 * Reads. A read lists the state prefix, takes the highest version, and fetches it. Cost depends on
 * the retained versions and the size of one state object, never on the number of past writes.
 *
 * Retention. After a successful create at V, versions up to V-9 are deleted. Readers use only the
 * highest version and writers create only above it, so a deleted version is never needed again.
 *
 * Timing assumption: lease expiry uses the clocks of the runners. Clock skew shorter than
 * `SKEW_MARGIN_MS` is required. A holder that is delayed beyond its reservation deadline must stop
 * uploading (enforced by `reservedUntil`). Its in-flight bytes are then counted by listing, and only
 * while they are physically present.
 */

export class LeaseError extends Error {
  /** "unknown": a state version may have been written, but the outcome could not be read. */
  readonly code: "busy" | "lost" | "unknown" | "unsafe-storage";
  /** The state version the failed write was trying to create, when known. */
  readonly version: number | undefined;

  constructor(code: LeaseError["code"], message: string, version?: number) {
    super(message);
    this.name = "LeaseError";
    this.code = code;
    this.version = version;
  }
}

export type LeaseRecord = {
  owner: string;
  token: string;
  acquiredAt: number;
  expiresAt: number;
  released: boolean;
};

/** A snapshot's state. Committed snapshots that are fully deleted have no entry at all. */
export type SnapshotState =
  | { status: "reserved"; createdAt: number; bytes: number; reservedUntil: number; pinned: boolean }
  | {
      status: "committed";
      createdAt: number;
      bytes: number;
      manifestSha256: string;
      pinned: boolean;
    }
  | { status: "deleting"; createdAt: number; bytes: number; pinned: boolean };

export type NamespaceState = {
  /** Random per write. Lets an ambiguous create be confirmed by reading the version back. */
  changeId: string;
  /** changeId of the version this one was computed from. Links versions into one chain. */
  prevChangeId: string;
  epoch: number;
  lease: LeaseRecord | undefined;
  snapshots: Record<string, SnapshotState>;
};

/** A change applied under the lease. The lease check always runs before the change. */
export type StateChange =
  | { type: "reserve"; snapshotId: string; bytes: number; reservedUntil: number }
  | { type: "commit"; snapshotId: string; manifestSha256: string; bytes: number }
  | { type: "abort"; snapshotId: string }
  | { type: "delete"; snapshotId: string }
  | { type: "purge"; snapshotId: string }
  | { type: "pin"; snapshotId: string; pinned: boolean };

/** Checked against the freshest state inside the write loop. Throw to refuse the write. */
export type StateGuard = (state: NamespaceState) => Promise<void>;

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
   * Applies a change under this lease as the next state version. Throws `LeaseError("lost")` if the
   * lease was superseded or expired, and `LeaseError("unknown")` if the outcome cannot be confirmed.
   */
  record: (change: StateChange, guard?: StateGuard) => Promise<void>;
};

const MAX_WRITE_ATTEMPTS = 64;
const READ_ATTEMPTS = 3;
/** Versions kept behind the highest one: V-8..V. */
const RETAINED_VERSIONS = 9;
/**
 * Extra margin a taker must wait beyond the previous expiry. It covers bounded clock skew between
 * runners. A taker whose clock runs ahead by more than this margin can still break fencing.
 */
export const SKEW_MARGIN_MS = 60_000;
const nowMs = (ctx: LeaseContext) => (ctx.now ?? (() => new Date()))().getTime();
const stateKey = (ns: string, version: number) =>
  `${ns}/state/${String(version).padStart(12, "0")}.json`;
const versionPattern = (ns: string) => new RegExp(`^${ns}/state/(\\d{12})\\.json$`);

const emptyState = (): NamespaceState => ({
  changeId: "",
  prevChangeId: "",
  epoch: 0,
  lease: undefined,
  snapshots: {},
});

const parseState = (text: string): NamespaceState => {
  const value = JSON.parse(text) as Partial<NamespaceState>;
  if (
    typeof value.changeId !== "string" ||
    typeof value.prevChangeId !== "string" ||
    !Number.isSafeInteger(value.epoch) ||
    typeof value.snapshots !== "object" ||
    value.snapshots === null
  ) {
    throw new Error("Malformed coordination state.");
  }
  return value as NamespaceState;
};

const loadVersion = async (
  storage: BackupStorageAdapter,
  namespace: string,
  version: number,
): Promise<NamespaceState> => {
  const dir = await mkdtemp(join(tmpdir(), "pb-state-"));
  try {
    const file = join(dir, "state.json");
    await storage.get(stateKey(namespace, version), file);
    return parseState(await readFile(file, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const readLatest = async (
  storage: BackupStorageAdapter,
  namespace: string,
): Promise<{ version: number; state: NamespaceState }> => {
  const pattern = versionPattern(namespace);
  let latest = 0;
  for await (const object of storage.list(`${namespace}/state/`)) {
    const match = pattern.exec(object.key);
    if (match) latest = Math.max(latest, Number(match[1]));
  }
  if (latest === 0) return { version: 0, state: emptyState() };
  return { version: latest, state: await loadVersion(storage, namespace, latest) };
};

/**
 * Reads the highest state version. A version pruned between the listing and the fetch is a normal
 * race, so the read is retried; a read that keeps failing is thrown, never assumed to be empty.
 */
export const readState = async (
  storage: BackupStorageAdapter,
  namespace: string,
): Promise<{ version: number; state: NamespaceState }> => {
  assertNamespace(namespace);
  let lastError: unknown;
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    try {
      return await readLatest(storage, namespace);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};

/**
 * Bound on one state write. It is kept below half the skew margin: a create that started before a
 * holder's expiry is aborted before any successor can take over, and an aborted create must never
 * become visible (storage contract).
 */
const WRITE_DEADLINE_MS = SKEW_MARGIN_MS / 2;

const createVersion = async (
  storage: BackupStorageAdapter,
  namespace: string,
  version: number,
  state: NamespaceState,
): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "pb-state-"));
  try {
    const file = join(dir, "state.json");
    await writeFile(file, `${JSON.stringify(state)}\n`);
    await storage.put(stateKey(namespace, version), file, {
      overwrite: false,
      signal: AbortSignal.timeout(WRITE_DEADLINE_MS),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Best effort: a failed prune leaves extra versions, never a wrong state, so its errors are ignored. */
const pruneVersions = async (
  storage: BackupStorageAdapter,
  namespace: string,
  latest: number,
): Promise<void> => {
  try {
    const pattern = versionPattern(namespace);
    for await (const object of storage.list(`${namespace}/state/`)) {
      const match = pattern.exec(object.key);
      if (match && Number(match[1]) <= latest - RETAINED_VERSIONS) {
        await storage.delete(object.key);
      }
    }
  } catch {
    // Retried by the next successful write.
  }
};

/**
 * Decides whether an ambiguous create (error after the request may have been sent) was applied.
 * Only the stored version carrying this write's change ID counts. An unreadable outcome is never
 * assumed to be a failure or a success.
 */
/**
 * Throws `LeaseError("lost")` unless version `version` (written with `changeId`) is part of the current
 * chain. Part of the chain means: it is the head, or the next version exists and links back to it.
 * A next version that does not link back, or a missing next version while the head is ahead, means the
 * write was superseded (for example, a stale create after pruning) and must not be reported as applied.
 */
const requireLinked = async (
  storage: BackupStorageAdapter,
  namespace: string,
  version: number,
  changeId: string,
): Promise<void> => {
  const head = await readState(storage, namespace);
  if (head.version === version) return;
  const next = await storage.stat(stateKey(namespace, version + 1));
  if (next) {
    const successor = await loadVersion(storage, namespace, version + 1);
    if (successor.prevChangeId === changeId) return;
  }
  throw new LeaseError(
    "lost",
    `State version ${version} of ${namespace} is not part of the current chain: a successor does not link to it.`,
  );
};

const confirmVersion = async (
  storage: BackupStorageAdapter,
  namespace: string,
  version: number,
  changeId: string,
): Promise<boolean> => {
  try {
    const latest = await readState(storage, namespace);
    if (latest.version < version) return false;
    const written =
      latest.version === version ? latest.state : await loadVersion(storage, namespace, version);
    return written.changeId === changeId;
  } catch (error) {
    throw new LeaseError(
      "unknown",
      `State version ${version} of ${namespace} may have been written, but its outcome could not be read: ${String(error)}`,
      version,
    );
  }
};

/**
 * Applies `apply` to the freshest state and creates the next version. Returns the written state, or
 * undefined when `apply` makes no change. A lost create race re-reads and recomputes.
 */
const transition = async (
  storage: BackupStorageAdapter,
  namespace: string,
  apply: (state: NamespaceState) => Promise<NamespaceState | undefined>,
  beforeCreate?: () => void,
): Promise<NamespaceState | undefined> => {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const { version, state } = await readState(storage, namespace);
    const draft = await apply(state);
    if (!draft) return undefined;
    const next: NamespaceState = {
      ...draft,
      changeId: randomBytes(16).toString("hex"),
      prevChangeId: state.changeId,
    };
    // Checked as late as possible: a stall between this check and the create is bounded by WRITE_DEADLINE_MS.
    beforeCreate?.();
    try {
      await createVersion(storage, namespace, version + 1, next);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "exists") continue;
      if (await confirmVersion(storage, namespace, version + 1, next.changeId)) {
        await requireLinked(storage, namespace, version + 1, next.changeId);
        await pruneVersions(storage, namespace, version + 1);
        return next;
      }
      throw error;
    }
    // A create can succeed after a stalled writer's successors already pruned its version number. The
    // chain check rejects such a version: it must be linked to by the next version, or be the head.
    await requireLinked(storage, namespace, version + 1, next.changeId);
    await pruneVersions(storage, namespace, version + 1);
    return next;
  }
  throw new LeaseError("busy", `State contention for ${namespace}: write did not succeed.`);
};

const holds = (state: NamespaceState, info: { epoch: number; token: string }): boolean =>
  state.epoch === info.epoch &&
  state.lease !== undefined &&
  !state.lease.released &&
  state.lease.token === info.token;

const applyChange = (
  state: NamespaceState,
  change: StateChange,
  now: number,
): NamespaceState | undefined => {
  const snapshots = { ...state.snapshots };
  const id = change.snapshotId;
  const prior = snapshots[id];
  switch (change.type) {
    case "reserve":
      snapshots[id] = {
        status: "reserved",
        createdAt: now,
        bytes: change.bytes,
        reservedUntil: change.reservedUntil,
        pinned: false,
      };
      break;
    case "commit":
      // Already published: a second writer must not apply the same commit again.
      if (prior?.status === "committed") return undefined;
      snapshots[id] = {
        status: "committed",
        createdAt: prior?.createdAt ?? now,
        bytes: change.bytes,
        manifestSha256: change.manifestSha256,
        pinned: prior?.pinned ?? false,
      };
      break;
    case "abort":
      if (prior?.status !== "reserved") return undefined;
      delete snapshots[id];
      break;
    case "delete":
      if (prior?.status !== "committed") return undefined;
      snapshots[id] = {
        status: "deleting",
        createdAt: prior.createdAt,
        bytes: prior.bytes,
        pinned: prior.pinned,
      };
      break;
    case "purge":
      if (prior?.status !== "deleting") return undefined;
      delete snapshots[id];
      break;
    case "pin":
      if (prior?.status !== "committed") return undefined;
      snapshots[id] = { ...prior, pinned: change.pinned };
      break;
  }
  return { ...state, snapshots };
};

/**
 * Read-only check: true while a holder's lease is active by the same rule acquisition uses. It never
 * writes, so it cannot disturb a live holder.
 */
export const namespaceLeaseHeld = async (ctx: LeaseContext): Promise<boolean> => {
  const { state } = await readState(ctx.storage, ctx.namespace);
  return Boolean(
    state.lease && !state.lease.released && nowMs(ctx) < state.lease.expiresAt + SKEW_MARGIN_MS,
  );
};

const makeLease = (
  ctx: LeaseContext,
  info: { epoch: number; owner: string; token: string; expiresAt: number },
): Lease => ({
  ...info,
  assertHeld: async () => {
    const { state } = await readState(ctx.storage, ctx.namespace);
    if (nowMs(ctx) >= info.expiresAt || !holds(state, info)) {
      throw new LeaseError("lost", `Lease ${info.epoch} for ${ctx.namespace} is no longer held.`);
    }
  },
  record: async (change, guard) => {
    const refuseIfExpired = () => {
      if (nowMs(ctx) >= info.expiresAt) {
        throw new LeaseError(
          "lost",
          `Lease ${info.epoch} for ${ctx.namespace} expired before ${change.type}.`,
        );
      }
    };
    await transition(
      ctx.storage,
      ctx.namespace,
      async (state) => {
        // Fail closed past our own expiry, and refuse when a newer epoch or another token holds the lease.
        if (nowMs(ctx) >= info.expiresAt || !holds(state, info)) {
          throw new LeaseError(
            "lost",
            `Lease ${info.epoch} for ${ctx.namespace} is expired or superseded; ${change.type} refused.`,
          );
        }
        await guard?.(state);
        return applyChange(state, change, nowMs(ctx));
      },
      refuseIfExpired,
    );
  },
});

/**
 * Acquires the namespace lease or throws `LeaseError("busy")`. A takeover is valid only after the
 * previous lease has been released or has expired by the taker's clock plus the skew margin.
 */
export const acquireLease = async (
  ctx: LeaseContext,
  owner: string,
  ttlMs: number,
): Promise<Lease> => {
  if (ctx.storage.coordinationSafe !== true) {
    // Fail closed before any write: the adapter does not guarantee that a late or abandoned create
    // cannot become visible after takeover. Read-only operations are not affected.
    throw new LeaseError(
      "unsafe-storage",
      `Storage adapter "${ctx.storage.name}" does not guarantee coordination safety, so backup mutations are refused. Use an adapter whose conditional writes are verified for this protocol.`,
    );
  }
  assertNamespace(ctx.namespace);
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("Lease TTL must be a positive integer number of milliseconds.");
  }
  const token = randomBytes(16).toString("hex");
  const written = await transition(ctx.storage, ctx.namespace, async (state) => {
    const now = nowMs(ctx);
    if (state.lease && !state.lease.released && now < state.lease.expiresAt + SKEW_MARGIN_MS) {
      throw new LeaseError("busy", `Namespace ${ctx.namespace} is leased by ${state.lease.owner}.`);
    }
    return {
      ...state,
      epoch: state.epoch + 1,
      lease: { owner, token, acquiredAt: now, expiresAt: now + ttlMs, released: false },
    };
  });
  if (!written?.lease) {
    throw new LeaseError("busy", `Namespace ${ctx.namespace} was leased concurrently.`);
  }
  return makeLease(ctx, {
    epoch: written.epoch,
    owner,
    token,
    expiresAt: written.lease.expiresAt,
  });
};

/** Releases the lease. A superseded lease cannot release the newer holder: it makes no change. */
export const releaseLease = async (ctx: LeaseContext, lease: Lease): Promise<void> => {
  await transition(ctx.storage, ctx.namespace, async (state) => {
    if (!holds(state, lease) || !state.lease) return undefined;
    return { ...state, lease: { ...state.lease, released: true } };
  });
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
