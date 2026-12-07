import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupExec } from "./support/setup-exec.js";

test("a setup command that outlives its budget is killed and named", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pb-setup-exec-"));
  try {
    // The child records its pid, then waits far longer than the budget.
    const script = join(dir, "stall.js");
    await writeFile(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid)); setTimeout(() => {}, 60000);`,
    );
    const started = performance.now();

    const failure = await setupExec(AbortSignal.timeout(500), process.execPath, [script], {
      cwd: dir,
    }).catch((error: Error) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain(`${process.execPath} ${script}`);
    expect((failure as Error).message).toContain("time budget");
    expect(performance.now() - started).toBeLessThan(10_000);
    const pid = Number(await readFile(join(dir, "pid"), "utf8"));
    // The aborted child must be gone, not left running after the hook fails.
    const exists = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(exists()).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failing setup command keeps its own error and a passing one returns output", async () => {
  const budget = AbortSignal.timeout(30_000);
  const ok = await setupExec(budget, process.execPath, ["-e", "console.log('ready')"], {
    cwd: tmpdir(),
  });
  expect(ok.stdout.trim()).toBe("ready");

  const failure = await setupExec(budget, process.execPath, ["-e", "process.exit(3)"], {
    cwd: tmpdir(),
  }).catch((error: { code?: number; message: string }) => error);
  expect(failure).toMatchObject({ code: 3 });
  expect((failure as Error).message).not.toContain("time budget");
});
