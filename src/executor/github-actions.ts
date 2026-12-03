import {
  type BackupExecutionRequest,
  type BackupExecutionResult,
  type BackupExecutorAdapter,
  BackupExecutorError,
  defineBackupExecutor,
} from "../core/executor.js";
import { normalizeRetentionPolicy } from "../core/retention.js";

export type GitHubActionsBackupExecutorOptions = {
  owner: string;
  repository: string;
  workflow: string;
  /** Fixed server-side ref; prefer the repository's default branch. Admin requests cannot select it. */
  ref: string;
  /** Fine-grained token restricted to this repository with Actions: write. */
  token: string;
};

export class GitHubActionsExecutorError extends BackupExecutorError {
  readonly category: "authentication" | "permission" | "rate-limit" | "configuration";
  constructor(category: GitHubActionsExecutorError["category"]) {
    super(
      category,
      category === "authentication"
        ? "GitHub Actions authentication failed. Check the repository-scoped token."
        : category === "permission"
          ? "GitHub Actions denied the workflow request. Check repository, workflow, ref and token permissions."
          : category === "rate-limit"
            ? "GitHub Actions API rate limit reached. Retry after the reset time."
            : "GitHub Actions rejected the configured repository or workflow.",
      "rejected",
    );
    this.name = "GitHubActionsExecutorError";
    this.category = category;
  }
}

type WorkflowRun = {
  id?: unknown;
  html_url?: unknown;
  status?: unknown;
  conclusion?: unknown;
  display_title?: unknown;
};

type ApiResponse = {
  workflow_run_id?: unknown;
};

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPOSITORY = /^[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW = /^(?:[A-Za-z0-9._-]+\.ya?ml|[0-9]+)$/;
const REF = /^[A-Za-z0-9._/-]{1,255}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const API = "https://api.github.com";

const checkedRunUrl = (owner: string, repository: string, id: string) =>
  `https://github.com/${owner}/${repository}/actions/runs/${id}`;

const stateOf = (run: WorkflowRun): BackupExecutionResult["state"] => {
  if (
    run.status === "queued" ||
    run.status === "waiting" ||
    run.status === "pending" ||
    run.status === "requested"
  ) {
    return "accepted";
  }
  if (run.status === "in_progress") return "running";
  if (run.status === "completed") return run.conclusion === "success" ? "completed" : "failed";
  return "unknown";
};

const safeRequest = (request: BackupExecutionRequest) => {
  if (!REQUEST_ID.test(request.requestId)) {
    throw new TypeError(
      "requestId must use 1 to 128 letters, digits, dots, underscores, colons, or hyphens.",
    );
  }
  if (request.trigger !== "manual" && request.trigger !== "schedule") {
    throw new TypeError("trigger must be manual or schedule.");
  }
};

/** Dispatches a protected workflow and reports runner state separately from request acceptance. */
export const githubActionsBackupExecutor = (
  options: GitHubActionsBackupExecutorOptions,
): BackupExecutorAdapter => {
  if (
    !OWNER.test(options.owner) ||
    !REPOSITORY.test(options.repository) ||
    !WORKFLOW.test(options.workflow) ||
    !REF.test(options.ref) ||
    !options.token ||
    /\s/.test(options.token)
  ) {
    throw new TypeError("Invalid GitHub Actions executor configuration.");
  }
  const base = `${API}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repository)}/actions`;
  const authHeaders = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${options.token}`,
    "x-github-api-version": "2022-11-28",
    "content-type": "application/json",
  };

  const request = async (url: string, init?: RequestInit) => {
    try {
      return await fetch(url, {
        ...init,
        headers: { ...authHeaders, ...(init?.headers ?? {}) },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return undefined;
    }
  };

  const classifyHttpError = (response: Response) => {
    if (response.status === 401) throw new GitHubActionsExecutorError("authentication");
    if (response.status === 403 || response.status === 429) {
      if (
        response.status === 429 ||
        response.headers.get("x-ratelimit-remaining") === "0" ||
        response.headers.has("retry-after")
      ) {
        throw new GitHubActionsExecutorError("rate-limit");
      }
      throw new GitHubActionsExecutorError("permission");
    }
    if (response.status === 404 || response.status === 422) {
      throw new GitHubActionsExecutorError("configuration");
    }
  };

  const adapter = {
    name: "github-actions",
    mode: "remote" as const,
    databaseEngines: ["postgres"] as const,
    async execute(execution: BackupExecutionRequest): Promise<BackupExecutionResult> {
      safeRequest(execution);
      const inputs = {
        request_id: execution.requestId,
        ...(execution.retention !== undefined && {
          retention: JSON.stringify(normalizeRetentionPolicy(execution.retention)),
        }),
      };
      const response = await request(
        `${base}/workflows/${encodeURIComponent(options.workflow)}/dispatches`,
        {
          method: "POST",
          body: JSON.stringify({
            ref: options.ref,
            inputs,
          }),
        },
      );
      if (!response) {
        return {
          requestId: execution.requestId,
          state: "unknown",
          message: "Dispatch outcome is unknown; do not retry with a new request ID.",
        };
      }
      if (response.status !== 200 && response.status !== 204) {
        classifyHttpError(response);
        if (response.status >= 500) {
          return {
            requestId: execution.requestId,
            state: "unknown",
            message: "GitHub could not confirm the dispatch outcome.",
          };
        }
        throw new GitHubActionsExecutorError("configuration");
      }
      if (response.status === 204) {
        return { requestId: execution.requestId, state: "accepted" };
      }
      const body = (await response.json().catch(() => undefined)) as ApiResponse | undefined;
      const id =
        typeof body?.workflow_run_id === "number" && Number.isSafeInteger(body.workflow_run_id)
          ? String(body.workflow_run_id)
          : undefined;
      return {
        requestId: execution.requestId,
        state: "accepted",
        ...(id && {
          runId: id,
          runUrl: checkedRunUrl(options.owner, options.repository, id),
        }),
      };
    },
    async status(
      execution: BackupExecutionRequest,
      previous?: BackupExecutionResult,
    ): Promise<BackupExecutionResult> {
      safeRequest(execution);
      let run: WorkflowRun | undefined;
      if (previous?.runId && /^[1-9][0-9]*$/.test(previous.runId)) {
        const response = await request(`${base}/runs/${previous.runId}`, { method: "GET" });
        if (!response) return { ...previous, state: "unknown" };
        if (!response.ok) {
          classifyHttpError(response);
          return { ...previous, state: "unknown" };
        }
        run = (await response.json().catch(() => undefined)) as WorkflowRun | undefined;
      } else {
        const response = await request(
          `${base}/workflows/${encodeURIComponent(options.workflow)}/runs?event=workflow_dispatch&per_page=100`,
          { method: "GET" },
        );
        if (!response) return { requestId: execution.requestId, state: "unknown" };
        if (!response.ok) {
          classifyHttpError(response);
          return { requestId: execution.requestId, state: "unknown" };
        }
        const body = (await response.json().catch(() => undefined)) as
          | { workflow_runs?: WorkflowRun[] }
          | undefined;
        const title = `Payload backup ${execution.requestId}`;
        run = body?.workflow_runs?.find((candidate) => candidate.display_title === title);
      }
      const id =
        typeof run?.id === "number" && Number.isSafeInteger(run.id)
          ? String(run.id)
          : previous?.runId;
      return {
        requestId: execution.requestId,
        state: run ? stateOf(run) : "unknown",
        ...(id && {
          runId: id,
          runUrl: checkedRunUrl(options.owner, options.repository, id),
        }),
      };
    },
  };
  return defineBackupExecutor(adapter);
};
