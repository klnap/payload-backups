import { expect, test } from "bun:test";
import { releaseOutcome } from "../scripts/release-outcome.js";

const skipped = {
  version: "skipped",
  pack: "skipped",
  publish: "skipped",
  published: "",
  publicationVerify: "skipped",
  createRelease: "skipped",
  verify: "skipped",
  verifyOnly: "skipped",
} as const;

test("reports no-release without claiming publication", () => {
  expect(releaseOutcome({ prepare: "success", mode: "none", ...skipped })).toBe("no-release");
});

test("reports versioning without claiming publication", () => {
  expect(
    releaseOutcome({
      prepare: "success",
      mode: "version",
      ...skipped,
      version: "success",
    }),
  ).toBe("versioned");
});

test("reports publication only after the pack, publish, and verification jobs pass", () => {
  expect(
    releaseOutcome({
      prepare: "success",
      mode: "publish",
      version: "skipped",
      pack: "success",
      publish: "success",
      published: "true",
      publicationVerify: "success",
      createRelease: "success",
      verify: "success",
      verifyOnly: "skipped",
    }),
  ).toBe("published");
});

test("fails when preparation, versioning, packing, publishing, or verification fails", () => {
  expect(() => releaseOutcome({ prepare: "skipped", mode: "", ...skipped })).toThrow();
  expect(() => releaseOutcome({ prepare: "success", mode: "version", ...skipped })).toThrow();
  expect(() =>
    releaseOutcome({
      prepare: "success",
      mode: "publish",
      version: "skipped",
      pack: "failure",
      publish: "skipped",
      published: "",
      publicationVerify: "skipped",
      createRelease: "skipped",
      verify: "skipped",
      verifyOnly: "skipped",
    }),
  ).toThrow();
  expect(() =>
    releaseOutcome({
      prepare: "success",
      mode: "publish",
      version: "skipped",
      pack: "success",
      publish: "failure",
      published: "",
      publicationVerify: "skipped",
      createRelease: "skipped",
      verify: "skipped",
      verifyOnly: "skipped",
    }),
  ).toThrow();
  expect(() =>
    releaseOutcome({
      prepare: "success",
      mode: "publish",
      version: "skipped",
      pack: "success",
      publish: "success",
      published: "true",
      publicationVerify: "success",
      createRelease: "success",
      verify: "failure",
      verifyOnly: "skipped",
    }),
  ).toThrow();
});

test("fails closed when a publish retry reports no newly published package", () => {
  expect(() =>
    releaseOutcome({
      prepare: "success",
      mode: "publish",
      version: "skipped",
      pack: "success",
      publish: "success",
      published: "false",
      publicationVerify: "skipped",
      createRelease: "skipped",
      verify: "skipped",
      verifyOnly: "skipped",
    }),
  ).toThrow("Do not retry publication blindly");
});

test("fails when npm publication succeeds but release metadata does not", () => {
  expect(() =>
    releaseOutcome({
      prepare: "success",
      mode: "publish",
      version: "skipped",
      pack: "success",
      publish: "success",
      published: "true",
      publicationVerify: "success",
      createRelease: "failure",
      verify: "skipped",
      verifyOnly: "skipped",
    }),
  ).toThrow("source tag or GitHub Release metadata");
});

test("fails when npm publication does not pass registry verification", () => {
  expect(() =>
    releaseOutcome({
      prepare: "success",
      mode: "publish",
      version: "skipped",
      pack: "success",
      publish: "success",
      published: "true",
      publicationVerify: "failure",
      createRelease: "skipped",
      verify: "skipped",
      verifyOnly: "skipped",
    }),
  ).toThrow("registry integrity, provenance, and signature verification");
});

test("supports read-only verification of an already published release", () => {
  expect(
    releaseOutcome({
      prepare: "success",
      mode: "verify-only",
      version: "skipped",
      pack: "skipped",
      publish: "skipped",
      published: "",
      publicationVerify: "skipped",
      createRelease: "skipped",
      verify: "skipped",
      verifyOnly: "success",
    }),
  ).toBe("verified");
  expect(() =>
    releaseOutcome({
      prepare: "success",
      mode: "verify-only",
      version: "skipped",
      pack: "skipped",
      publish: "skipped",
      published: "",
      publicationVerify: "skipped",
      createRelease: "skipped",
      verify: "skipped",
      verifyOnly: "failure",
    }),
  ).toThrow("read-only release check");
});
