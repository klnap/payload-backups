import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isPublishedSnapshot,
  namespaceLeaseHeld,
  readState,
  type SnapshotState,
} from "./coordination.js";
import { type BackupManifest, parseManifest, sha256File } from "./manifest.js";
import {
  confirmedOrphanIds,
  cleanupIncomplete,
  listSnapshotsFromState,
  type SnapshotContext,
} from "./snapshots.js";
import { assertNamespace, BackupStorageError } from "./storage.js";

/**
 * Operator view of unresolved physical storage obligations. Planning only reads storage. Applying calls
 * `cleanupIncomplete`, which holds the namespace lease and applies the protocol's own resolution rules, so this
 * module never writes state or objects itself.
 */

/** Bytes kept free while a landed artifact is committed: the reserve the backup keeps for its manifest. */
const RECONCILE_HEADROOM_BYTES = 64 * 1024;

export type ReconcileCategory =
  | "committed"
  | "pending"
  | "ambiguous"
  | "incompleteUploads"
  | "aborted"
  | "orphans"
  | "reclaimable"
  | "intervention";

export type ReconcileItem = {
  category: ReconcileCategory;
  id: string;
  /** Stored bytes for committed and orphans; charged bytes for reservations; 0 for uploads and fences. */
  bytes: number;
  detail: string;
  /** True when apply changes this item. */
  actionable: boolean;
  /** Exact operator steps. Set for intervention and for uploads that apply could not abort. */
  procedure?: string;
};

export type ReconcilePlan = {
  /** Resolved namespace copied from the storage provider for operator reporting. */
  namespace: string;
  budgetBytes?: number;
  occupiedBytes: number;
  reservedBytes: number;
  /** False when the storage adapter cannot list in-progress multipart uploads. */
  uploadsObservable: boolean;
  leaseHeld: boolean;
  items: ReconcileItem[];
  /** Deletes interrupted earlier. Apply finishes them; they are not a category, because the delete was already chosen. */
  interruptedDeletes: string[];
  /** Set when apply must not run: a live lease, or headroom that the budget cannot give. */
  refusal?: string;
};

const landedProcedure = (key: string) =>
  [
    `1. Copy the object at ${key} out of the namespace and keep the copy.`,
    "2. Compare its size and SHA-256 with the artifact entry of the reservation's manifest in coordination/state.json.",
    "3. If it is not the intended dump, move it out of the namespace after step 1, then run payload-backups reconcile --dry-run and payload-backups reconcile. The run fences the key and aborts the reservation.",
    "4. If it is the intended dump and still does not match, the manifest is wrong. Keep the copy, escalate to the maintainers, and leave the reservation charged.",
    "Never edit coordination/state.json by hand, and never delete a reservation outside this run.",
  ].join("\n");

const uploadProcedure = (key: string) =>
  `Abort the in-progress multipart upload for ${key} in the storage provider's console or with its CLI, then run payload-backups reconcile --dry-run again. Delete no other object.`;

const artifactKeyOf = (namespace: string, id: string) =>
  `${namespace}/snapshots/${id}/database.dump`;

/**
 * Whether a landed artifact matches its reservation: size and SHA-256 against the stored manifest. The check reads
 * the whole artifact, so it runs only when `verify` is requested. An unreadable manifest does not match.
 */
