import type { BackupSchedulerAdapter, SchedulerHealth } from "../core/scheduler.js";
import { assertNamespace } from "../core/storage.js";
import { parseCron } from "../scheduler/cron.js";
import { assertSecret, signRequest } from "../scheduler/signing.js";

export type CloudflareBackupSchedulerOptions = {
  /** Worker origin, for example https://backups.example.workers.dev. No path. */
  workerUrl: string;
  /** Shared secret, at least 32 bytes. Read it from the environment, never from source. */
  secret: string;
};

/** Health from the Worker. `skippedCount` counts occurrences missed during the last downtime. */
export type CloudflareSchedulerHealth = SchedulerHealth & { skippedCount?: number };

const REQUEST_TIMEOUT_MS = 10_000;

/** Payload-side client for the Cloudflare Worker that owns the backup schedule. */
export const cloudflareBackupScheduler = (
  options: CloudflareBackupSchedulerOptions,
): BackupSchedulerAdapter => {
  assertSecret(options.secret);
  const origin = new URL(options.workerUrl);
  const local = origin.hostname === "localhost" || origin.hostname === "127.0.0.1";
  if (origin.protocol !== "https:" && !(origin.protocol === "http:" && local)) {
    throw new Error("workerUrl must use https; http is allowed only for localhost.");
  }
  if (origin.pathname !== "/" || origin.search !== "" || origin.hash !== "") {
    throw new Error("workerUrl must be the Worker origin without a path.");
  }

  const send = async (method: string, path: string, payload?: unknown): Promise<Response> => {
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const headers = await signRequest({ secret: options.secret, method, target: path, body });
    return fetch(new URL(path, origin), {
      method,
      headers: payload === undefined ? headers : { ...headers, "content-type": "application/json" },
      body: payload === undefined ? undefined : body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  };

  return {
    name: "cloudflare-worker",
    kind: "cloudflare",
    async syncSchedule(spec) {
      parseCron(spec.cron);
      assertNamespace(spec.namespace);
      const response = await send("POST", "/sync", { cron: spec.cron, namespace: spec.namespace });
      if (!response.ok) {
        throw new Error(`Cloudflare backup scheduler sync failed with HTTP ${response.status}.`);
      }
    },
    async health(): Promise<CloudflareSchedulerHealth> {
      const at = new Date().toISOString();
      try {
        const response = await send("GET", "/health");
        if (!response.ok) {
          return { status: "unavailable", lastError: { category: `http-${response.status}`, at } };
        }
        return (await response.json()) as CloudflareSchedulerHealth;
      } catch {
        return { status: "unavailable", lastError: { category: "unreachable", at } };
      }
    },
  };
};
