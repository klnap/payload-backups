import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNamespace, type BackupStorageAdapter, BackupStorageError } from "./storage.js";
import { normalizeRetentionPolicy, type RetentionPolicy } from "./retention.js";

/**
 * Coordination state: one authoritative object, `<ns>/coordination/state.json`.
 *
 * Writes. A change reads the object and its ETag, computes the next state, and replaces the object with
 * If-Match on that ETag. The first state is created with no-overwrite. Every write carries a fresh random
 * `changeId`, so identical content never repeats an ETag (no ABA). The object is never deleted, so no
 * version number is ever reused and nothing can be resurrected.
 *
 * Ambiguity. A write whose outcome the caller did not receive (error, timeout, abort, lost response) may
 * still commit later, because it only needs the object to still carry its base ETag. The caller therefore
 * resolves it from the authoritative object, not from a timer:
 * - if the object's history (its `changeId` and the `recent` ids before it) contains the write's id, the
 *   write was applied;
 * - if the history reaches the write's base and the next id is not the write's, another change took the
 *   base's place, so the write is not applied and can never apply (its ETag no longer exists);
 * - if the base is still the head, the write could still commit. The resolver first replaces the base
 *   with a no-op state (fence), which makes the write impossible for good, then reads again;
 * - if the history no longer reaches the base, the outcome is `unknown` and the caller must not assume
 *   either result.
 *
 * Authority. Every change re-checks the lease (epoch and token) against the object it is about to replace.
 * A superseded holder's write fails its ETag condition or is refused on that check. Fencing therefore does
 * not depend on any clock.
 *
 * Reads. One GET of the object. Its size is proportional to live snapshots and open reservations, not to
 * history: committed-and-deleted snapshots are removed from it.
 *
 * Time. Clocks only bound liveness: a lease can be taken over after its expiry plus `SKEW_MARGIN_MS`, and a
 * holder refuses to start a write after its own expiry. A wrong clock can delay or refuse work; it cannot
 * let a superseded holder change the state.
 */

export class LeaseError extends Error {
  /** "unknown": the write may or may not have been applied and the state could not decide it. */
  readonly code:
    | "busy"
    | "lost"
    | "unknown"
    | "unsafe-storage"
    | "missing-state"
    | "migration-required"
    | "retention-policy-required"
    | "retention-policy-conflict"
    | "retention-policy-revision";

  constructor(code: LeaseError["code"], message: string) {
    super(message);
    this.name = "LeaseError";
    this.code = code;
  }
}

type LeaseRecord = {
  owner: string;
  token: string;
  acquiredAt: number;
  expiresAt: number;
  released: boolean;
};

/** A snapshot's state. Committed snapshots that are fully deleted have no entry at all. */
export type SnapshotState =
  | {
      status: "reserved";
      createdAt: number;
      /** Size charged until resolved, whether or not the artifact has landed. */
      bytes: number;
      /** Upload deadline. Expiry does not release `bytes`: only a resolution does. */
      reservedUntil: number;
      pinned: boolean;
      /** Manifest text, so a recovering holder can finish the snapshot. Absent: a landed artifact stays charged. */
      manifest?: string;
    }
  | PublishedSnapshot
  | { status: "deleting"; createdAt: number; bytes: number; pinned: boolean };

type PublishedSnapshot = {
  createdAt: number;
  committedAt?: number;
  bytes: number;
  manifestSha256: string;
  pinned: boolean;
} & ({ status: "committed"; restoreHold?: never } | { status: "restoring"; restoreHold: string });

export const isPublishedSnapshot = (entry?: SnapshotState): entry is PublishedSnapshot =>
  entry?.status === "committed" || entry?.status === "restoring";

export type RestoreReport = {
  snapshotId: string;
  completedAt: number;
  durationMs: number;
  bytes: number;
};

export type NamespaceState = {
  /** Version 2 changes use a versioned changeId so published 0.2.0 readers fail closed. */
  protocolVersion?: 2;
  /** Normalized namespace-wide policy. Absent only before explicit adoption of a legacy namespace. */
  retentionPolicy?: Required<RetentionPolicy>;
  /** Monotonic policy revision, starting at 1 on initialization or adoption. */
  retentionRevision?: number;
  /** Random per write. Identifies this write in the object and in later writes' `recent` history. */
  changeId: string;
  /** changeIds of the states before this one, newest first. "" stands for "no object yet". */
  recent: string[];
  epoch: number;
  lease: LeaseRecord | undefined;
  snapshots: Record<string, SnapshotState>;
  lastRestore?: RestoreReport;
};

