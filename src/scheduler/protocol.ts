/**
 * Wire protocol between the Cloudflare Worker and the Payload dispatch endpoint. The Worker sends
 * a dispatch for each scheduled occurrence; the endpoint answers 202 when it accepts the occurrence
 * and 200 when the same occurrence was already accepted. The Worker treats both as success.
 */

export const DISPATCH_PATH = "/api/payload-backups/dispatch";
export const MAX_DISPATCH_ATTEMPTS = 8;
const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 3_600_000;

export type OccurrenceDispatch = {
  /** Deterministic: `${namespace}@${scheduledFor}`. The same occurrence always has the same key. */
  key: string;
  namespace: string;
  scheduledFor: string;
};

export const occurrenceKey = (namespace: string, instantMs: number): string =>
  `${namespace}@${new Date(instantMs).toISOString()}`;

/**
 * Exponential backoff for the failed attempt number `attempt` (1-based), with jitter in
 * [delay / 2, delay]. The base doubles per attempt and is capped at one hour.
 */
export const retryDelayMs = (attempt: number, random: () => number = Math.random): number => {
  const capped = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_CAP_MS);
  return Math.floor(capped * (0.5 + random() / 2));
};
