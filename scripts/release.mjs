#!/usr/bin/env node
// Post-publication verification and idempotent release finalization.
// Commands: verify | finalize | audit. Never publishes, never overwrites or deletes tags or releases.
import { execFile } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

const unwrap = (value) => (Array.isArray(value) && value.length === 1 ? value[0] : value);

const npmView = async (spec, field) => {
  const { stdout } = await run("npm", ["view", spec, field, "--json"]);
  return stdout.trim() ? unwrap(JSON.parse(stdout)) : undefined;
};

const fetchJson = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
  return response.json();
};

const statements = (body) =>
  (body?.attestations ?? []).map((a) =>
    JSON.parse(Buffer.from(a.bundle.dsseEnvelope.payload, "base64").toString("utf8")),
  );

/**
 * Own-artifact verification: identity, dist.integrity, latest dist-tag and SLSA provenance
 * bound to the exact tarball digest and source commit. Every mismatch throws and is never retried.
 */
export async function verifyPublished(
  { name, version, sha512, sourceSha, repository, workflowPath = ".github/workflows/release.yml" },
  deps = { view: npmView, fetchJson },
) {
  const spec = `${name}@${version}`;
  const integrity = await deps.view(spec, "dist.integrity");
  const expected = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`;
  if (!String(integrity).split(/\s+/).includes(expected)) {
    throw new Error(`npm integrity for ${spec} does not match the packed tarball SHA-512.`);
  }
  const latest = await deps.view(name, "dist-tags.latest");
  if (latest !== version)
    throw new Error(`The latest dist-tag points to ${latest}, not ${version}.`);

  const url = await deps.view(spec, "dist.attestations.url");
  if (!url) throw new Error(`npm has no provenance attestations for ${spec}.`);
  const slsa = statements(await deps.fetchJson(url)).find(
    (s) => s.predicateType === "https://slsa.dev/provenance/v1",
  );
  if (!slsa) throw new Error(`${spec} has no SLSA provenance attestation.`);
  if (!slsa.subject?.some((s) => s.digest?.sha512 === sha512)) {
    throw new Error(`Provenance subject digest for ${spec} does not match the packed tarball.`);
  }
  const build = slsa.predicate?.buildDefinition;
  if (!build?.resolvedDependencies?.some((d) => d.digest?.gitCommit === sourceSha)) {
    throw new Error(`Provenance for ${spec} was not built from source commit ${sourceSha}.`);
  }
  const workflow = build.externalParameters?.workflow;
  if (workflow?.repository !== repository || workflow?.path !== workflowPath) {
    throw new Error(`Provenance for ${spec} names an unexpected repository or workflow.`);
  }
}

/** Creates only the missing tag and Release. Conflicts throw; nothing is overwritten or deleted. */
export async function finalizeRelease({ tag, sourceSha }, gh) {
  let ref = await gh.get(`git/ref/tags/${tag}`);
  if (!ref) {
    const annotated = await gh.post("git/tags", {
      tag,
      message: `Release ${tag}`,
      object: sourceSha,
      type: "commit",
    });
    await gh.post("git/refs", { ref: `refs/tags/${tag}`, sha: annotated.sha });
    ref = await gh.get(`git/ref/tags/${tag}`);
    if (!ref) throw new Error(`Tag ${tag} was not created.`);
  }
  let target = ref.object;
  if (target.type === "tag") {
    const annotated = await gh.get(`git/tags/${target.sha}`);
    if (annotated.tag !== tag) throw new Error(`${tag} resolves to a differently named tag.`);
    target = annotated.object;
  }
  if (target.type !== "commit" || target.sha !== sourceSha) {
    throw new Error(`Tag ${tag} points to a different commit than ${sourceSha}.`);
  }
  const release = await gh.get(`releases/tags/${tag}`);
  if (!release) {
    await gh.createRelease(tag);
    return "created tag and release";
  }
  if (release.draft || release.prerelease) {
    throw new Error(`GitHub Release ${tag} exists as a draft or prerelease.`);
  }
  return "already finalized";
}

const TRANSIENT =
  /FETCH_ERROR|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|\bE5\d\d\b|\b5\d\d\s+(Bad Gateway|Service Unavailable|Gateway Time-?out)|invalid json response body/i;
const REAL_FAILURE =
  /invalid (signature|attestation)|missing (signature|attestation)|integrity|provenance|verification failed/i;

export const isTransientAuditFailure = (text) => TRANSIENT.test(text) && !REAL_FAILURE.test(text);

/** Dependency supply-chain check. Retries only transient registry failures, at most `attempts` times. */
export async function auditSignatures(
  execAudit,
  { attempts = 3, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {},
) {
  for (let attempt = 1; ; attempt += 1) {
    const result = await execAudit();
    if (result.ok) return attempt;
    if (attempt >= attempts || !isTransientAuditFailure(result.output)) {
      throw new Error(`npm audit signatures failed (attempt ${attempt}):\n${result.output}`);
    }
    await sleep(attempt * 15_000);
  }
}

/** `npm audit signatures` on a tree holding only our package must report one verified signature and one verified attestation. */
export const ownPackageVerified = (output) =>
  /\b1 package has a verified registry signature/.test(output) &&
  /\b1 package has a verified attestation/.test(output);

/**
 * Cryptographic check of our own package: npm verifies the registry signature and the Sigstore
 * provenance bundle. Dependencies are pruned from the tree so a third-party registry error
 * cannot affect this result. Only transient failures are retried.
 */
async function verifyOwnSignatures(spec) {
  const fs = await import("node:fs/promises");
  const dir = await fs.mkdtemp(`${process.env.RUNNER_TEMP ?? "/tmp"}/own-audit-`);
  await run("npm", ["init", "-y"], { cwd: dir });
  await run(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps", spec],
    { cwd: dir },
  );
  const nodeModules = `${dir}/node_modules`;
  const own = spec.slice(0, spec.lastIndexOf("@"));
  const keep = new Set([own.split("/")[0], ".package-lock.json"]);
  for (const entry of await fs.readdir(nodeModules)) {
    if (!keep.has(entry)) await fs.rm(`${nodeModules}/${entry}`, { recursive: true, force: true });
  }
  if (own.startsWith("@")) {
    for (const entry of await fs.readdir(`${nodeModules}/${own.split("/")[0]}`)) {
      if (entry !== own.split("/")[1])
        await fs.rm(`${nodeModules}/${own.split("/")[0]}/${entry}`, {
          recursive: true,
          force: true,
        });
    }
  }
  await fs.rm(`${dir}/package-lock.json`, { force: true });
  let output = "";
  await auditSignatures(async () => {
    try {
      const { stdout, stderr } = await run("npm", ["audit", "signatures"], { cwd: dir });
      output = stdout + stderr;
      return { ok: true, output };
    } catch (error) {
      return { ok: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
    }
  });
  if (!ownPackageVerified(output))
    throw new Error(`Own package ${spec} lacks a verified signature or attestation:\n${output}`);
}

const ghCli = (repo) => ({
  async get(path) {
    try {
      const { stdout } = await run("gh", ["api", `repos/${repo}/${path}`]);
      return JSON.parse(stdout);
    } catch (error) {
      if (/HTTP 404/.test(`${error.stderr ?? ""}`)) return null;
      throw error;
    }
  },
  async post(path, fields) {
    const args = Object.entries(fields).flatMap(([k, v]) => ["-f", `${k}=${v}`]);
    const { stdout } = await run("gh", ["api", "-X", "POST", `repos/${repo}/${path}`, ...args]);
    return JSON.parse(stdout);
  },
  async createRelease(tag) {
    await run("gh", ["release", "create", tag, "--repo", repo, "--verify-tag", "--generate-notes"]);
  },
});

async function main() {
  const [command] = process.argv.slice(2);
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  const env = (key) => {
    const value = process.env[key];
    if (!value) throw new Error(`${key} is required.`);
    return value;
  };
  const repo = env("GITHUB_REPOSITORY");
  const version = process.env.RELEASE_VERSION || pkg.version;
  if (version !== pkg.version)
    throw new Error(`RELEASE_VERSION ${version} does not match package.json ${pkg.version}.`);
  const sourceSha = env("RELEASE_SOURCE_SHA");
  if (command === "verify" || command === "finalize") {
    const sha512 = env("RELEASE_TARBALL_SHA512");
    if (!/^[a-f0-9]{128}$/.test(sha512))
      throw new Error("RELEASE_TARBALL_SHA512 must be 128 lowercase hex characters.");
    await verifyPublished({
      name: pkg.name,
      version,
      sha512,
      sourceSha,
      repository: `https://github.com/${repo}`,
    });
    await verifyOwnSignatures(`${pkg.name}@${version}`);
    console.log(
      `Verified ${pkg.name}@${version}: integrity, latest tag, provenance subject and source commit, registry signature and Sigstore attestation.`,
    );
    if (command === "finalize") {
      console.log(await finalizeRelease({ tag: `v${version}`, sourceSha }, ghCli(repo)));
    }
  } else if (command === "audit") {
    const spec = `${pkg.name}@${version}`;
    const dir = await import("node:fs/promises").then((fs) =>
      fs.mkdtemp(`${process.env.RUNNER_TEMP ?? "/tmp"}/audit-`),
    );
    await run("npm", [
      "install",
      "--prefix",
      dir,
      "--ignore-scripts",
      "--no-fund",
      "--legacy-peer-deps",
      spec,
    ]);
    const attempt = await auditSignatures(async () => {
      try {
        const { stdout, stderr } = await run("npm", ["audit", "signatures", "--prefix", dir]);
        return { ok: true, output: stdout + stderr };
      } catch (error) {
        return { ok: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
      }
    });
    console.log(`Dependency signatures verified for ${spec} (attempt ${attempt}).`);
  } else {
    throw new Error("Usage: release.mjs verify|finalize|audit");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
