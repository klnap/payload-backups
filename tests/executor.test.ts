import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BackupExecutorError,
  defineBackupExecutor,
  localBackupExecutor,
} from "../src/core/executor.js";
import { runBackupOccurrence } from "../src/core/occurrence.js";
import {
  GitHubActionsExecutorError,
  githubActionsBackupExecutor,
} from "../src/executor/github-actions.js";
import { generateGitHubActionsWorkflow } from "../src/github/generator.js";
import { executeBackup } from "../src/plugin/operations.js";
import { CUSTOM_KEY, queueBackup } from "../src/plugin/operations.js";
import { resolveBackupsOptions } from "../src/plugin/options.js";
import { createFilesystemStorage } from "../src/storage/filesystem.js";
import { postgresBackupDatabase } from "../src/adapters/database/postgres.js";

const originalFetch = globalThis.fetch;
const token = "ghp-this-test-token-must-not-appear-in-errors";
const actionsExpression = (expression: string): string => ["$", "{{ ", expression, " }}"].join("");
const setFetch = (handler: (...args: never[]) => Promise<Response>) => {
  globalThis.fetch = handler as unknown as typeof fetch;
};

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const executor = () =>
  githubActionsBackupExecutor({
    owner: "example-org",
    repository: "site",
    workflow: "payload-backups.yml",
    ref: "main",
    token,
  });

describe("GitHub Actions executor", () => {
  test("dispatch acceptance includes a run ID and link, without claiming completion", async () => {
    let sent: RequestInit | undefined;
    setFetch(async (_input: never, init?: RequestInit) => {
      sent = init;
      return Response.json({
        workflow_run_id: 1234,
        html_url: "https://github.com/example-org/site/actions/runs/1234",
      });
    });

    const result = await executor().execute(
      { requestId: "manual:stable-1", trigger: "manual" },
      async () => {
        throw new Error("remote executor must not call local execution");
      },
    );
    expect(result).toEqual({
      requestId: "manual:stable-1",
      state: "accepted",
      runId: "1234",
      runUrl: "https://github.com/example-org/site/actions/runs/1234",
    });
    expect(sent?.method).toBe("POST");
    expect(JSON.parse(String(sent?.body))).toEqual({
      ref: "main",
      inputs: { request_id: "manual:stable-1" },
    });
  });

  test("a 204 dispatch response is accepted without being reported as completed", async () => {
    setFetch(async () => new Response(null, { status: 204 }));
    expect(
      await executor().execute({ requestId: "manual:no-content", trigger: "manual" }, async () => {
        throw new Error("must not run locally");
      }),
    ).toEqual({ requestId: "manual:no-content", state: "accepted" });
  });

  test("transports a normalized configured retention policy to the workflow runner", async () => {
    let body: unknown;
    setFetch(async (_input: never, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(null, { status: 204 });
    });
    await executor().execute(
      { requestId: "manual:retention", trigger: "manual", retention: { weekly: 0 } },
      async () => {
        throw new Error("remote executor must not call local execution");
      },
    );
    expect(body).toEqual({
      ref: "main",
      inputs: {
        request_id: "manual:retention",
        retention: JSON.stringify({ daily: 14, weekly: 0, monthly: 6 }),
      },
    });
  });

  test("maps queued, running, completed, and failed workflow states", async () => {
    for (const [status, conclusion, expected] of [
      ["queued", null, "accepted"],
      ["in_progress", null, "running"],
      ["completed", "success", "completed"],
      ["completed", "failure", "failed"],
    ] as const) {
      setFetch(async () =>
        Response.json({
          id: 77,
          html_url: "https://github.com/example-org/site/actions/runs/77",
          status,
          conclusion,
        }),
      );
      const result = await executor().status!(
        { requestId: "manual:status-1", trigger: "manual" },
        { requestId: "manual:status-1", state: "accepted", runId: "77" },
      );
      expect(result.state).toBe(expected);
    }
  });

  test("reconciles an ambiguous dispatch by matching the stable run title", async () => {
    setFetch(async (input: never) => {
      expect(String(input)).toContain("event=workflow_dispatch");
      return Response.json({
        workflow_runs: [
          { id: 88, status: "in_progress", display_title: "Payload backup manual:ambiguous-1" },
        ],
      });
    });
    const result = await executor().status!({ requestId: "manual:ambiguous-1", trigger: "manual" });
    expect(result).toMatchObject({ state: "running", runId: "88" });
  });

  test("network loss remains unknown and is not retried automatically", async () => {
    let calls = 0;
    setFetch(async () => {
      calls += 1;
      throw new Error("connection reset");
    });
    const result = await executor().execute(
      { requestId: "manual:lost-response", trigger: "manual" },
      async () => {
        throw new Error("must not run locally");
      },
    );
    expect(result.state).toBe("unknown");
    expect(calls).toBe(1);

    setFetch(async () => new Response("upstream unavailable", { status: 502 }));
    expect(
      (
        await executor().execute(
          { requestId: "manual:server-error", trigger: "manual" },
          async () => {
            throw new Error("must not run locally");
          },
        )
      ).state,
    ).toBe("unknown");
  });

  test("auth, permission and rate-limit failures are classified without exposing the token", async () => {
    for (const [status, headers, category] of [
      [401, {}, "authentication"],
      [403, {}, "permission"],
      [429, {}, "rate-limit"],
    ] as const) {
      setFetch(async () => new Response("credential-bearing error body", { status, headers }));
      await expect(
        executor().execute({ requestId: "manual:auth-test", trigger: "manual" }, async () => {
          throw new Error("must not run locally");
        }),
      ).rejects.toMatchObject({ category });
      try {
        await executor().execute({ requestId: "manual:auth-test", trigger: "manual" }, async () => {
          throw new Error("must not run locally");
        });
      } catch (error) {
        expect(error).toBeInstanceOf(GitHubActionsExecutorError);
        expect((error as Error).message).not.toContain(token);
        expect((error as Error).message).not.toContain("credential-bearing");
      }
    }
  });

  test("invalid request identifiers are rejected before network access", async () => {
    let called = false;
    setFetch(async () => {
      called = true;
      return new Response(null, { status: 204 });
    });
    await expect(
      executor().execute({ requestId: "bad\ninput", trigger: "manual" }, async () => {
        throw new Error("must not run locally");
      }),
    ).rejects.toThrow("requestId");
    expect(called).toBe(false);
  });
});

