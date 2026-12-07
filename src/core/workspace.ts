import { lstat, mkdtemp, readdir, readlink, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WORK_DIR_PREFIX = "payload-backups-work-";
/** Directory names carry the owner's PID namespace and pid: `payload-backups-work-<namespace>-<pid>-<random>`. */
const OWNED_NAME = /^payload-backups-work-(\d+)-(\d+)-/;
/** An owner that stops heartbeating this long ago is treated as gone, once its pid is also dead. */
const STALE_MS = 6 * 60 * 60 * 1000;
const HEARTBEAT_MS = 60_000;

/**
 * Identifies this process's PID namespace: the inode in /proc/self/ns/pid, or "0" where the platform
 * does not expose it. A pid existence check only means something inside one namespace.
 */
export const pidNamespace = async (): Promise<string> =>
  /^pid:\[(\d+)\]$/.exec(await readlink("/proc/self/ns/pid").catch(() => ""))?.[1] ?? "0";

const processExists = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Only ESRCH proves the process is gone. EPERM and any other failure mean "assume it exists".
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/**
 * Removes work directories abandoned by a killed process (SIGKILL skips `finally`), which can hold
 * plaintext dumps. A directory is reclaimed only when all of these hold: this package's prefix, owned
 * by the current uid, a PID namespace and pid recorded in its name, that namespace is this one, that
 * pid no longer exists, and no heartbeat for STALE_MS. Directory age alone never proves the owner is
 * gone. Anything unattributed, from another PID namespace, or whose pid cannot be inspected is kept.
 */
export const sweepAbandonedWorkDirs = async (): Promise<void> => {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const root = tmpdir();
  const namespace = await pidNamespace();
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    const owner = OWNED_NAME.exec(entry);
    if (owner?.[1] !== namespace) continue;
    const pid = Number(owner[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || processExists(pid)) continue;
    const path = join(root, entry);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isDirectory() || info.uid !== uid || Date.now() - info.mtimeMs < STALE_MS) continue;
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
};

/**
 * Runs `fn` in a private directory owned by this process for the whole call. The owner's heartbeat
 * keeps the directory's mtime fresh, and cleanup always removes the directory afterwards.
 */
export const withWorkDir = async <T>(fn: (dir: string) => Promise<T>): Promise<T> => {
  await sweepAbandonedWorkDirs();
  // mkdtemp creates the directory with mode 0700, so the files inside are private to this uid.
  const dir = await mkdtemp(
    join(tmpdir(), `${WORK_DIR_PREFIX}${await pidNamespace()}-${process.pid}-`),
  );
  const heartbeat = setInterval(() => {
    const now = new Date();
    utimes(dir, now, now).catch(() => undefined);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  try {
    return await fn(dir);
  } finally {
    clearInterval(heartbeat);
    await rm(dir, { recursive: true, force: true });
  }
};
