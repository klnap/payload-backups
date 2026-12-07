import { spawn } from "node:child_process";

/**
 * Time a `beforeAll` hook may spend on subprocesses. It stays under the 120 s hook limit set by
 * `bun run test`, so a stalled build, pack or registry install is stopped and named here instead of
 * surfacing only as an unnamed hook timeout.
 */
export const SETUP_BUDGET_MS = 100_000;

/**
 * Runs one setup command. A failing command rejects with its exit `code` and stderr. When `budget`
 * aborts, the child is killed and this waits for its exit before rejecting, so the hook never
 * reports "stopped" while the process still runs.
 */
export const setupExec = (
  budget: AbortSignal,
  file: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
    const command = `${file} ${args.join(" ")}`;
    const onAbort = () => child.kill("SIGKILL");
    budget.addEventListener("abort", onAbort, { once: true });
    if (budget.aborted) onAbort();
    child.once("error", (error) => {
      budget.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.once("close", (code, signal) => {
      budget.removeEventListener("abort", onAbort);
      if (budget.aborted) {
        reject(
          new Error(
            `Setup command "${command}" did not finish within the hook's time budget and was stopped. A stalled build or package registry is the usual cause.`,
          ),
        );
      } else if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          Object.assign(
            new Error(
              `Setup command "${command}" failed (${signal ?? `exit ${code}`}): ${stderr.trim()}`,
            ),
            { code, stdout, stderr },
          ),
        );
      }
    });
  });
