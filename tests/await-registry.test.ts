import { expect, test } from "bun:test";
import {
  awaitRegistry,
  classifyNpmFailure,
  NotReadyError,
  PermanentRegistryError,
  probeAttestations,
  probeVersion,
  unwrapNpmValue,
} from "../scripts/await-registry.mjs";

test("unwraps npm 12 scalar results while preserving multi-value results", () => {
  expect(unwrapNpmValue(["0.1.1"])).toBe("0.1.1");
  expect(unwrapNpmValue({ latest: "0.1.1" })).toEqual({ latest: "0.1.1" });
  expect(unwrapNpmValue(["a", "b"])).toEqual(["a", "b"]);
});

test("classifies registry propagation errors as retryable and access errors as permanent", () => {
  expect(
    classifyNpmFailure({ stderr: "E404 No match found" }, "version", "pkg@1.0.0"),
  ).toBeInstanceOf(NotReadyError);
  expect(classifyNpmFailure({ code: "ETIMEDOUT" }, "version", "pkg@1.0.0")).toBeInstanceOf(
    NotReadyError,
  );
  expect(
    classifyNpmFailure({ stderr: "E401 Unauthorized" }, "version", "pkg@1.0.0"),
  ).toBeInstanceOf(PermanentRegistryError);
  expect(classifyNpmFailure({ code: "ENOENT" }, "version", "pkg@1.0.0")).toBeInstanceOf(
    PermanentRegistryError,
  );
});

test("retries until the exact version and provenance are served", async () => {
  let now = 0;
  let versionAttempts = 0;
  let attestationAttempts = 0;
  const timeouts: number[] = [];
  const logs: string[] = [];

  await awaitRegistry({
    name: "@klnap/payload-backups",
    version: "0.1.1",
    deadlineMs: 35,
    requestTimeoutMs: 20,
    pollMs: 10,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    log: (line) => logs.push(line),
    probeVersionFn: async (spec, timeoutMs) => {
      expect(spec).toBe("@klnap/payload-backups@0.1.1");
      timeouts.push(timeoutMs);
      versionAttempts += 1;
      return versionAttempts < 3 ? "0.1.0" : "0.1.1";
    },
    probeAttestationsFn: async (_spec, timeoutMs) => {
      timeouts.push(timeoutMs);
      attestationAttempts += 1;
      if (attestationAttempts === 1) throw new NotReadyError("attestation not propagated");
      return 1;
    },
  });

  expect(versionAttempts).toBe(4);
  expect(attestationAttempts).toBe(2);
  expect(timeouts.every((timeout) => timeout <= 20)).toBe(true);
  expect(logs.at(-1)).toContain("and its attestations are served");
});

test("stops at the overall deadline and reports that publication must not be repeated", async () => {
  let now = 0;
  let attempts = 0;

  await expect(
    awaitRegistry({
      name: "@klnap/payload-backups",
      version: "0.1.1",
      deadlineMs: 25,
      requestTimeoutMs: 20,
      pollMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      log: () => {},
      probeVersionFn: async () => {
        attempts += 1;
        throw new NotReadyError("not served yet");
      },
    }),
  ).rejects.toThrow("dispatch release.yml on main with finalize_version=");

  expect(attempts).toBe(3);
  expect(now).toBe(25);
});

test("does not retry authentication failures", async () => {
  let attempts = 0;
  await expect(
    awaitRegistry({
      name: "pkg",
      version: "1.0.0",
      deadlineMs: 100,
      now: () => 0,
      sleep: async () => {
        throw new Error("should not sleep");
      },
      probeVersionFn: async () => {
        attempts += 1;
        throw new PermanentRegistryError("npm rejected the read");
      },
    }),
  ).rejects.toThrow("npm rejected the read");
  expect(attempts).toBe(1);
});

test("retries a missing attestation endpoint and accepts a populated response", async () => {
  let calls = 0;
  const deps = {
    view: async () => "https://registry.npmjs.org/-/npm/v1/attestations/example",
    fetch: async () => {
      calls += 1;
      return calls === 1
        ? new Response("", { status: 404 })
        : new Response(JSON.stringify({ attestations: [{ bundle: {} }] }), { status: 200 });
    },
  };

  await expect(probeAttestations("pkg@1.0.0", 1000, deps)).rejects.toBeInstanceOf(NotReadyError);
  await expect(probeAttestations("pkg@1.0.0", 1000, deps)).resolves.toBe(1);
});

test("treats forbidden provenance access as a permanent failure", async () => {
  await expect(
    probeAttestations("pkg@1.0.0", 1000, {
      view: async () => "https://registry.npmjs.org/-/npm/v1/attestations/example",
      fetch: async () => new Response("", { status: 403 }),
    }),
  ).rejects.toBeInstanceOf(PermanentRegistryError);
});

test("classifies a missing exact version as retryable", async () => {
  await expect(
    probeVersion("pkg@1.0.0", 1000, {
      view: async () => {
        throw Object.assign(new Error("not found"), { stderr: "E404 No match found" });
      },
    }),
  ).rejects.toBeInstanceOf(NotReadyError);
});
