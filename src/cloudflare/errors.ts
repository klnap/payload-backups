/**
 * Stable error codes for `payload-backups init cloudflare` and the Cloudflare first-deployment
 * procedure. Exit status 2 means refused or usage error (nothing changed); 1 means the operation
 * failed.
 */
export const CLOUDFLARE_ERRORS = {
  DIRECTORY_CONFLICT: { exitStatus: 2 },
  WORKER_NAME_CONFLICT: { exitStatus: 2 },
  INVALID_WORKER_NAME: { exitStatus: 2 },
  INVALID_TARGET_PATH: { exitStatus: 2 },
  SCAFFOLD_INCOMPLETE: { exitStatus: 2 },
  /** Another init of the same Worker holds the lock. Retry after it finishes. */
  INIT_IN_PROGRESS: { exitStatus: 2 },
  PERMISSION_DENIED: { exitStatus: 1 },
  MISSING_CONFIGURATION: { exitStatus: 2 },
  CLOUDFLARE_ACCOUNT_MISMATCH: { exitStatus: 1 },
  WORKER_DEPLOYMENT_FAILED: { exitStatus: 1 },
} as const;

export type CloudflareErrorCode = keyof typeof CLOUDFLARE_ERRORS;

export class CloudflareError extends Error {
  readonly code: CloudflareErrorCode;
  readonly exitStatus: number;

  constructor(code: CloudflareErrorCode, message: string) {
    super(message);
    this.name = "CloudflareError";
    this.code = code;
    this.exitStatus = CLOUDFLARE_ERRORS[code].exitStatus;
  }
}
