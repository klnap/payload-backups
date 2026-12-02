import { randomBytes } from "node:crypto";
import { copyFile, link, mkdir, readdir, rm, stat, unlink } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { type BackupStorageAdapter, BackupStorageError } from "@klnap/payload-backups";

/**
 * Fixture-only local storage that follows the storage contract: `put` never overwrites (hard link
 * into place), `delete` is idempotent. The package's own filesystem adapter is not exported from the
 * public entry, so the fixture carries this minimal copy.
 */
export const fixtureStorage = (root: string, namespace: string): BackupStorageAdapter => {
  const pathOf = (key: string) => join(root, ...key.split("/"));
  return {
    name: "fixture-filesystem",
    namespace,
    // Same mechanism as the package filesystem adapter: link-based create, temp file removed before return.
    coordinationSafe: true,
    async put(key, sourceFile, options) {
      if (options.overwrite !== false) throw new Error("fixture storage requires overwrite: false");
      const target = pathOf(key);
      await mkdir(dirname(target), { recursive: true });
      const temp = `${target}.tmp-${randomBytes(6).toString("hex")}`;
      await copyFile(sourceFile, temp);
      try {
        await link(temp, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          throw new BackupStorageError("exists", `Object ${key} already exists.`);
        }
        throw error;
      } finally {
        await unlink(temp);
      }
      return { key, size: (await stat(target)).size };
    },
    async get(key, destination) {
      try {
        await copyFile(pathOf(key), destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new BackupStorageError("not-found", `Object ${key} was not found.`);
        }
        throw error;
      }
      return { key, size: (await stat(destination)).size };
    },
    async stat(key) {
      try {
        return { key, size: (await stat(pathOf(key))).size };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    async *list(prefix) {
      const names = await readdir(root, { recursive: true }).catch(() => [] as string[]);
      for (const name of names) {
        const key = name.split("\\").join(posix.sep);
        if (!key.startsWith(prefix) || key.includes(".tmp-")) continue;
        const info = await stat(join(root, key));
        if (info.isFile()) yield { key, size: info.size };
      }
    },
    async delete(key) {
      await rm(pathOf(key), { force: true });
    },
  };
};
