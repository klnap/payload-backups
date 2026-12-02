/**
 * Storage contract used by the backup core. Keys are slash-separated, relative, and contain no
 * traversal segments. Adapters must reject any other key.
 *
 * Guarantees required from every adapter:
 * - `put` with `overwrite: false` must fail with `BackupStorageError("exists")` if the key exists.
 *   A successful `put` is visible atomically: readers see the complete object or nothing.
 * - `delete` is idempotent: deleting a missing key succeeds.
 * - `put` must honor `signal` before the object becomes visible. Once the signal has aborted, the
 *   object must never appear, even if the transfer finishes later. An adapter that cannot guarantee
 *   this (for example, a multipart completion that the service keeps processing after the client
 *   disconnects) must document it. Its late publication is then bounded by the protocol's fence: a
 *   reservation's artifact key is fenced before the reservation is resolved as absent (internal/engineering/coordination.md).
 * - An outcome that the client did not receive (timeout, lost response) is ambiguous. The caller
 *   must not conclude that the write failed from a missing object. Publication is decided only by
 *   the authoritative coordination object, read back after the ambiguous write (see internal/engineering/coordination.md).
 * - A create (`overwrite: false`) whose request was abandoned must not become visible later. Otherwise
 *   a read-back that concluded "not applied" could be contradicted after the fact. Adapters that cannot
 *   guarantee this must say so in their documentation and must not be used for coordination state.
 * - `list` returns every key under the prefix, with no reliance on ordering.
 */

export type StoredObjectInfo = { key: string; size: number; etag?: string };

/**
 * `overwrite: false` creates the key only if absent. `ifMatch` replaces the object only if its current
 * ETag equals `ifMatch`; a mismatch fails with `BackupStorageError("changed")`.
 */
export type PutOptions =
  | { overwrite: false; signal?: AbortSignal }
  | { ifMatch: string; signal?: AbortSignal };

export type BackupStorageAdapter = {
  readonly name: string;
  /** Stable namespace prefix used by the shared backup engine for all keys and coordination state. */
  readonly namespace: string;
  /**
   * True only when the adapter's conditional writes are atomic against committed state, `get` returns an
   * ETag that changes on every write, and a request the caller abandoned is either rejected or resolved
   * by the protocol's read-back, never by the caller's timeout. Coordination state mutations require this.
   * An adapter that does not declare it fails closed for those mutations. Reads are allowed.
   */
  readonly coordinationSafe?: boolean;
  put(key: string, sourceFile: string, options: PutOptions): Promise<StoredObjectInfo>;
  get(
    key: string,
    destinationFile: string,
    options?: { signal?: AbortSignal },
  ): Promise<StoredObjectInfo>;
  stat(key: string): Promise<StoredObjectInfo | null>;
  list(prefix: string): AsyncIterable<StoredObjectInfo>;
  delete(key: string): Promise<void>;
  /**
   * Optional. Keys with an in-progress upload under `prefix`: started, neither completed nor aborted. Only an
   * adapter that uploads objects in parts implements it. Cleanup uses it to find uploads no reservation accounts for.
   */
  listUploads?(prefix: string): AsyncIterable<string>;
  /**
   * Optional, paired with `listUploads`. Aborts every in-progress upload for `key` and resolves `true` only when a
   * listing made after the aborts shows none. `false` means uploads may remain. A `true` result is not a release:
   * a create still in flight can be applied after the listing. The caller must fence `key` first, so an in-flight
   * completion cannot publish, and it keeps its charge in both cases.
   */
  abortUploads?(key: string): Promise<boolean>;
};

export type BackupStorageErrorCode =
  | "exists"
  | "not-found"
  | "invalid-key"
  | "invalid-namespace"
  | "locked"
  | "ambiguous"
  | "changed"
  | "busy";

export class BackupStorageError extends Error {
  readonly code: BackupStorageErrorCode;

  constructor(code: BackupStorageErrorCode, message: string) {
    super(message);
    this.name = "BackupStorageError";
    this.code = code;
  }
}

const KEY_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._=-]*$/;

/** Throws unless `key` is a safe, relative, slash-separated object key. */
export const assertSafeKey = (key: string): void => {
  const segments = key.split("/");
  if (key.length === 0 || key.length > 1024 || key.startsWith("/") || key.endsWith("/")) {
    throw new BackupStorageError("invalid-key", `Invalid storage key "${key}".`);
  }
  for (const segment of segments) {
    if (!KEY_SEGMENT.test(segment)) {
      throw new BackupStorageError("invalid-key", `Invalid storage key segment in "${key}".`);
    }
  }
};

/** A namespace isolates installations sharing one bucket or directory. */
const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62})*$/;

export const assertNamespace = (namespace: string): void => {
  if (typeof namespace !== "string" || !NAMESPACE_PATTERN.test(namespace)) {
    throw new BackupStorageError(
      "invalid-namespace",
      `Invalid namespace "${namespace}": use lowercase letters, digits and hyphens, separated by "/".`,
    );
  }
};
