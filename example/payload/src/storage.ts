import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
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
import { BackupStorageError, type BackupStorageAdapter } from "@klnap/payload-backups";

const digest = async (path: string) => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
};
const temp = (directory: string) => join(directory, `.tmp-${randomBytes(8).toString("hex")}`);
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Local-only adapter. Atomic create and compare-and-swap writes keep namespace coordination safe. */
export const localBackupStorage = (
  configuredRoot: string,
  namespace: string,
): BackupStorageAdapter => {
  const root = resolve(configuredRoot);
  const validate = (key: string) => {
    const parts = key.split("/");
    if (
      !key ||
      key.length > 1024 ||
      key.startsWith("/") ||
      key.endsWith("/") ||
      parts.some((part) => !/^[A-Za-z0-9][A-Za-z0-9._=-]*$/.test(part))
    ) {
      throw new BackupStorageError("invalid-key", "Invalid local backup storage key.");
    }
    return parts;
  };
  const resolveKey = async (key: string, createParents = false): Promise<string | undefined> => {
    const parts = validate(key);
    await mkdir(root, { recursive: true });
    let current = await realpath(root);
    for (const segment of parts.slice(0, -1)) {
      const next = join(current, segment);
      if (createParents)
        await mkdir(next).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      let info: Awaited<ReturnType<typeof lstat>>;
      try {
        info = await lstat(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && !createParents) return undefined;
        throw error;
      }
      if (info.isSymbolicLink() || !info.isDirectory())
        throw new BackupStorageError(
          "invalid-key",
          "Local backup key crosses a non-directory path.",
        );
      current = next;
    }
    const leaf = parts.at(-1);
    if (!leaf) throw new BackupStorageError("invalid-key", "Invalid local backup storage key.");
    const result = join(current, leaf);
    const info = await lstat(result).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isSymbolicLink())
      throw new BackupStorageError("invalid-key", "Local backup key points to a symbolic link.");
    return result;
  };
  const resolvePrefix = async (prefix: string): Promise<string | undefined> => {
    const parts = prefix ? validate(prefix) : [];
    let current = await realpath(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!current) return undefined;
    for (const segment of parts) {
      const next = join(current, segment);
      const info = await lstat(next).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!info) return undefined;
      if (info.isSymbolicLink() || !info.isDirectory())
        throw new BackupStorageError(
          "invalid-key",
          "Local backup prefix crosses a non-directory path.",
        );
      current = next;
    }
    return current;
  };

  return {
    name: "playground-filesystem",
    namespace,
    coordinationSafe: true,
    async put(key, source, options) {
      const target = await resolveKey(key, true);
      if (!target) throw new Error("Could not resolve the local backup storage root.");
      const temporary = temp(dirname(target));
      try {
        await copyFile(source, temporary);
        if ("ifMatch" in options) {
          const lock = `${target}.lock`;
          const deadline = Date.now() + 5_000;
          for (;;) {
            try {
              await mkdir(lock);
              break;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
              if (Date.now() > deadline)
                throw new BackupStorageError(
                  "busy",
                  "A local conditional write lock is still held.",
                );
              await pause(5);
            }
          }
          try {
            const current = await digest(target).catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return undefined;
              throw error;
            });
            if (current !== options.ifMatch)
              throw new BackupStorageError(
                "changed",
                "Local backup state changed during a conditional write.",
              );
            options.signal?.throwIfAborted();
            await rename(temporary, target);
          } finally {
            await rmdir(lock).catch(() => undefined);
          }
        } else {
          options.signal?.throwIfAborted();
          await link(temporary, target).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "EEXIST")
              throw new BackupStorageError("exists", "Local backup object already exists.");
            throw error;
          });
          if (options.signal?.aborted) {
            await unlink(target).catch(() => undefined);
            options.signal.throwIfAborted();
          }
        }
        return { key, size: (await stat(target)).size };
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
    },
    async get(key, destination, options) {
      const source = await resolveKey(key);
      if (!source) throw new BackupStorageError("not-found", "Local backup object was not found.");
      const temporary = temp(dirname(destination));
      await mkdir(dirname(destination), { recursive: true });
      try {
        await copyFile(source, temporary).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT")
            throw new BackupStorageError("not-found", "Local backup object was not found.");
          throw error;
        });
        const size = (await stat(temporary)).size;
        const etag = await digest(temporary);
        options?.signal?.throwIfAborted();
        await rename(temporary, destination);
        return { key, size, etag };
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
    },
    async stat(key) {
      const path = await resolveKey(key);
      if (!path) return null;
      const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      return info?.isFile() ? { key, size: info.size } : null;
    },
    async *list(prefix) {
      const cleanPrefix = prefix.replace(/\/+$/, "");
      const base = await resolvePrefix(cleanPrefix);
      if (!base) return;
      const walk = async function* (
        directory: string,
        keyPrefix: string,
      ): AsyncGenerator<{ key: string; size: number }> {
        for (const entry of await readdir(directory, { withFileTypes: true }).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return [];
            throw error;
          },
        )) {
          if (entry.name.startsWith(".tmp-") || entry.name.endsWith(".lock")) continue;
          const key = keyPrefix ? posix.join(keyPrefix, entry.name) : entry.name;
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) yield* walk(join(directory, entry.name), key);
          else if (entry.isFile())
            yield { key, size: (await stat(join(directory, entry.name))).size };
        }
      };
      yield* walk(base, cleanPrefix);
    },
    async delete(key) {
      const path = await resolveKey(key);
      if (path) await rm(path, { force: true });
    },
  };
};
