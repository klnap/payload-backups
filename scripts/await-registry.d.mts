export const DEADLINE_MS: number;
export const REQUEST_TIMEOUT_MS: number;
export const POLL_MS: number;

export class PermanentRegistryError extends Error {}
export class NotReadyError extends Error {}

export function unwrapNpmValue(value: unknown): unknown;

export function classifyNpmFailure(
  error: { code?: string; signal?: string | null; stderr?: string; message?: string },
  field: string,
  spec: string,
): PermanentRegistryError | NotReadyError;

type RegistryView = (spec: string, field: string, timeoutMs: number) => Promise<string | undefined>;

export function probeVersion(
  spec: string,
  timeoutMs: number,
  deps?: { view: RegistryView },
): Promise<string | undefined>;

export function probeAttestations(
  spec: string,
  timeoutMs: number,
  deps?: {
    view: RegistryView;
    fetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  },
): Promise<number>;

export type AwaitRegistryOptions = {
  name: string;
  version: string;
  deadlineMs?: number;
  requestTimeoutMs?: number;
  pollMs?: number;
  probeVersionFn?: (spec: string, timeoutMs: number) => Promise<string | undefined>;
  probeAttestationsFn?: (spec: string, timeoutMs: number) => Promise<unknown>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

export function awaitRegistry(options: AwaitRegistryOptions): Promise<void>;
