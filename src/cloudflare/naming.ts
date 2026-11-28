import { CloudflareError } from "./errors.js";

const WORKER_NAME = /^[a-z][a-z0-9-]*$/;
const MAX_WORKER_NAME_LENGTH = 63;

/**
 * Wrangler deploys each environment as its own Worker named `<name>-<environment>` (its
 * `appendEnvName` rule). Each effective name must pass the same rule as the base name.
 */
export const effectiveWorkerNames = (
  name: string,
  environments: readonly string[] = [],
): string[] => [name, ...environments.map((environment) => `${name}-${environment}`)];

const isValidWorkerName = (name: string): boolean =>
  name.length <= MAX_WORKER_NAME_LENGTH && WORKER_NAME.test(name) && !name.endsWith("-");

/** Throws INVALID_WORKER_NAME, naming the first failing effective name. */
export const assertWorkerName = (name: string, environments: readonly string[] = []): void => {
  for (const effective of effectiveWorkerNames(name, environments)) {
    if (!isValidWorkerName(effective)) {
      throw new CloudflareError(
        "INVALID_WORKER_NAME",
        `Invalid Worker name "${effective}". Use 1-63 lowercase letters, digits and hyphens, start with a letter, and do not end with a hyphen.`,
      );
    }
  }
};
