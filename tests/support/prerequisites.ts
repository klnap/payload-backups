import { describe, test } from "bun:test";

/** Set by `bun run test`. Then a missing tool or database URL fails its suite instead of skipping it. */
const required = process.env.PAYLOAD_BACKUPS_REQUIRE_TOOLS === "1";

/** Lists what a suite needs that this host lacks: executables on PATH and environment variables. */
export const missingPrerequisites = (
  tools: readonly string[],
  env: readonly string[] = [],
): string[] => [
  ...tools.filter((tool) => !Bun.which(tool)).map((tool) => `the ${tool} executable`),
  ...env.filter((name) => !process.env[name]).map((name) => `the ${name} environment variable`),
];

/**
 * Returns the suite registrar for a list of missing prerequisites. Nothing missing registers a normal
 * suite. A missing item fails the suite in a required run, and skips it with a printed line otherwise.
 */
export const suiteWith =
  (missing: readonly string[]) =>
  (name: string, body: () => void): void => {
    if (missing.length === 0) {
      describe(name, body);
      return;
    }
    const list = missing.join(", ");
    if (required) {
      describe(name, () => {
        test("required prerequisites are present", () => {
          throw new Error(
            `${name} cannot run: missing ${list}. PAYLOAD_BACKUPS_REQUIRE_TOOLS=1 does not allow skipping.`,
          );
        });
      });
      return;
    }
    console.warn(`payload-backups: skipped "${name}": missing ${list}.`);
    describe.skip(name, body);
  };