/** A change applied under the lease. The lease check always runs before the change. */
export type StateChange =
  | { type: "reserve"; snapshotId: string; bytes: number; reservedUntil: number; manifest?: string }
  | { type: "commit"; snapshotId: string; manifestSha256: string; bytes: number }
  | { type: "abort"; snapshotId: string }
  | { type: "delete"; snapshotId: string }
  | { type: "purge"; snapshotId: string }
  | { type: "hold-restore"; snapshotId: string; token: string }
  | { type: "pin"; snapshotId: string; pinned: boolean }
  | { type: "retention-policy"; policy: Required<RetentionPolicy>; revision: number };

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
  /** Checks the namespace policy and returns the revision protected by this lease. */
  assertRetentionPolicy: (policy: RetentionPolicy) => Promise<number>;
  /**
   * Applies a change under this lease. Resolves true when the change was written, and false when the state
   * refuses it (for example, a commit with no open reservation); nothing is written then. Throws
   * `LeaseError("lost")` if the lease was superseded or expired, and `LeaseError("unknown")` if the outcome
   * cannot be decided from the authoritative state.
   */
  record: (change: StateChange, guard?: StateGuard) => Promise<boolean>;
};

const MAX_WRITE_ATTEMPTS = 64;
const READ_ATTEMPTS = 3;
const RESOLVE_ATTEMPTS = 8;
/** changeIds kept behind the head. A write is resolved exactly while its base is within this history. */
const RECENT_CHANGES = 16;
/**
 * Extra margin a taker must wait beyond the previous expiry. It covers bounded clock skew between
 * runners. It bounds liveness only: fencing does not depend on it.
 */
export const SKEW_MARGIN_MS = 60_000;
/** Bound on one state write. A longer write is abandoned and resolved from the object, not assumed to fail. */
const WRITE_DEADLINE_MS = SKEW_MARGIN_MS / 2;
const STATE_KEY_SUFFIX = "coordination/state.json";
/** Snapshot IDs, which name the object keys of snapshots: `<ns>/snapshots/<id>/...`. */
export const SNAPSHOT_ID = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z_[a-f0-9]{8}$/;

const nowMs = (ctx: LeaseContext) => (ctx.now ?? (() => new Date()))().getTime();
const stateKey = (ns: string) => `${ns}/${STATE_KEY_SUFFIX}`;
const newChangeId = () => randomBytes(16).toString("hex");
const newVersion2ChangeId = () => `v2-${randomBytes(16).toString("hex")}`;

const emptyState = (): NamespaceState => ({
  changeId: "",
  recent: [],
  epoch: 0,
  lease: undefined,
  snapshots: {},
});

/** A byte count, timestamp or epoch: a non-negative safe integer. Anything else fails closed in admission. */
const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && (value as number) >= 0;

const validLease = (lease: unknown): boolean => {
  const l = lease as Record<string, unknown> | null;
  return (
    typeof l === "object" &&
    l !== null &&
    typeof l.owner === "string" &&
    l.owner.length > 0 &&
    typeof l.token === "string" &&
    l.token.length > 0 &&
    isCount(l.acquiredAt) &&
    isCount(l.expiresAt) &&
    (l.expiresAt as number) >= (l.acquiredAt as number) &&
    typeof l.released === "boolean"
  );
};

const validSnapshot = (entry: unknown): boolean => {
  const e = entry as Record<string, unknown> | null;
  if (typeof e !== "object" || e === null) return false;
  if (typeof e.pinned !== "boolean" || !isCount(e.createdAt) || !isCount(e.bytes)) return false;
  if (e.status === "restoring") {
    if (typeof e.restoreHold !== "string" || !/^[a-f0-9]{32}$/.test(e.restoreHold)) return false;
  } else if (e.restoreHold !== undefined) return false;
  switch (e.status) {
    case "reserved":
      return (
        isCount(e.reservedUntil) && (e.manifest === undefined || typeof e.manifest === "string")
      );
    case "committed":
    case "restoring":
      return (
        typeof e.manifestSha256 === "string" &&
        /^[a-f0-9]{64}$/.test(e.manifestSha256) &&
        (e.committedAt === undefined || isCount(e.committedAt))
      );
    case "deleting":
      return true;
    default:
      return false;
  }
};

