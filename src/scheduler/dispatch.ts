/**
 * Payload-side dispatch endpoint. It authenticates the Worker's signed request, checks the
 * occurrence key, and hands the occurrence to `accept`. The lifecycle entry point is the only
 * thing that starts a backup, so `accept` is supplied by that workstream.
 */

import { type OccurrenceDispatch, occurrenceKey } from "./protocol.js";
import {
  readSchedulerRequestBody,
  SchedulerRequestBodyTooLargeError,
  verifyRequest,
} from "./signing.js";

export type AcceptOccurrence = (
  occurrence: OccurrenceDispatch,
) => Promise<"accepted" | "duplicate">;

const json = (value: unknown, status: number): Response =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** 202 when accepted, 200 when the occurrence was already accepted, 401 for failed authentication. */
export const handleBackupDispatch = async (
  request: Request,
  options: { secret: string; accept: AcceptOccurrence },
): Promise<Response> => {
  if (request.method !== "POST") {
    return json({ error: "method-not-allowed" }, 405);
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
  const url = new URL(request.url);
  const verdict = await verifyRequest({
    secret: options.secret,
    method: request.method,
    target: `${url.pathname}${url.search}`,
    body,
    headers: request.headers,
  });
  if (verdict !== "ok") {
    return json({ error: "unauthorized", reason: verdict }, 401);
  }

  let occurrence: OccurrenceDispatch;
  try {
    const parsed = JSON.parse(body) as Partial<OccurrenceDispatch>;
    if (
      typeof parsed.key !== "string" ||
      typeof parsed.namespace !== "string" ||
      typeof parsed.scheduledFor !== "string" ||
      Number.isNaN(Date.parse(parsed.scheduledFor)) ||
      parsed.key !== occurrenceKey(parsed.namespace, Date.parse(parsed.scheduledFor))
    ) {
      return json({ error: "invalid-occurrence" }, 400);
    }
    occurrence = {
      key: parsed.key,
      namespace: parsed.namespace,
      scheduledFor: parsed.scheduledFor,
    };
  } catch {
    return json({ error: "invalid-occurrence" }, 400);
  }

  const outcome = await options.accept(occurrence);
  return outcome === "accepted"
    ? json({ key: occurrence.key }, 202)
    : json({ key: occurrence.key, duplicate: true }, 200);
};
