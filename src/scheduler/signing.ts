/**
 * HMAC-SHA256 request signing shared by the Payload side and the Cloudflare Worker.
 *
 * Canonical string, one field per line: `v1`, upper-case method, request target (path and query),
 * Unix timestamp in seconds, and the lowercase hex SHA-256 of the body. The signature is sent as
 * lowercase hex in `x-backup-signature`; the timestamp in `x-backup-timestamp`.
 */

export const SIGNATURE_HEADER = "x-backup-signature";
export const TIMESTAMP_HEADER = "x-backup-timestamp";
export const SIGNATURE_WINDOW_SECONDS = 300;
export const MIN_SECRET_BYTES = 32;
/** Dispatch and schedule-sync messages contain only a small occurrence or cron configuration. */
export const MAX_SCHEDULER_REQUEST_BYTES = 16 * 1024;

export class SchedulerRequestBodyTooLargeError extends Error {
  constructor() {
    super("Scheduler request body exceeds the configured size limit.");
    this.name = "SchedulerRequestBodyTooLargeError";
  }
}

/** Reads a bounded UTF-8 request body without first buffering an untrusted body of arbitrary size. */
export const readSchedulerRequestBody = async (request: Request): Promise<string> => {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_SCHEDULER_REQUEST_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new SchedulerRequestBodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
};

export type VerifyResult = "ok" | "unsigned" | "stale" | "mismatch";

const encoder = new TextEncoder();

/** Throws unless the shared secret is at least `MIN_SECRET_BYTES` bytes of UTF-8. */
export const assertSecret = (secret: string): void => {
  if (encoder.encode(secret).byteLength < MIN_SECRET_BYTES) {
    throw new Error(`Backup scheduler secret must be at least ${MIN_SECRET_BYTES} bytes.`);
  }
};

const toHex = (buffer: ArrayBuffer): string =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

const sha256Hex = async (body: string): Promise<string> =>
  toHex(await crypto.subtle.digest("SHA-256", encoder.encode(body)));

const hmacKey = (secret: string): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);

const signature = async (
  secret: string,
  method: string,
  target: string,
  timestamp: string,
  body: string,
): Promise<string> => {
  const canonical = ["v1", method.toUpperCase(), target, timestamp, await sha256Hex(body)].join(
    "\n",
  );
  return toHex(await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(canonical)));
};

/** Returns the two headers that authenticate one request. `target` is path plus query. */
export const signRequest = async (options: {
  secret: string;
  method: string;
  target: string;
  body: string;
  nowMs?: number;
}): Promise<Record<string, string>> => {
  assertSecret(options.secret);
  const timestamp = String(Math.floor((options.nowMs ?? Date.now()) / 1000));
  return {
    [TIMESTAMP_HEADER]: timestamp,
    [SIGNATURE_HEADER]: await signature(
      options.secret,
      options.method,
      options.target,
      timestamp,
      options.body,
    ),
  };
};

/** Compares two strings without returning early on the first differing character. */
export const timingSafeEqual = (left: string, right: string): boolean => {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index++) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
};

/** Verifies a request signed by `signRequest`. Callers map every result except "ok" to 401. */
export const verifyRequest = async (options: {
  secret: string;
  method: string;
  target: string;
  body: string;
  headers: Headers;
  nowMs?: number;
}): Promise<VerifyResult> => {
  assertSecret(options.secret);
  const timestamp = options.headers.get(TIMESTAMP_HEADER);
  const provided = options.headers.get(SIGNATURE_HEADER);
  if (timestamp === null || provided === null) {
    return "unsigned";
  }
  if (!/^\d+$/.test(timestamp)) {
    return "mismatch";
  }
  const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_WINDOW_SECONDS) {
    return "stale";
  }
  const expected = await signature(
    options.secret,
    options.method,
    options.target,
    timestamp,
    options.body,
  );
  return timingSafeEqual(expected, provided) ? "ok" : "mismatch";
};
