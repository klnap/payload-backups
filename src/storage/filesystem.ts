import { createHash, randomBytes } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import {
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import { dirname, join, posix, resolve } from "node:path";
import {
  assertNamespace,
  assertSafeKey,
  type BackupStorageAdapter,
  BackupStorageError,
  type StoredObjectInfo,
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
export const createFilesystemStorage = (root: string, namespace: string): BackupStorageAdapter => {
  assertNamespace(namespace);
  const configuredRoot = resolve(root);

  const rootOf = async (create: boolean): Promise<string | undefined> => {
    if (create) await mkdir(configuredRoot, { recursive: true });
    try {
      const path = await realpath(configuredRoot);
      const info = await stat(path);
      if (!info.isDirectory()) throw new Error("Storage root must be a directory.");
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };

  /** Resolves key parents one segment at a time and refuses symlinks below the configured root. */
  const directoryOf = async (segments: string[], create: boolean): Promise<string | undefined> => {
    let current = await rootOf(create);
    if (!current) return undefined;
    for (const segment of segments) {
      const next = join(current, segment);
      if (create)
        await mkdir(next).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && !create) return undefined;
        throw error;
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new BackupStorageError("invalid-key", "Storage key traverses a non-directory path.");
      }
      current = next;
    }
    return current;
  };

  const pathOf = async (key: string, createParents = false): Promise<string | undefined> => {
    assertSafeKey(key);
    const segments = key.split("/");
    const parent = await directoryOf(segments.slice(0, -1), createParents);
    if (!parent) return undefined;
    const leaf = segments.at(-1);
    if (!leaf) throw new BackupStorageError("invalid-key", "Storage key has no file name.");
    const path = join(parent, leaf);
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isSymbolicLink()) {
      throw new BackupStorageError("invalid-key", "Storage key points to a symbolic link.");
    }
    return path;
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
    namespace,
    // Creates are link-based and an aborted create is removed before the caller returns. Conditional
    // replacements are compared and renamed under a cross-process lock directory.
    coordinationSafe: true,

    async put(key, sourceFile, options) {
      const destination = await pathOf(key, true);
      if (!destination) throw new Error("Storage root could not be created.");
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
      const source = await pathOf(key);
      if (!source)
        throw new BackupStorageError("not-found", `Storage key "${key}" does not exist.`);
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
        const path = await pathOf(key);
        if (!path) return null;
        const info = await stat(path);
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
      let start: string;
      if (base === "") {
        const directory = await rootOf(false);
        if (!directory) return;
        start = directory;
      } else {
        assertSafeKey(base);
        const directory = await directoryOf(base.split("/"), false);
        if (!directory) return;
        start = directory;
      }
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
      const path = await pathOf(key);
      if (path) await rm(path, { force: true });
    },
  };
};