const parseState = (text: string): NamespaceState => {
  const value = JSON.parse(text) as Partial<NamespaceState>;
  const isV2 = value.protocolVersion === 2;
  const changeIdPattern = isV2 ? /^v2-[a-f0-9]{32}$/ : /^[a-f0-9]{32}$/;
  const historyIdPattern = isV2 ? /^(?:v2-[a-f0-9]{32}|[a-f0-9]{32})$/ : /^[a-f0-9]{32}$/;
  let policyValid =
    !isV2 &&
    value.protocolVersion === undefined &&
    value.retentionPolicy === undefined &&
    value.retentionRevision === undefined;
  if (isV2 && value.retentionPolicy !== undefined && value.retentionRevision !== undefined) {
    try {
      const normalized = normalizeRetentionPolicy(value.retentionPolicy);
      policyValid =
        Number.isSafeInteger(value.retentionRevision) &&
        value.retentionRevision >= 1 &&
        normalized.daily === value.retentionPolicy.daily &&
        normalized.weekly === value.retentionPolicy.weekly &&
        normalized.monthly === value.retentionPolicy.monthly;
    } catch {
      policyValid = false;
    }
  }
  const invalid = [
    (value.protocolVersion !== undefined && !isV2) ||
      typeof value.changeId !== "string" ||
      !changeIdPattern.test(value.changeId),
    !Array.isArray(value.recent) ||
      value.recent.length > RECENT_CHANGES ||
      !value.recent.every(
        (id) => typeof id === "string" && (id === "" || historyIdPattern.test(id)),
      ) ||
      new Set(value.recent).size !== value.recent.length ||
      (typeof value.changeId === "string" && value.recent.includes(value.changeId)),
    !isCount(value.epoch),
    typeof value.snapshots !== "object" ||
      value.snapshots === null ||
      !Object.entries(value.snapshots).every(
        ([id, entry]) => SNAPSHOT_ID.test(id) && validSnapshot(entry),
      ),
    value.lease !== undefined && !validLease(value.lease),
    value.lastRestore !== undefined && !validRestoreReport(value.lastRestore),
    !policyValid,
  ];
  if (invalid.some(Boolean)) {
    throw new Error("Malformed coordination state.");
  }
  return value as NamespaceState;
};

const validRestoreReport = (report: unknown): boolean => {
  if (typeof report !== "object" || report === null) return false;
  const { snapshotId, completedAt, durationMs, bytes } = report as Record<string, unknown>;
  return (
    typeof snapshotId === "string" &&
    SNAPSHOT_ID.test(snapshotId) &&
    isCount(completedAt) &&
    isCount(durationMs) &&
    isCount(bytes)
  );
};

/** The authoritative object and its ETag. `etag` is undefined while no object exists. */
export type Head = { etag: string | undefined; state: NamespaceState };

/** changeIds from the head back to the oldest kept state. Absence is the sentinel "". */
const historyOf = (head: Head): string[] =>
  head.etag === undefined ? [""] : [head.state.changeId, ...head.state.recent];

