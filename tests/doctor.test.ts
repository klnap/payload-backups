import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runDoctor } from "../src/doctor/doctor.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";

const NAMESPACE = "doctor/test";

describe("doctor checks", () => {
  let dir: string;
  let root: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "f-doctor-"));
    root = join(dir, "storage");
    await mkdir(root);
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const checksFor = (storageRoot: string, namespace = NAMESPACE, maxBytes?: number) =>
    runDoctor({
      storageRoot,
      storage: createFilesystemStorage(storageRoot, namespace),
      maxBytes,
    }).then((checks) => Object.fromEntries(checks.map((c) => [c.name, c])));

  test("an empty namespace is healthy except for the missing first snapshot", async () => {
    const checks = await checksFor(root);
    expect(checks["config:namespace"]!.status).toBe("ok");
    expect(checks["config:storage-dir"]!.status).toBe("ok");
    expect(checks["storage:reachable"]!.status).toBe("ok");
    expect(checks["snapshot:latest"]!.status).toBe("warn");
    expect(checks["snapshot:latest"]!.remediation).toContain("payload-backups create");
    expect(checks.capacity!.status).toBe("ok");
    expect(checks.lease!.status).toBe("ok");
    expect(checks.schedule!.message).toContain("UTC");
  });

  test("capacity warns at 80% and fails above the budget", async () => {
    // A valid reservation accounts for the physical bytes while exercising capacity diagnostics.
    const storage = createFilesystemStorage(root, NAMESPACE);
    const stateFile = join(dir, "coordination-state.json");
    await writeFile(
      stateFile,
      `${JSON.stringify({
        changeId: "a".repeat(32),
        recent: [],
        epoch: 1,
        snapshots: {
          "2026-11-28T02-00-00Z_abcdef12": {
            status: "reserved",
            createdAt: Date.parse("2026-11-28T02:00:00Z"),
            bytes: 100,
            pinned: false,
            reservedUntil: Date.parse("2026-11-28T03:00:00Z"),
          },
        },
      })}\n`,
    );
    await storage.put(`${NAMESPACE}/coordination/state.json`, stateFile, { overwrite: false });
    const key = join(
      root,
      NAMESPACE,
      "snapshots",
      "2026-11-28T02-00-00Z_abcdef12",
      "database.dump",
    );
    await mkdir(dirname(key), { recursive: true });
    await writeFile(key, Buffer.alloc(100));

    expect((await checksFor(root, NAMESPACE, 110)).capacity!.status).toBe("warn");
    expect((await checksFor(root, NAMESPACE, 50)).capacity!.status).toBe("fail");
    expect((await checksFor(root, NAMESPACE, 1000)).capacity!.status).toBe("ok");
    expect((await checksFor(root, NAMESPACE, 50)).capacity!.remediation).toContain("--max-bytes");
  });

  test("an invalid namespace fails configuration and skips storage checks", async () => {
    const checks = await runDoctor({
      storageRoot: root,

      storage: { ...createFilesystemStorage(root, NAMESPACE), namespace: "Not Valid/" },
    });
    expect(checks.map((c) => c.name)).toEqual(["config:namespace", "config:storage-dir"]);
    expect(checks[0]!.status).toBe("fail");
    expect(checks[0]!.remediation).toContain("lowercase");
  });

  test("a missing storage directory fails with a remediation", async () => {
    const checks = await checksFor(join(dir, "does-not-exist"));
    expect(checks["config:storage-dir"]!.status).toBe("fail");
    expect(checks["config:storage-dir"]!.remediation).toContain("--storage-dir");
  });
});
