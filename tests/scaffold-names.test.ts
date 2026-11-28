import { describe, expect, test } from "bun:test";
import { CLOUDFLARE_ERRORS, CloudflareError } from "../src/cloudflare/errors.js";
import { assertWorkerName, effectiveWorkerNames } from "../src/cloudflare/naming.js";

const rejection = (name: string, environments?: string[]): CloudflareError => {
  try {
    assertWorkerName(name, environments);
  } catch (error) {
    return error as CloudflareError;
  }
  throw new Error(`expected "${name}" to be rejected`);
};

describe("Worker name rules", () => {
  test("accepts lowercase letters, digits and inner hyphens, starting with a letter", () => {
    for (const name of ["a", "payload-backups", "backup2", "payload-backups-secondary", "a-1-b"]) {
      expect(() => assertWorkerName(name)).not.toThrow();
    }
  });

  test("accepts exactly 63 characters and rejects 64", () => {
    const at63 = `a${"b".repeat(62)}`;
    expect(at63.length).toBe(63);
    expect(() => assertWorkerName(at63)).not.toThrow();
    const error = rejection(`${at63}b`);
    expect(error.code).toBe("INVALID_WORKER_NAME");
    expect(error.message).toContain(`${at63}b`);
  });

  test("rejects uppercase, underscores, dots, spaces, a leading digit or hyphen, a trailing hyphen, and empty names", () => {
    for (const name of [
      "Payload",
      "payload_backups",
      "payload.backups",
      "payload backups",
      "1backup",
      "-backup",
      "backup-",
      "",
    ]) {
      const error = rejection(name);
      expect(error.code, name).toBe("INVALID_WORKER_NAME");
      expect(error.message, name).toContain(`"${name}"`);
    }
  });

  test("composes environment names as <name>-<environment>, as Wrangler does", () => {
    expect(effectiveWorkerNames("payload-backups", ["staging"])).toEqual([
      "payload-backups",
      "payload-backups-staging",
    ]);
    expect(effectiveWorkerNames("payload-backups")).toEqual(["payload-backups"]);
  });

  test("an effective environment name over 63 characters is rejected with that name", () => {
    const base = `a${"b".repeat(54)}`;
    expect(() => assertWorkerName(base, ["staging"])).not.toThrow();
    const error = rejection(`${base}b`, ["staging"]);
    expect(error.code).toBe("INVALID_WORKER_NAME");
    expect(error.message).toContain(`"${base}b-staging"`);
  });

  test("an environment name that breaks the rule is rejected with the composed name", () => {
    const error = rejection("payload-backups", ["Prod"]);
    expect(error.code).toBe("INVALID_WORKER_NAME");
    expect(error.message).toContain('"payload-backups-Prod"');
  });
});

describe("CloudflareError", () => {
  test("each code carries its exit status: 2 for refusals and usage, 1 for failed operations", () => {
    expect(new CloudflareError("DIRECTORY_CONFLICT", "x").exitStatus).toBe(2);
    expect(new CloudflareError("PERMISSION_DENIED", "x").exitStatus).toBe(1);
    expect(new CloudflareError("WORKER_DEPLOYMENT_FAILED", "x").exitStatus).toBe(1);
    expect(new CloudflareError("CLOUDFLARE_ACCOUNT_MISMATCH", "x").exitStatus).toBe(1);
    expect(Object.keys(CLOUDFLARE_ERRORS).sort()).toEqual(
      [
        "CLOUDFLARE_ACCOUNT_MISMATCH",
        "DIRECTORY_CONFLICT",
        "INIT_IN_PROGRESS",
        "INVALID_TARGET_PATH",
        "INVALID_WORKER_NAME",
        "MISSING_CONFIGURATION",
        "PERMISSION_DENIED",
        "SCAFFOLD_INCOMPLETE",
        "WORKER_DEPLOYMENT_FAILED",
        "WORKER_NAME_CONFLICT",
      ].sort(),
    );
  });
});