const landedMatches = async (
  ctx: SnapshotContext,
  key: string,
  manifestText: string | undefined,
  size: number,
): Promise<boolean> => {
  if (manifestText === undefined) return false;
  let manifest: BackupManifest;
  try {
    manifest = parseManifest(manifestText, ctx.manifestSigning);
  } catch {
    return false;
  }
  if (
    size !== manifest.artifact.size ||
    manifest.namespace !== ctx.storage.namespace ||
    manifest.artifact.key !== key ||
    artifactKeyOf(ctx.storage.namespace, manifest.snapshotId) !== key
  )
    return false;
  const dir = await mkdtemp(join(tmpdir(), "payload-backups-reconcile-"));
  try {
    const file = join(dir, "database.dump");
    await ctx.storage.get(key, file);
    return (await sha256File(file)) === manifest.artifact.sha256;
  } catch (error) {
    if (error instanceof BackupStorageError && error.code === "not-found") return false;
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const classifyReservation = async (
  ctx: SnapshotContext,
  id: string,
  entry: Extract<SnapshotState, { status: "reserved" }>,
  inputs: { leaseHeld: boolean; now: number; uploads: number; verify: boolean },
): Promise<ReconcileItem | undefined> => {
  const key = artifactKeyOf(ctx.storage.namespace, id);
  const landed = await ctx.storage.stat(key);
  if (inputs.leaseHeld && inputs.now < entry.reservedUntil) {
    return {
      category: "pending",
      id,
      bytes: entry.bytes,
      detail: "upload window open under a live lease",
      actionable: false,
    };
  }
  if (landed === null || landed.size === 0) {
    // In-flight uploads are reported as their own rows; the reservation is reclaimable only after they are aborted.
    if (inputs.uploads > 0) return undefined;
    if (ctx.storage.listUploads !== undefined) {
      return {
        category: "intervention",
        id,
        bytes: entry.bytes,
        detail:
          "artifact absent or fenced; a delayed multipart upload may still be created, so the reservation stays charged",
        actionable: false,
        procedure: uploadProcedure(key),
      };
    }
    return {
      category: "reclaimable",
      id,
      bytes: entry.bytes,
      detail: landed
        ? "fence present; abort on apply"
        : "artifact absent; fence and abort on apply",
      actionable: true,
    };
  }
  const matches = inputs.verify
    ? await landedMatches(ctx, key, entry.manifest, landed.size)
    : undefined;
  if (matches === false) {
    return {
      category: "intervention",
      id,
      bytes: entry.bytes,
      detail: `landed artifact (${landed.size} bytes) does not match its reservation`,
      actionable: false,
      procedure: landedProcedure(key),
    };
  }
  return {
    category: "ambiguous",
    id,
    bytes: entry.bytes,
    detail: matches
      ? "landed and verified; committed on apply"
      : "landed; not verified (no verification requested)",
    actionable: matches === true,
  };
};

/**
 * Classifies every unresolved obligation in the namespace. Read-only: it reads state, objects and uploads, and never
 * writes. `verify` also reads each landed artifact to check it against its manifest.
 */
export const planReconcile = async (
  ctx: SnapshotContext,
  options: { verify: boolean },
): Promise<ReconcilePlan> => {
  assertNamespace(ctx.storage.namespace);
  const { state } = await readState(ctx.storage, ctx.storage.namespace);
  const listing = await listSnapshotsFromState(ctx, state);
  // Use the same validated listing; planCleanup would list and authenticate every manifest again.
  const now = (ctx.now ?? (() => new Date()))().getTime();
  const confirmedOrphans = new Set(confirmedOrphanIds(state, listing, now));
  const leaseHeld = await namespaceLeaseHeld({
    storage: ctx.storage,
    namespace: ctx.storage.namespace,
    now: ctx.now,
  });
  const prefix = `${ctx.storage.namespace}/snapshots/`;

  const uploads = new Map<string, string[]>();
  if (ctx.storage.listUploads) {
    for await (const key of ctx.storage.listUploads(prefix)) {
      const id = key.slice(prefix.length).split("/")[0] ?? "";
      uploads.set(id, [...(uploads.get(id) ?? []), key]);
    }
  }

  const stored = new Map<string, number>();
  for (const record of listing.completed)
    stored.set(record.manifest.snapshotId, record.storedBytes);
  for (const entry of listing.incomplete) stored.set(entry.id, entry.storedBytes);

  const items: ReconcileItem[] = [];
  const interruptedDeletes: string[] = [];
  for (const [id, entry] of Object.entries(state.snapshots)) {
    if (isPublishedSnapshot(entry)) {
      items.push({
        category: "committed",
        id,
        bytes: stored.get(id) ?? 0,
        detail: entry.restoreHold
          ? `restore hold ${entry.restoreHold}`
          : entry.pinned
            ? "pinned"
            : "",
        actionable: false,
      });
    } else if (entry.status === "deleting") {
      interruptedDeletes.push(id);
    } else {
      const item = await classifyReservation(ctx, id, entry, {
        leaseHeld,
        now,
        uploads: uploads.get(id)?.length ?? 0,
        verify: options.verify,
      });
      if (item) items.push(item);
    }
  }

  for (const [id, bytes] of stored) {
    if (state.snapshots[id] !== undefined) continue;
    if (bytes === 0) {
      items.push({
        category: "aborted",
        id,
        bytes: 0,
        detail: "fence at artifact key; no state entry",
        actionable: false,
      });
    } else {
      const confirmed = confirmedOrphans.has(id);
      items.push({
        category: "orphans",
        id,
        bytes,
        detail: confirmed
          ? "no state entry, past the incomplete grace"
          : "no state entry, within the incomplete grace",
        actionable: confirmed,
      });
    }
  }

  for (const [id, keys] of uploads) {
    if (isPublishedSnapshot(state.snapshots[id])) continue;
    for (const key of keys) {
      items.push({
        category: "incompleteUploads",
        id,
        bytes: 0,
        detail: `in-progress upload ${key}`,
        actionable: true,
        procedure: uploadProcedure(key),
      });
    }
  }

  const plan: ReconcilePlan = {
    namespace: ctx.storage.namespace,
    budgetBytes: ctx.maxBytes,
    occupiedBytes: listing.totalBytes - listing.reservedBytes,
    reservedBytes: listing.reservedBytes,
    uploadsObservable: ctx.storage.listUploads !== undefined,
    leaseHeld,
    items,
    interruptedDeletes,
  };
  const landedCommits = items.some((item) => item.category === "ambiguous" && item.actionable);
  if (hasWork(plan)) {
    if (leaseHeld) {
      plan.refusal =
        "A backup holds the namespace lease. Wait for it to finish, then run reconcile again";
    } else if (
      landedCommits &&
      ctx.maxBytes !== undefined &&
      listing.totalBytes + RECONCILE_HEADROOM_BYTES > ctx.maxBytes
    ) {
      plan.refusal = `Committing a landed artifact needs ${RECONCILE_HEADROOM_BYTES} bytes of headroom, but ${listing.totalBytes} of ${ctx.maxBytes} bytes are in use. Reconcile deletes no history to make room. Raise --max-bytes, or remove history yourself with prune or delete, then run reconcile again`;
    }
  }
  return plan;
};

/** True when apply would change storage: an actionable item or an interrupted delete. */
export const hasWork = (plan: ReconcilePlan): boolean =>
  plan.interruptedDeletes.length > 0 || plan.items.some((item) => item.actionable);

/**
 * True when an item still needs an operator after apply: an intervention, or an upload that apply could not
 * abort. Call it on a plan made after apply.
 */
export const needsOperator = (plan: ReconcilePlan): boolean =>
  plan.items.some(
    (item) => item.category === "intervention" || item.category === "incompleteUploads",
  );

/**
 * Applies the protocol's cleanup under the namespace lease. It skips what the protocol cannot prove safe,
 * which is also what an intervention item is, so refused items are left as they are. Never call it with a refusal.
 */
export const applyReconcile = async (ctx: SnapshotContext, plan: ReconcilePlan): Promise<void> => {
  if (plan.refusal) throw new Error(plan.refusal);
  if (hasWork(plan)) await cleanupIncomplete(ctx);
};
