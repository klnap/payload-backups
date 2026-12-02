#!/usr/bin/env node
// Wait for npm to serve the exact published version and provenance metadata.
// Every npm and HTTP request consumes the same bounded deadline.
import { execFile } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

export const DEADLINE_MS = 10 * 60_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const POLL_MS = 10_000;

export class PermanentRegistryError extends Error {}
export class NotReadyError extends Error {}

export function unwrapNpmValue(value) {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

export function classifyNpmFailure(error, field, spec) {
  const text = `${error.stderr ?? ""}${error.message ?? ""}`;
  if (error.code === "ENOENT") {
    return new PermanentRegistryError("npm is not installed or not on PATH");
  }
  if (/E404|No match found/i.test(text)) {
    return new NotReadyError(`npm has no ${field} for ${spec} yet`);
  }
  if (/\bE40[13]\b|\b40[13]\s+(Unauthorized|Forbidden)\b/i.test(text)) {
    return new PermanentRegistryError(
      `npm rejected the read (${field} for ${spec}); check registry access`,
    );
  }
  const reason = error.code ?? error.signal ?? text.trim().split("\n")[0];
  return new NotReadyError(`npm view ${field} failed transiently: ${String(reason).slice(0, 200)}`);
}

const realView = async (spec, field, timeoutMs) => {
  const { stdout } = await run("npm", ["view", spec, field, "--json"], {
    timeout: timeoutMs,
    env: {
      ...process.env,
      npm_config_fetch_timeout: String(timeoutMs),
      npm_config_fetch_retries: "0",
    },
  });
  return stdout.trim() ? unwrapNpmValue(JSON.parse(stdout)) : undefined;
};

export async function probeVersion(spec, timeoutMs, deps = { view: realView }) {
  try {
    return await deps.view(spec, "version", timeoutMs);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new NotReadyError("npm returned unreadable version metadata");
    }
    throw classifyNpmFailure(error, "version", spec);
  }
}

export async function probeAttestations(
  spec,
  timeoutMs,
  deps = { view: realView, fetch: globalThis.fetch },
) {
  const started = Date.now();
  let url;
  try {
    url = await deps.view(spec, "dist.attestations.url", timeoutMs);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new NotReadyError("npm returned unreadable attestation metadata");
    }
    throw classifyNpmFailure(error, "dist.attestations.url", spec);
  }
  if (!url) throw new NotReadyError(`npm has no attestation URL for ${spec} yet`);

  const remaining = Math.max(timeoutMs - (Date.now() - started), 1);
  let response;
  try {
    response = await deps.fetch(url, { signal: AbortSignal.timeout(remaining) });
  } catch {
    throw new NotReadyError("attestation request failed transiently");
  }
  if (response.status === 404) throw new NotReadyError("attestations are not served yet");
  if (response.status === 401 || response.status === 403) {
    throw new PermanentRegistryError(`attestation endpoint returned ${response.status}`);
  }
  if (!response.ok) throw new NotReadyError(`attestation endpoint returned ${response.status}`);
  const body = await response.json().catch(() => null);
  if (!Array.isArray(body?.attestations) || body.attestations.length === 0) {
    throw new NotReadyError("attestation response has no attestations yet");
  }
  return body.attestations.length;
}

export async function awaitRegistry({
  name,
  version,
  deadlineMs = DEADLINE_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  pollMs = POLL_MS,
  probeVersionFn = probeVersion,
  probeAttestationsFn = probeAttestations,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
}) {
  const spec = `${name}@${version}`;
  const start = now();
  const deadline = start + deadlineMs;
  let attempt = 0;
  let lastState = "no attempt completed";

  for (;;) {
    attempt += 1;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    const timeoutMs = Math.min(requestTimeoutMs, remaining);
    const elapsed = Math.round((now() - start) / 1000);
    try {
      const served = await probeVersionFn(spec, timeoutMs);
      if (served !== version) {
        throw new NotReadyError(`npm serves ${served ?? "no version"}, not ${version}`);
      }
      const attestationBudget = Math.min(requestTimeoutMs, deadline - now());
      if (attestationBudget <= 0) break;
      await probeAttestationsFn(spec, attestationBudget);
      log(`[registry] ${spec} and its attestations are served (attempt ${attempt}, ${elapsed}s).`);
      return;
    } catch (error) {
      if (error instanceof PermanentRegistryError) throw error;
      if (!(error instanceof NotReadyError)) throw error;
      lastState = error.message;
      log(`[registry] attempt ${attempt} at ${elapsed}s: ${error.message}`);
    }
    const left = deadline - now();
    if (left <= 0) break;
    await sleep(Math.min(pollMs, left));
  }

  throw new Error(
    `npm did not serve ${spec} and its attestations within ${Math.round(deadlineMs / 1000)}s ` +
      `after ${attempt} attempt(s). Last state: ${lastState}. ` +
      `This run already published; do not publish again. First run: gh workflow run release.yml --ref main ` +
      `-f verify_only=true -f verify_version=${version} -f verify_source_sha=${process.env.RELEASE_SOURCE_SHA ?? "<source-sha>"} ` +
      `-f verify_tarball_sha512=${process.env.RELEASE_TARBALL_SHA512 ?? "<tarball-sha512>"}. ` +
      "After that read-only check passes, inspect `v" +
      version +
      "` on origin. If absent, create and push an annotated tag at " +
      `${process.env.RELEASE_SOURCE_SHA ?? "<source-sha>"} with \`git tag -a v${version} <source-sha> -m 'Release v${version}'\` and \`git push origin refs/tags/v${version}\`; ` +
      `then create the GitHub Release only if absent with \`gh release create v${version} --verify-tag --generate-notes\`. ` +
      "If either object already exists, verify its exact target/state; never force-update it or republish.",
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  try {
    await awaitRegistry({ name: pkg.name, version: pkg.version });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