describe("executor contract and occurrence idempotency", () => {
  test("local executor runs the callback and reports completion", async () => {
    const result = await localBackupExecutor().execute(
      { requestId: "local:1", trigger: "manual" },
      async () => ({ status: "completed", snapshotId: "snapshot-1", warnings: [] }),
    );
    expect(result).toEqual({ requestId: "local:1", state: "completed", snapshotId: "snapshot-1" });
    expect(() => defineBackupExecutor({ name: "broken", mode: "local" } as never)).toThrow(
      /execute/,
    );
  });

  test("schedule ownership is explicit and prevents duplicate scheduler activation", async () => {
    const root = await mkdtemp(join(tmpdir(), "pb-executor-config-"));
    try {
      const storage = createFilesystemStorage(root, "test/prod");
      expect(() =>
        resolveBackupsOptions(
          { storage: { ...storage, namespace: "test/prod" }, scheduleSource: "github-actions" },
          {} as never,
        ),
      ).toThrow(/requires a remote executor/);
      expect(() =>
        resolveBackupsOptions(
          {
            storage: { ...storage, namespace: "test/prod" },

            executor: executor(),
            scheduleSource: "github-actions",
            scheduler: { secret: "x".repeat(32) },
          },
          {} as never,
        ),
      ).toThrow(/Remove schedule and scheduler/);
      expect(
        resolveBackupsOptions(
          {
            storage: { ...storage, namespace: "test/prod" },

            executor: executor(),
            scheduleSource: "github-actions",
          },
          {} as never,
        ).scheduleSource,
      ).toBe("github-actions");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("concurrent and repeated occurrence deliveries do not run the lifecycle twice", async () => {
    const root = await mkdtemp(join(tmpdir(), "pb-executor-occurrence-"));
    try {
      const storage = createFilesystemStorage(root, "test/prod");
      let calls = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const run = async () => {
        calls += 1;
        await gate;
        return { snapshotId: "2026-11-29T00-00-00Z_abcd1234" } as never;
      };
      const first = runBackupOccurrence({
        storage: { ...storage, namespace: "test/prod" },

        occurrenceKey: "manual:one",
        run,
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const second = await runBackupOccurrence({
        storage: { ...storage, namespace: "test/prod" },

        occurrenceKey: "manual:one",
        run,
      });
      release();
      const completed = await first;
      expect(second).toEqual({ status: "skipped", reason: "occurrence-in-progress" });
      expect(completed.status).toBe("completed");
      expect(
        await runBackupOccurrence({
          storage: { ...storage, namespace: "test/prod" },

          occurrenceKey: "manual:one",
          run,
        }),
      ).toEqual({ status: "skipped", reason: "occurrence-already-handled" });
      expect(calls).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("concurrent remote requests with one occurrence dispatch once; rejected dispatch can retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "pb-executor-remote-claim-"));
    const rejectedRoot = await mkdtemp(join(tmpdir(), "pb-executor-rejected-"));
    try {
      const storage = createFilesystemStorage(root, "test/prod");
      let calls = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const remote = defineBackupExecutor({
        name: "test-remote",
        mode: "remote",
        async execute(request: { requestId: string }) {
          calls += 1;
          if (calls === 1) await gate;
          return { requestId: request.requestId, state: "accepted" as const };
        },
        async status(request: { requestId: string }) {
          return { requestId: request.requestId, state: "unknown" as const };
        },
      });
      const payload = { config: { custom: {} } } as never;
      const options = {
        storage,
        namespace: "test/remote",
        databaseAdapter: postgresBackupDatabase,
        retention: { daily: 14, weekly: 8, monthly: 6 },
        executor: remote,
        access: {},
        occurrenceKey: "manual:shared",
        trigger: "manual" as const,
      };
      const first = executeBackup(payload, options);
      await new Promise((resolve) => setTimeout(resolve, 5));
      const concurrent = await executeBackup(payload, options);
      expect(concurrent.state).toBe("unknown");
      release();
      expect((await first).state).toBe("accepted");
      expect(calls).toBe(1);

      const rejectedStorage = createFilesystemStorage(rejectedRoot, "test/remote");
      let rejectedCalls = 0;
      const rejectsOnce = defineBackupExecutor({
        name: "test-rejects-once",
        mode: "remote",
        async execute(request: { requestId: string }) {
          rejectedCalls += 1;
          if (rejectedCalls === 1) {
            throw new BackupExecutorError("permission", "denied", "rejected");
          }
          return { requestId: request.requestId, state: "accepted" as const };
        },
      });
      const retryOptions = {
        ...options,
        storage: rejectedStorage,
        executor: rejectsOnce,
        occurrenceKey: "manual:rejected",
      };
      await expect(executeBackup(payload, retryOptions)).rejects.toThrow("denied");
      expect((await executeBackup(payload, retryOptions)).state).toBe("accepted");
      expect(rejectedCalls).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(rejectedRoot, { recursive: true, force: true });
    }
  });

  test("Payload manual dispatch carries the configured retention policy to a remote executor", async () => {
    const root = await mkdtemp(join(tmpdir(), "pb-executor-retention-dispatch-"));
    try {
      const storage = createFilesystemStorage(root, "test/retention-dispatch");
      let received: unknown;
      const remote = defineBackupExecutor({
        name: "retention-test-remote",
        mode: "remote",
        async execute(request) {
          received = request.retention;
          return { requestId: request.requestId, state: "accepted" as const };
        },
      });
      const resolved = resolveBackupsOptions(
        {
          storage,
          retention: { weekly: 0 },
          executor: remote,
          access: { manage: () => true },
        },
        {} as never,
      );
      const payload = { config: { custom: { [CUSTOM_KEY]: resolved } } } as never;
      const result = await queueBackup(payload, { req: {} as never });
      expect(result.execution?.state).toBe("accepted");
      expect(received).toEqual({ daily: 14, weekly: 0, monthly: 6 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("GitHub workflow scaffold", () => {
  test("writes safely in a monorepo and repeated initialization is a no-op", async () => {
    const root = await mkdtemp(join(tmpdir(), "pb-github-workflow-"));
    try {
      await mkdir(join(root, "apps", "admin"), { recursive: true });
      await writeFile(join(root, "apps", "admin", "package.json"), '{"name":"admin"}\n');
      await writeFile(
        join(root, "apps", "admin", "bun.lock"),
        '{"lockfileVersion":1,"workspaces":{}}\n',
      );
      const init = async () => {
        await Bun.spawn(["git", "-C", root, "init"], { stdout: "ignore", stderr: "ignore" }).exited;
        return generateGitHubActionsWorkflow({
          repositoryRoot: root,
          applicationDirectory: "apps/admin",
          workflowName: "nightly",
          scheduleCron: "0 */6 * * *",
        });
      };
      const first = await init();
      const second = await generateGitHubActionsWorkflow({
        repositoryRoot: root,
        applicationDirectory: "apps/admin",
        workflowName: "nightly",
        scheduleCron: "0 */6 * * *",
      });
      expect(first.unchanged).toBe(false);
      expect(second.unchanged).toBe(true);
      const workflow = await readFile(first.path, "utf8");
      expect(workflow).toContain('working-directory: "./apps/admin"');
      expect(workflow).toContain("workflow_dispatch:");
      expect(workflow).toContain(
        "description: Optional retention JSON supplied by a Payload-dispatched run",
      );
      expect(workflow).toContain(
        `PAYLOAD_BACKUPS_RETENTION: ${actionsExpression("inputs.retention || vars.PAYLOAD_BACKUPS_RETENTION")}`,
      );
      expect(workflow).toContain("runs-on: ubuntu-24.04");
      expect(workflow).toContain("curl gnupg age");
      expect(workflow).toContain("schedule:");
      expect(workflow).toContain("cron: '0 */6 * * *'");
      expect(workflow).not.toContain("pull_request");
      expect(workflow).toContain("persist-credentials: false");
      expect(workflow).toContain('echo "/usr/lib/postgresql/18/bin" >> "$GITHUB_PATH"');
      expect(workflow).toContain("github.event_name == 'schedule' ||");
      expect(workflow).toContain("vars.PAYLOAD_BACKUPS_GITHUB_SCHEDULE == 'enabled'");
      expect(workflow).toContain("permissions:\n  contents: read");
      expect(workflow).not.toContain("upload-artifact");
      expect(workflow).toContain(
        `PAYLOAD_BACKUPS_DATABASE_URL: ${actionsExpression("secrets.PAYLOAD_BACKUPS_DATABASE_URL")}`,
      );
      expect(workflow).not.toContain("PAYLOAD_BACKUPS_GITHUB_TOKEN");
      expect(workflow).not.toContain("pull_request:");
      const latest = await generateGitHubActionsWorkflow({
        repositoryRoot: root,
        applicationDirectory: "apps/admin",
        workflowName: "latest",
        runner: "ubuntu-latest",
      });
      expect(await readFile(latest.path, "utf8")).toContain("runs-on: ubuntu-latest");
      await expect(
        generateGitHubActionsWorkflow({
          repositoryRoot: root,
          applicationDirectory: "apps/admin",
          workflowName: "slim",
          runner: "ubuntu-slim",
        }),
      ).rejects.toThrow(/ubuntu-slim cannot install the required PostgreSQL tools/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("preserves customized workflows and rejects paths outside the workflow directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "pb-github-workflow-safe-"));
    try {
      await Bun.spawn(["git", "-C", root, "init"], { stdout: "ignore", stderr: "ignore" }).exited;
      await writeFile(join(root, "package.json"), '{"name":"app"}\n');
      await writeFile(join(root, "bun.lock"), '{"lockfileVersion":1,"workspaces":{}}\n');
      await mkdir(join(root, ".github", "workflows"), { recursive: true });
      const file = join(root, ".github", "workflows", "custom.yml");
      await writeFile(file, "name: user's workflow\n");
      await expect(
        generateGitHubActionsWorkflow({ repositoryRoot: root, workflowName: "custom" }),
      ).rejects.toThrow(/left unchanged/);
      expect(await readFile(file, "utf8")).toBe("name: user's workflow\n");
      await expect(
        generateGitHubActionsWorkflow({ repositoryRoot: root, workflowPath: ".github/other.yml" }),
      ).rejects.toThrow(/under .github\/workflows/);
      const explicitPath = await generateGitHubActionsWorkflow({
        repositoryRoot: root,
        workflowName: "ignored",
        workflowPath: ".github/workflows/manual.yml",
      });
      expect(explicitPath.path).toBe(join(root, ".github", "workflows", "manual.yml"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
