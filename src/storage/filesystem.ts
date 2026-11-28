import { createHash, randomBytes } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import { copyFile, link, mkdir, readdir, rename, rm, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import {
  type BackupStorageAdapter,
  BackupStorageError,
  type StoredObjectInfo,
  assertSafeKey,
} from "../core/storage.js";

const tempName = (dir: string) => join(dir, `.tmp-${randomBytes(8).toString("hex")}`);

/** ETag of a local file: its SHA-256 content hash. Equal content has an equal ETag, as the protocol requires. */
const hashFile = async (file: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
};

const LOCK_WAIT_MS = 5_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Local directory storage. Used for tests, local recovery copies, and as a reference implementation of the
 * storage contract. `put` is atomic and never overwrites: the object is copied to a temporary name, then
 * hard-linked into place, which fails if the key already exists. `put` with `ifMatch` replaces the object
 * only when its content hash still equals `ifMatch`; the compare and the rename run under a lock directory
 * (`<key>.lock`), so they are atomic across processes on one filesystem.
 * shortcut: a lock left by a crashed process makes conditional writes fail with "busy" until it is removed
 * by hand; it is never broken automatically, so no late write can slip past a stale lock.
 */
export const createFilesystemStorage = (root: string): BackupStorageAdapter => {
  const pathOf = (key: string) => {
    assertSafeKey(key);
    return join(root, ...key.split("/"));
  };

  /** Replaces `destination` with `temp` only while its current ETag is `expected`. */
  const replaceIfMatch = async (
    destination: string,
    temp: string,
    expected: string,
    signal: AbortSignal | undefined,
  ): Promise<void> => {
    const lock = `${destination}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (Date.now() > deadline) {
          throw new BackupStorageError("busy", `Lock ${lock} is held; conditional write refused.`);
        }
        await sleep(5);
      }
    }
    try {
      const current = await hashFile(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (current !== expected) {
        throw new BackupStorageError("changed", `Storage key "${destination}" changed.`);
      }
      signal?.throwIfAborted();
      await rename(temp, destination);
    } finally {
      await rmdir(lock).catch(() => undefined);
    }
  };

  return {
    name: "filesystem",
    // Creates are link-based and an aborted create is removed before the caller returns. Conditional
    // replacements are compared and renamed under a cross-process lock directory.
    coordinationSafe: true,

    async put(key, sourceFile, options) {
      const destination = pathOf(key);
      await mkdir(dirname(destination), { recursive: true });
      const temp = tempName(dirname(destination));
      try {
        await copyFile(sourceFile, temp);
        if ("ifMatch" in options) {
          await replaceIfMatch(destination, temp, options.ifMatch, options.signal);
        } else {
          options.signal?.throwIfAborted();
          await link(temp, destination).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "EEXIST") {
              throw new BackupStorageError("exists", `Storage key "${key}" already exists.`);
            }
            throw error;
          });
          // A link completed after the caller gave up must not leave the object visible.
          if (options.signal?.aborted) {
            await unlink(destination).catch(() => undefined);
            options.signal.throwIfAborted();
          }
        }
        return { key, size: (await stat(destination)).size };
      } finally {
        await unlink(temp).catch(() => undefined);
      }
    },

    async get(key, destinationFile, options) {
      const source = pathOf(key);
      const info = await stat(source).catch(() => {
        throw new BackupStorageError("not-found", `Storage key "${key}" does not exist.`);
      });
      await mkdir(dirname(destinationFile), { recursive: true });
      const temp = tempName(dirname(destinationFile));
      try {
        // The object can be removed between the stat above and this copy (a concurrent delete): that is not-found.
        await copyFile(source, temp).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT")
            throw new BackupStorageError("not-found", `Storage key "${key}" does not exist.`);
          throw error;
        });
        const etag = await hashFile(temp);
        options?.signal?.throwIfAborted();
        await rename(temp, destinationFile);
        return { key, size: info.size, etag };
      } finally {
        await unlink(temp).catch(() => undefined);
      }
    },

    async stat(key) {
      try {
        const info = await stat(pathOf(key));
        return info.isFile() ? { key, size: info.size } : null;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw error;
      }
    },

    async *list(prefix) {
      const base = prefix.replace(/\/+$/, "");
      const start = base === "" ? root : pathOf(base);
      const walk = async function* (
        dir: string,
        keyPrefix: string,
      ): AsyncGenerator<StoredObjectInfo> {
        let entries: Dirent[];
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return;
          }
          throw error;
        }
        for (const entry of entries) {
          if (entry.name.startsWith(".tmp-")) {
            continue;
          }
          const key = keyPrefix === "" ? entry.name : posix.join(keyPrefix, entry.name);
          if (entry.isDirectory()) {
            yield* walk(join(dir, entry.name), key);
          } else if (entry.isFile()) {
            yield { key, size: (await stat(join(dir, entry.name))).size };
          }
        }
      };
      yield* walk(start, base);
    },

    async delete(key) {
      await rm(pathOf(key), { force: true });
    },
  };
};
