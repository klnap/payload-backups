/**
 * Cloudflare Worker and Durable Object that own the backup schedule. The Worker authenticates
 * requests, routes them to one `BackupScheduler` object, and runs the hourly reconciliation. The
 * Durable Object keeps the synced schedule in SQLite-backed storage, holds one alarm for the next
 * occurrence, and dispatches each occurrence to the Payload endpoint. It never runs a backup.
 *
 * Imports only Web APIs and this package's pure modules. Wrangler bundles this file, so it must
 * not import Node-only modules or the Payload backup lifecycle.
 */

import { assertNamespace, BackupStorageError } from "../core/storage.js";
import { CronError, parseCron } from "../scheduler/cron.js";
import type { OccurrenceDispatch } from "../scheduler/protocol.js";
import {
  readSchedulerRequestBody,
  SchedulerRequestBodyTooLargeError,
  signRequest,
  verifyRequest,
} from "../scheduler/signing.js";
import {
  alarmRepair,
  type DispatchResult,
  healthOf,
  initialState,
  onDispatchResult,
  onWake,
  plannedAlarm,
  registerSchedule,
  type SchedulerState,
} from "./machine.js";

type DurableObjectStorageLike = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
};

type DurableObjectStateLike = { readonly storage: DurableObjectStorageLike };

type DurableObjectNamespaceLike = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};

export type Env = {
  BACKUP_SCHEDULER: DurableObjectNamespaceLike;
  /** Worker secret, at least 32 bytes. Never a `vars` entry. */
  BACKUP_SCHEDULER_SECRET?: string;
  /** Full URL of the Payload dispatch endpoint. */
  BACKUP_DISPATCH_URL?: string;
};

const STATE_KEY = "state";
/** One scheduler object per Worker: the schedule is single-tenant by design. */
const SCHEDULER_NAME = "backup-scheduler";
const INTERNAL_ORIGIN = "https://backup-scheduler.internal";
const DISPATCH_TIMEOUT_MS = 10_000;
const ROUTES = new Set(["POST /sync", "GET /health"]);

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

const errorMessage = (error: unknown): string =>
  error instanceof CronError || error instanceof BackupStorageError
    ? error.message
    : "Invalid sync request.";

export class BackupScheduler {
  private readonly ctx: DurableObjectStateLike;
  private readonly env: Env;

  constructor(ctx: DurableObjectStateLike, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/sync" && request.method === "POST") {
      try {
        return this.sync(await readSchedulerRequestBody(request));
      } catch (error) {
        if (error instanceof SchedulerRequestBodyTooLargeError) {
          return json({ error: "payload-too-large" }, 413);
        }
        throw error;
      }
    }
    if (url.pathname === "/health" && request.method === "GET") {
      return json(healthOf(await this.load(), await this.ctx.storage.getAlarm()));
    }
    if (url.pathname === "/reconcile" && request.method === "POST") {
      await this.repairAlarm(await this.load());
      return json({ status: "reconciled" });
    }
    return json({ error: "not-found" }, 404);
  }

  /** Runs on every alarm: dispatch the due or pending occurrence, then set the next alarm. */
  async alarm(): Promise<void> {
    let state = await this.load();
    const step = onWake(state, Date.now());
    state = step.state;
    if (step.dispatch) {
      await this.save(state);
      state = onDispatchResult(state, await this.dispatch(step.dispatch), Date.now());
    }
    await this.save(state);
    await this.repairAlarm(state);
  }

  private async sync(body: string): Promise<Response> {
    let spec: { cron: string; namespace: string };
    try {
      const parsed = JSON.parse(body) as Partial<{ cron: unknown; namespace: unknown }>;
      if (typeof parsed.cron !== "string" || typeof parsed.namespace !== "string") {
        return json(
          { error: "invalid-request", message: "cron and namespace must be strings." },
          400,
        );
      }
      parseCron(parsed.cron);
      assertNamespace(parsed.namespace);
      spec = { cron: parsed.cron, namespace: parsed.namespace };
    } catch (error) {
      return json({ error: "invalid-request", message: errorMessage(error) }, 400);
    }

    const current = await this.load();
    const next = registerSchedule(current, spec, Date.now());
    if (next !== current) {
      await this.save(next);
    }
    await this.repairAlarm(next);
    return json({ status: "synced" });
  }

  private async load(): Promise<SchedulerState> {
    return (await this.ctx.storage.get<SchedulerState>(STATE_KEY)) ?? initialState();
  }

  private async save(state: SchedulerState): Promise<void> {
    await this.ctx.storage.put(STATE_KEY, state);
  }

  /** Sets or removes the alarm only when it differs from the plan. */
  private async repairAlarm(state: SchedulerState): Promise<void> {
    const repair = alarmRepair(await this.ctx.storage.getAlarm(), plannedAlarm(state));
    if (repair.action === "set") {
      await this.ctx.storage.setAlarm(repair.at);
    } else if (repair.action === "delete") {
      await this.ctx.storage.deleteAlarm();
    }
  }

  private async dispatch(occurrence: OccurrenceDispatch): Promise<DispatchResult> {
    const url = this.env.BACKUP_DISPATCH_URL;
    const secret = this.env.BACKUP_SCHEDULER_SECRET;
    if (!url || !secret) {
      return { ok: false, category: "misconfigured" };
    }

    const body = JSON.stringify(occurrence);
    const target = new URL(url);
    try {
      const headers = await signRequest({
        secret,
        method: "POST",
        target: `${target.pathname}${target.search}`,
        body,
      });
      const response = await fetch(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
      });
      // 202 accepted and 200 duplicate both mean the occurrence is with Payload.
      if (response.status === 202 || response.status === 200) {
        return { ok: true };
      }
      return { ok: false, category: `http-${response.status}` };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return { ok: false, category: timedOut ? "timeout" : "network" };
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const secret = env.BACKUP_SCHEDULER_SECRET;
    if (!secret) {
      return json({ error: "misconfigured" }, 500);
    }
    const url = new URL(request.url);
    if (!ROUTES.has(`${request.method} ${url.pathname}`)) {
      return json({ error: "not-found" }, 404);
    }

    let body: string;
    try {
      body = await readSchedulerRequestBody(request);
    } catch (error) {
      if (error instanceof SchedulerRequestBodyTooLargeError) {
        return json({ error: "payload-too-large" }, 413);
      }
      throw error;
    }
    const verdict = await verifyRequest({
      secret,
      method: request.method,
      target: `${url.pathname}${url.search}`,
      body,
      headers: request.headers,
    });
    if (verdict !== "ok") {
      return json({ error: "unauthorized", reason: verdict }, 401);
    }

    const stub = env.BACKUP_SCHEDULER.get(env.BACKUP_SCHEDULER.idFromName(SCHEDULER_NAME));
    return stub.fetch(
      new Request(`${INTERNAL_ORIGIN}${url.pathname}`, {
        method: request.method,
        body: request.method === "GET" ? null : body,
      }),
    );
  },

  async scheduled(_controller: unknown, env: Env): Promise<void> {
    const stub = env.BACKUP_SCHEDULER.get(env.BACKUP_SCHEDULER.idFromName(SCHEDULER_NAME));
    await stub.fetch(new Request(`${INTERNAL_ORIGIN}/reconcile`, { method: "POST" }));
  },
};
