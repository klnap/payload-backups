type JobResult = "success" | "failure" | "cancelled" | "skipped";

type ReleaseOutcomeInput = {
  prepare: JobResult;
  mode: string;
  version: JobResult;
  pack: JobResult;
  publish: JobResult;
  published: string;
  publicationVerify: JobResult;
  createRelease: JobResult;
  verify: JobResult;
  verifyOnly: JobResult;
};

export function releaseOutcome(
  input: ReleaseOutcomeInput,
): "no-release" | "versioned" | "published" | "verified" {
  if (input.prepare !== "success")
    throw new Error(`Release preparation ended with ${input.prepare}.`);

  if (input.mode === "none") {
    if (
      [
        input.version,
        input.pack,
        input.publish,
        input.publicationVerify,
        input.createRelease,
        input.verify,
        input.verifyOnly,
      ].some((result) => result !== "skipped")
    ) {
      throw new Error("The no-release mode ran a release job.");
    }
    return "no-release";
  }

  if (input.mode === "version") {
    if (
      input.version !== "success" ||
      [
        input.pack,
        input.publish,
        input.publicationVerify,
        input.createRelease,
        input.verify,
        input.verifyOnly,
      ].some((result) => result !== "skipped")
    ) {
      throw new Error("Changesets versioning did not complete cleanly.");
    }
    return "versioned";
  }

  if (input.mode === "publish") {
    if (input.version !== "skipped" || input.pack !== "success" || input.publish !== "success") {
      throw new Error("The release was not packed, published, and independently verified.");
    }
    if (input.published !== "true") {
      throw new Error(
        "Changesets did not report a new npm publication. Do not retry publication blindly. Verify the exact npm dist.integrity, provenance, source commit, and packed artifact with the read-only workflow_dispatch verify_only path; then repair only missing tag or GitHub Release metadata after checking for conflicts.",
      );
    }
    if (input.publicationVerify !== "success") {
      throw new Error(
        "The npm publication did not pass registry integrity, provenance, and signature verification.",
      );
    }
    if (input.createRelease !== "success") {
      throw new Error(
        "The npm publication succeeded, but source tag or GitHub Release metadata did not complete.",
      );
    }
    if (input.verify !== "success") {
      throw new Error("The release was not packed, published, and independently verified.");
    }
    if (input.verifyOnly !== "skipped") {
      throw new Error("A release publication run unexpectedly executed the verification-only job.");
    }
    return "published";
  }

  if (input.mode === "verify-only") {
    if (
      [
        input.version,
        input.pack,
        input.publish,
        input.publicationVerify,
        input.createRelease,
        input.verify,
      ].some((result) => result !== "skipped") ||
      input.published !== "" ||
      input.verifyOnly !== "success"
    ) {
      throw new Error("Verification-only recovery did not complete as a read-only release check.");
    }
    return "verified";
  }

  throw new Error(`Unknown Changesets release mode: ${input.mode || "(empty)"}.`);
}

if (import.meta.main) {
  const result = releaseOutcome({
    prepare: process.env.PREPARE_RESULT as JobResult,
    mode: process.env.RELEASE_MODE ?? "",
    version: process.env.VERSION_RESULT as JobResult,
    pack: process.env.PACK_RESULT as JobResult,
    publish: process.env.PUBLISH_RESULT as JobResult,
    published: process.env.PUBLISHED ?? "",
    publicationVerify: process.env.PUBLICATION_VERIFY_RESULT as JobResult,
    createRelease: process.env.CREATE_RELEASE_RESULT as JobResult,
    verify: process.env.VERIFY_RESULT as JobResult,
    verifyOnly: process.env.VERIFY_ONLY_RESULT as JobResult,
  });

  const messages = {
    "no-release": "No release required; no npm publication occurred.",
    versioned: "Changesets Release PR was created or updated; no npm publication occurred.",
    published: "npm publication and release metadata were independently verified.",
    verified:
      "Existing npm publication, artifact digest, signatures, provenance, and source commit were verified without mutation; source tag and GitHub Release metadata may still need manual repair.",
  };
  console.log(messages[result]);
}
