import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { copyFile, link, mkdir, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import {
  type BackupStorageAdapter,
  BackupStorageError,
  type StoredObjectInfo,
  assertSafeKey,
} from "../core/storage.js";

const tempName = (dir: string) => join(dir, `.tmp-${randomBytes(8).toString("hex")}`);

/**
 * Local directory storage. Used for tests, local recovery copies, and as a reference
 * implementation of the storage contract. `put` is atomic and never overwrites: the object is
 * copied to a temporary name, then hard-linked into place, which fails if the key already exists.
 */
export const createFilesystemStorage = (root: string): BackupStorageAdapter => {
  const pathOf = (key: string) => {
    assertSafeKey(key);
    return join(root, ...key.split("/"));
  };

  return {
    name: "filesystem",
    // Create is link-based and an aborted create is removed before the caller returns (see put below).
    coordinationSafe: true,

    async put(key, sourceFile, options) {
      if (options.overwrite !== false) {
        throw new BackupStorageError(
          "invalid-key",
          "Filesystem storage only supports overwrite: false.",
        );
      }
      const destination = pathOf(key);
      await mkdir(dirname(destination), { recursive: true });
      const temp = tempName(dirname(destination));
      try {
        await copyFile(sourceFile, temp);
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
      } finally {
        await unlink(temp).catch(() => undefined);
      }
      return { key, size: (await stat(destination)).size };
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
        options?.signal?.throwIfAborted();
        await rename(temp, destinationFile);
      } finally {
        await unlink(temp).catch(() => undefined);
      }
      return { key, size: info.size };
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