/** One GET of the authoritative object, retried on transient failure. An absent object reads as empty only at bootstrap. */
export const readState = async (
  storage: BackupStorageAdapter,
  namespace: string,
): Promise<Head> => {
  assertNamespace(namespace);
  let lastError: unknown;
  for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
    try {
      return await readObject(storage, namespace);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};

/**
 * True when a snapshot object of this namespace exists. Keys under `<ns>/snapshots/` that are not snapshot IDs
 * belong to nested namespaces, and are ignored.
 */
const hasSnapshotObjects = async (storage: BackupStorageAdapter, namespace: string) => {
  const prefix = `${namespace}/snapshots/`;
  for await (const object of storage.list(prefix)) {
    if (!object.key.startsWith(prefix)) continue;
    if (SNAPSHOT_ID.test(object.key.slice(prefix.length).split("/")[0] ?? "")) return true;
  }
  return false;
};

const readObject = async (storage: BackupStorageAdapter, namespace: string): Promise<Head> => {
  const dir = await mkdtemp(join(tmpdir(), "pb-state-"));
  try {
    const file = join(dir, "state.json");
    let info: { etag?: string };
    try {
      info = await storage.get(stateKey(namespace), file);
    } catch (error) {
      if (error instanceof BackupStorageError && error.code === "not-found") {
        // Snapshot objects without a state object would all look orphaned. Refuse, and remove nothing.
        if (await hasSnapshotObjects(storage, namespace)) {
          throw new LeaseError(
            "missing-state",
            `Coordination state for ${namespace} is missing, but snapshot objects exist. Nothing is changed; restore the state object first.`,
          );
        }
        return { etag: undefined, state: emptyState() };
      }
      throw error;
    }
    if (info.etag === undefined) {
      throw new Error(`Storage adapter "${storage.name}" returned no ETag for coordination state.`);
    }
    return { etag: info.etag, state: parseState(await readFile(file, "utf8")) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Creates the object when `etag` is undefined, otherwise replaces it only while its ETag still matches. */
const writeState = async (
  storage: BackupStorageAdapter,
  namespace: string,
  state: NamespaceState,
  etag: string | undefined,
): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "pb-state-"));
  try {
    const file = join(dir, "state.json");
    await writeFile(file, `${JSON.stringify(state)}\n`);
    const signal = AbortSignal.timeout(WRITE_DEADLINE_MS);
    await storage.put(
      stateKey(namespace),
      file,
      etag === undefined ? { overwrite: false, signal } : { ifMatch: etag, signal },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** A definite refusal: the object was not written. Any other failure may still have written it. */
const isRefused = (error: unknown): boolean =>
  error instanceof BackupStorageError &&
  (error.code === "exists" || error.code === "changed" || error.code === "locked");

const fenced = (state: NamespaceState): NamespaceState => ({
  ...state,
  ...(state.protocolVersion === 2 ? { protocolVersion: 2 as const } : {}),
  changeId: state.protocolVersion === 2 ? newVersion2ChangeId() : newChangeId(),
  recent: [state.changeId, ...state.recent].slice(0, RECENT_CHANGES),
});

/**
 * Decides an ambiguous write from the authoritative object. Returns true when the write is applied and
 * false when it is not, and it can never apply afterwards: its base ETag is no longer the object's.
 */
const resolveWrite = async (
  storage: BackupStorageAdapter,
  namespace: string,
  changeId: string,
  base: Head,
): Promise<boolean> => {
  const baseChange = base.etag === undefined ? "" : base.state.changeId;
  const unknown = (reason: string) =>
    new LeaseError("unknown", `Outcome of a write to ${namespace} is unknown: ${reason}`);
  for (let attempt = 0; attempt < RESOLVE_ATTEMPTS; attempt++) {
    const head = await readState(storage, namespace).catch((error: unknown) => {
      throw unknown(String(error));
    });
    const history = historyOf(head);
    if (history.includes(changeId)) return true;
    const at = history.indexOf(baseChange);
    if (at < 0) throw unknown("the history no longer reaches the base state");
    if (at > 0) return false;
    // The base is still the head: the write could still commit. A fence replaces the base for good.
    await writeState(storage, namespace, fenced(head.state), head.etag).catch(() => undefined);
  }
  throw unknown("the base state kept being the head while fencing");
};

/**
 * Applies `apply` to the freshest state and replaces the object with the result. Returns the written
 * state, or undefined when `apply` makes no change. A refused write re-reads and recomputes.
 */
const transition = async (
  storage: BackupStorageAdapter,
  namespace: string,
  apply: (state: NamespaceState) => Promise<NamespaceState | undefined>,
  beforeWrite?: () => void,
  options: { preserveLegacy?: boolean } = {},
): Promise<NamespaceState | undefined> => {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const head = await readState(storage, namespace);
    const draft = await apply(head.state);
    if (!draft) return undefined;
    const protocolVersion =
      (options.preserveLegacy && head.state.protocolVersion === undefined) ||
      (head.etag !== undefined &&
        head.state.protocolVersion === undefined &&
        draft.protocolVersion !== 2)
        ? undefined
        : (2 as const);
    const next: NamespaceState = {
      ...draft,
      ...(protocolVersion === undefined ? { protocolVersion: undefined } : { protocolVersion }),
      changeId: protocolVersion === undefined ? newChangeId() : newVersion2ChangeId(),
      recent: historyOf(head).slice(0, RECENT_CHANGES),
    };
    if (next.protocolVersion === undefined) delete next.protocolVersion;
    parseState(JSON.stringify(next));
    // Checked as late as possible: a stall between this check and the write is bounded by WRITE_DEADLINE_MS.
    beforeWrite?.();
    try {
      await writeState(storage, namespace, next, head.etag);
      return next;
    } catch (error) {
      if (isRefused(error)) continue;
      if (await resolveWrite(storage, namespace, next.changeId, head)) return next;
    }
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
  if (change.type === "retention-policy") {
    return {
      ...state,
      protocolVersion: 2,
      retentionPolicy: change.policy,
      retentionRevision: change.revision,
    };
  }
  const snapshots = { ...state.snapshots };
  const id = change.snapshotId;
  const prior = snapshots[id];
  switch (change.type) {
    case "reserve":
      if (prior?.status === "restoring") return undefined;
      snapshots[id] = {
        status: "reserved",
        createdAt: now,
        bytes: change.bytes,
        reservedUntil: change.reservedUntil,
        pinned: false,
        manifest: change.manifest,
      };
      break;
    case "commit":
      // Already published: a second writer must not apply the same commit again.
      if (isPublishedSnapshot(prior)) return undefined;
      // Publication requires this holder's reservation: a commit without one would publish unreserved bytes.
      if (prior?.status !== "reserved") return undefined;
      snapshots[id] = {
        status: "committed",
        createdAt: prior?.createdAt ?? now,
        committedAt: now,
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
      if (!isPublishedSnapshot(prior)) return undefined;
      snapshots[id] = { ...prior, pinned: change.pinned };
      break;
    case "hold-restore":
      if (prior?.status !== "committed") return undefined;
      snapshots[id] = { ...prior, status: "restoring", restoreHold: change.token };
      break;
  }
  return { ...state, snapshots };
};

/** Releasing a specific claim may race a mutation. CAS preserves changes made by either writer. */
export const clearRestoreHold = async (
  ctx: LeaseContext,
  snapshotId: string,
  token: string,
  report?: RestoreReport,
): Promise<boolean> => {
  if (ctx.storage.coordinationSafe !== true) {
    throw new LeaseError(
      "unsafe-storage",
      "Releasing a restore hold requires safe conditional writes.",
    );
  }
  const updated = await transition(ctx.storage, ctx.namespace, async (state) => {
    const snapshot = state.snapshots[snapshotId];
    if (snapshot?.status !== "restoring" || snapshot.restoreHold !== token) return undefined;
    const snapshots = {
      ...state.snapshots,
      [snapshotId]: { ...snapshot, status: "committed" as const, restoreHold: undefined },
    };
    const lastRestore =
      report && report.completedAt >= (state.lastRestore?.completedAt ?? 0)
        ? report
        : state.lastRestore;
    return { ...state, snapshots, lastRestore };
  });
  return updated !== undefined;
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
  assertRetentionPolicy: async (input) => {
    const expected = normalizeRetentionPolicy(input);
    const { state } = await readState(ctx.storage, ctx.namespace);
    if (nowMs(ctx) >= info.expiresAt || !holds(state, info)) {
      throw new LeaseError("lost", `Lease ${info.epoch} for ${ctx.namespace} is no longer held.`);
    }
    if (!state.retentionPolicy || state.retentionRevision === undefined) {
      throw new LeaseError(
        "retention-policy-required",
        `Namespace ${ctx.namespace} has no adopted retention policy. Run payload-backups retention-policy adopt --yes with the intended PAYLOAD_BACKUPS_RETENTION value before creating backups or pruning.`,
      );
    }
    if (!sameRetentionPolicy(state.retentionPolicy, expected)) {
      throw new LeaseError(
        "retention-policy-conflict",
        `Retention policy conflict for ${ctx.namespace}: namespace revision ${state.retentionRevision} is ${formatRetentionPolicy(state.retentionPolicy)}, but this runner uses ${formatRetentionPolicy(expected)}. Align its configuration or deliberately change the namespace policy.`,
      );
    }
    return state.retentionRevision;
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
    const written = await transition(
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
    return written !== undefined;
  },
});

/**
 * Acquires the namespace lease or throws `LeaseError("busy")`. A takeover is valid only after the
 * previous lease has been released or has expired by the taker's clock plus the skew margin.
 */
export type LeaseAcquireOptions = {
  /** If this is a brand-new namespace, establish this policy (or the defaults) atomically. */
  retentionPolicy?: RetentionPolicy;
  /** Used only by explicit policy adoption to hold an old-format namespace while upgrading it. */
  allowLegacyMigration?: boolean;
};

const sameRetentionPolicy = (a: RetentionPolicy, b: RetentionPolicy): boolean => {
  const left = normalizeRetentionPolicy(a);
  const right = normalizeRetentionPolicy(b);
  return (
    left.daily === right.daily && left.weekly === right.weekly && left.monthly === right.monthly
  );
};

const formatRetentionPolicy = (policy: RetentionPolicy): string => {
  const p = normalizeRetentionPolicy(policy);
  return `daily=${p.daily}, weekly=${p.weekly}, monthly=${p.monthly}`;
};

export type RetentionPolicyState = {
  policy?: Required<RetentionPolicy>;
  revision?: number;
  protocolVersion: 1 | 2;
};

export const getRetentionPolicy = async (ctx: LeaseContext): Promise<RetentionPolicyState> => {
  const { state } = await readState(ctx.storage, ctx.namespace);
  return {
    ...(state.retentionPolicy && { policy: state.retentionPolicy }),
    ...(state.retentionRevision !== undefined && { revision: state.retentionRevision }),
    protocolVersion: state.protocolVersion === 2 ? 2 : 1,
  };
};

export const acquireLease = async (
  ctx: LeaseContext,
  owner: string,
  ttlMs: number,
  options: LeaseAcquireOptions = {},
): Promise<Lease> => {
  if (ctx.storage.coordinationSafe !== true) {
    // Fail closed before any write: the adapter does not guarantee that an abandoned write cannot land
    // after the caller has concluded it did not apply. Read-only operations are not affected.
    throw new LeaseError(
      "unsafe-storage",
      `Storage adapter "${ctx.storage.name}" does not guarantee coordination safety, so backup mutations are refused. Use an adapter whose conditional writes are verified for this protocol.`,
    );
  }
  assertNamespace(ctx.namespace);
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("Lease TTL must be a positive integer number of milliseconds.");
  }
  const requestedPolicy =
    options.retentionPolicy && normalizeRetentionPolicy(options.retentionPolicy);
  const token = randomBytes(16).toString("hex");
  const written = await transition(
    ctx.storage,
    ctx.namespace,
    async (state) => {
      const now = nowMs(ctx);
      const isUninitialized = state.changeId === "" && state.epoch === 0 && !state.lease;
      if (state.protocolVersion !== 2 && !isUninitialized && !options.allowLegacyMigration) {
        throw new LeaseError(
          "migration-required",
          `Namespace ${ctx.namespace} uses the legacy coordination format. Run payload-backups retention-policy adopt --yes once before mutating this namespace; older runners must then be retired.`,
        );
      }
      if (state.lease && !state.lease.released && now < state.lease.expiresAt + SKEW_MARGIN_MS) {
        throw new LeaseError(
          "busy",
          `Namespace ${ctx.namespace} is leased by ${state.lease.owner}.`,
        );
      }
      const next: NamespaceState = {
        ...state,
        epoch: state.epoch + 1,
        lease: { owner, token, acquiredAt: now, expiresAt: now + ttlMs, released: false },
      };
      if (isUninitialized) {
        // Explicit adoption must first acquire a valid legacy-shaped lease, then commit the
        // operator's selected policy in the following fenced write. Seeding defaults here would
        // either conflict with the selected policy or create a v1 state carrying v2-only fields.
        if (!options.allowLegacyMigration) {
          next.protocolVersion = 2;
          next.retentionPolicy = requestedPolicy ?? normalizeRetentionPolicy();
          next.retentionRevision = 1;
        }
      } else if (
        state.retentionPolicy &&
        requestedPolicy &&
        !sameRetentionPolicy(state.retentionPolicy, requestedPolicy)
      ) {
        throw new LeaseError(
          "retention-policy-conflict",
          `Retention policy conflict for ${ctx.namespace}: namespace revision ${state.retentionRevision} is ${formatRetentionPolicy(state.retentionPolicy)}, but this runner uses ${formatRetentionPolicy(requestedPolicy)}. Align its configuration or deliberately change the namespace policy.`,
        );
      }
      return next;
    },
    undefined,
    { preserveLegacy: options.allowLegacyMigration === true },
  );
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
  options: LeaseAcquireOptions = {},
): Promise<T> => {
  const lease = await acquireLease(ctx, owner, ttlMs, options);
  try {
    return await work(lease);
  } finally {
    await releaseLease(ctx, lease).catch(() => undefined);
  }
};

/** Explicitly adopts a normalized policy and upgrades a legacy state in the same fenced write. */
export const adoptRetentionPolicy = async (
  ctx: LeaseContext,
  owner: string,
  ttlMs: number,
  input: RetentionPolicy,
): Promise<{ policy: Required<RetentionPolicy>; revision: number }> => {
  const policy = normalizeRetentionPolicy(input);
  return withLease(
    ctx,
    owner,
    ttlMs,
    async (lease) => {
      const written = await lease.record(
        { type: "retention-policy", policy, revision: 1 },
        async (state) => {
          if (state.retentionPolicy || state.retentionRevision !== undefined) {
            throw new LeaseError(
              "retention-policy-conflict",
              `Namespace ${ctx.namespace} already has a retention policy. Use retention-policy set with its current revision to change it.`,
            );
          }
        },
      );
      if (!written)
        throw new LeaseError(
          "unknown",
          `Retention policy adoption for ${ctx.namespace} was refused.`,
        );
      return { policy, revision: 1 };
    },
    { allowLegacyMigration: true },
  );
};

/** Changes an adopted policy only when the operator supplies the revision they inspected. */
export const setRetentionPolicy = async (
  ctx: LeaseContext,
  owner: string,
  ttlMs: number,
  input: RetentionPolicy,
  expectedRevision: number,
): Promise<{ policy: Required<RetentionPolicy>; revision: number }> => {
  const policy = normalizeRetentionPolicy(input);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new RangeError("Expected retention revision must be a positive safe integer.");
  }
  if (expectedRevision === Number.MAX_SAFE_INTEGER) {
    throw new RangeError(
      "Retention policy revision is exhausted and cannot be incremented safely.",
    );
  }
  return withLease(ctx, owner, ttlMs, async (lease) => {
    let revision = expectedRevision;
    const written = await lease.record(
      { type: "retention-policy", policy, revision: expectedRevision + 1 },
      async (state) => {
        if (!state.retentionPolicy || state.retentionRevision === undefined) {
          throw new LeaseError(
            "retention-policy-required",
            `Namespace ${ctx.namespace} has no policy. Adopt one before changing it.`,
          );
        }
        if (state.retentionRevision !== expectedRevision) {
          throw new LeaseError(
            "retention-policy-revision",
            `Retention policy revision changed: expected ${expectedRevision}, current revision is ${state.retentionRevision}. Run retention-policy show and retry deliberately.`,
          );
        }
        const deleting = Object.entries(state.snapshots)
          .filter(([, snapshot]) => snapshot.status === "deleting")
          .map(([id]) => id);
        if (deleting.length > 0) {
          throw new LeaseError(
            "retention-policy-revision",
            `Cannot change retention policy while deletion is in progress for ${deleting.join(", ")}. Finish the recorded deletion, then retry with the current revision.`,
          );
        }
        revision = state.retentionRevision + 1;
      },
    );
    if (!written)
      throw new LeaseError("unknown", `Retention policy update for ${ctx.namespace} was refused.`);
    return { policy, revision };
  });
};
