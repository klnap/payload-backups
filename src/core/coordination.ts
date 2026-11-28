import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupStorageAdapter } from "./storage.js";

/**
 * Namespace-wide mutual exclusion for every mutating lifecycle operation (backup, prune, delete,
 * pin changes, capacity reduction). The design uses only immutable objects, so it needs no
 * conditional writes and works on any adapter that satisfies the storage contract.
 *
 * - Lease epochs are objects `<ns>/leases/<epoch>.json`. Creating epoch E+1 is an atomic
 *   no-overwrite `put`, so at most one caller can create it. Creating it is the only way to acquire.
 * - Release writes an immutable `<epoch>.released` marker. Expiry is `expiresAt` in the epoch record.
 * - Fencing: every holder re-reads the newest epoch before each side effect and aborts with
 *   `LeaseLostError` if a newer epoch exists or its own epoch has expired. A stale holder therefore
 *   cannot start new work after takeover. It cannot undo writes it already made, which is why
 *   commit markers are immutable and written only after `assertHeld()`.
 *
 * Limit: the check and the following write are separate requests. A takeover can happen between
 * them. Commit markers and pins are immutable, so such a race cannot overwrite a committed snapshot.
 * It can still exceed capacity by one artifact. Adapters with conditional writes should close that gap.
 */

export class LeaseError extends Error {
  readonly code: "busy" | "lost";

  constructor(code: LeaseError["code"], message: string) {
    super(message);
    this.name = "LeaseError";
    this.code = code;
  }
}

export type LeaseRecord = {
  formatVersion: 1;
  epoch: number;
  owner: string;
  token: string;
  acquiredAt: string;
  expiresAt: string;
};

export type Lease = LeaseRecord & {
  /** Throws `LeaseError("lost")` unless this lease is still the newest, unexpired, and unreleased epoch. */
  assertHeld: () => Promise<void>;
};

export type LeaseContext = {
  storage: BackupStorageAdapter;
  namespace: string;
  now?: () => Date;
};

const EPOCH_KEY = /^(\d{12})\.(json|released)$/;

const epochKey = (ns: string, epoch: number) =>
  `${ns}/leases/${String(epoch).padStart(12, "0")}.json`;
const releasedKey = (ns: string, epoch: number) =>
  `${ns}/leases/${String(epoch).padStart(12, "0")}.released`;

const readJson = async (storage: BackupStorageAdapter, key: string): Promise<unknown> => {
  const dir = await mkdtemp(join(tmpdir(), "pb-lease-"));
  try {
    const file = join(dir, "record.json");
    await storage.get(key, file);
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const writeJson = async (
  storage: BackupStorageAdapter,
  key: string,
  value: unknown,
): Promise<void> => {
  const dir = await mkdtemp(join(tmpdir(), "pb-lease-"));
  try {
    const file = join(dir, "record.json");
    await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
    await storage.put(key, file, { overwrite: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const parseRecord = (value: unknown): LeaseRecord => {
  const r = value as Partial<LeaseRecord>;
  if (
    r?.formatVersion !== 1 ||
    typeof r.epoch !== "number" ||
    typeof r.owner !== "string" ||
    typeof r.token !== "string" ||
    typeof r.expiresAt !== "string"
  ) {
    throw new LeaseError("lost", "Lease record is malformed.");
  }
  return r as LeaseRecord;
};

/** Newest epoch and whether it is released. Returns epoch 0 when no lease has ever existed. */
const newestEpoch = async (ctx: LeaseContext): Promise<{ epoch: number; released: boolean }> => {
  let epoch = 0;
  let released = false;
  for await (const object of ctx.storage.list(`${ctx.namespace}/leases/`)) {
    const name = object.key.split("/").at(-1) ?? "";
    const match = EPOCH_KEY.exec(name);
    if (!match) continue;
    const value = Number(match[1]);
    if (value > epoch) {
      epoch = value;
      released = false;
    }
    if (value === epoch && match[2] === "released") {
      released = true;
    }
  }
  return { epoch, released };
};

const now = (ctx: LeaseContext) => (ctx.now ?? (() => new Date()))();

/**
 * Bounds lease bookkeeping: keeps the newest two epochs and deletes older records. Deleting old
 * epochs cannot affect fencing, which only consults the newest epoch. Failures are ignored, since
 * a leftover record costs bytes but never correctness.
 */
const KEPT_EPOCHS = 2;
const removeOldEpochs = async (ctx: LeaseContext, newest: number): Promise<void> => {
  for await (const object of ctx.storage.list(`${ctx.namespace}/leases/`)) {
    const match = EPOCH_KEY.exec(object.key.split("/").at(-1) ?? "");
    if (match && Number(match[1]) <= newest - KEPT_EPOCHS) {
      await ctx.storage.delete(object.key).catch(() => undefined);
    }
  }
};

/**
 * Acquires the namespace lease or throws `LeaseError("busy")`. Acquisition is attempted once per
 * free epoch: losing the atomic create means another runner won, so the caller must back off.
 */
export const acquireLease = async (
  ctx: LeaseContext,
  owner: string,
  ttlMs: number,
): Promise<Lease> => {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new RangeError("Lease TTL must be a positive integer number of milliseconds.");
  }
  const current = await newestEpoch(ctx);
  if (current.epoch > 0 && !current.released) {
    const record = parseRecord(await readJson(ctx.storage, epochKey(ctx.namespace, current.epoch)));
    if (Date.parse(record.expiresAt) > now(ctx).getTime()) {
      throw new LeaseError("busy", `Namespace ${ctx.namespace} is leased by ${record.owner}.`);
    }
  }
  const epoch = current.epoch + 1;
  const acquiredAt = now(ctx);
  const record: LeaseRecord = {
    formatVersion: 1,
    epoch,
    owner,
    token: randomBytes(16).toString("hex"),
    acquiredAt: acquiredAt.toISOString(),
    expiresAt: new Date(acquiredAt.getTime() + ttlMs).toISOString(),
  };
  try {
    await writeJson(ctx.storage, epochKey(ctx.namespace, epoch), record);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "exists") {
      throw new LeaseError("busy", `Namespace ${ctx.namespace} was leased concurrently.`);
    }
    throw error;
  }
  // The record is the lease only if it is still the newest epoch; another runner may have raced us.
  const check = await newestEpoch(ctx);
  if (check.epoch !== epoch) {
    throw new LeaseError("busy", `Namespace ${ctx.namespace} was leased concurrently.`);
  }
  await removeOldEpochs(ctx, epoch);
  return {
    ...record,
    assertHeld: async () => {
      const latest = await newestEpoch(ctx);
      if (
        latest.epoch !== epoch ||
        latest.released ||
        Date.parse(record.expiresAt) <= now(ctx).getTime()
      ) {
        throw new LeaseError("lost", `Lease ${epoch} for ${ctx.namespace} is no longer held.`);
      }
    },
  };
};

export const releaseLease = async (ctx: LeaseContext, lease: Lease): Promise<void> => {
  const latest = await newestEpoch(ctx);
  if (latest.epoch !== lease.epoch) {
    return; // Already superseded: nothing to release.
  }
  await writeJson(ctx.storage, releasedKey(ctx.namespace, lease.epoch), {
    formatVersion: 1,
    epoch: lease.epoch,
    releasedAt: now(ctx).toISOString(),
  }).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "exists")) throw error;
  });
};

/** Runs `work` under the namespace lease and always releases it. */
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
