import { describe, expect, test } from "bun:test";
import {
  auditSignatures,
  finalizeRelease,
  isTransientAuditFailure,
  ownPackageVerified,
  verifyPublished,
} from "../scripts/release.mjs";

const sha512 = "ab".repeat(64);
const sourceSha = "c".repeat(40);
const repository = "https://github.com/klnap/payload-backups";
const base = { name: "@klnap/payload-backups", version: "1.2.3", sha512, sourceSha, repository };

const statement = (over: Record<string, unknown> = {}) => ({
  predicateType: "https://slsa.dev/provenance/v1",
  subject: [{ digest: { sha512 } }],
  predicate: {
    buildDefinition: {
      resolvedDependencies: [{ digest: { gitCommit: sourceSha } }],
      externalParameters: { workflow: { repository, path: ".github/workflows/release.yml" } },
    },
  },
  ...over,
});
const body = (...s: unknown[]) => ({
  attestations: s.map((x) => ({
    bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(x)).toString("base64") } },
  })),
});
const deps = (over: { integrity?: string; latest?: string; att?: unknown } = {}) => ({
  view: async (_spec: string, field: string) =>
    field === "dist.integrity"
      ? (over.integrity ?? `sha512-${Buffer.from(sha512, "hex").toString("base64")}`)
      : field === "dist-tags.latest"
        ? (over.latest ?? "1.2.3")
        : "https://registry.example/att",
  fetchJson: async () => over.att ?? body(statement()),
});

describe("verifyPublished", () => {
  test("accepts a matching publication", async () => {
    await verifyPublished(base, deps());
  });
  test("rejects integrity mismatch", async () => {
    await expect(verifyPublished(base, deps({ integrity: "sha512-bad" }))).rejects.toThrow(
      /integrity/,
    );
  });
  test("rejects a wrong latest tag", async () => {
    await expect(verifyPublished(base, deps({ latest: "1.2.2" }))).rejects.toThrow(/latest/);
  });
  test("rejects a provenance subject digest mismatch", async () => {
    const att = body(statement({ subject: [{ digest: { sha512: "00".repeat(64) } }] }));
    await expect(verifyPublished(base, deps({ att }))).rejects.toThrow(/subject digest/);
  });
  test("rejects an unexpected source commit", async () => {
    await expect(verifyPublished({ ...base, sourceSha: "d".repeat(40) }, deps())).rejects.toThrow(
      /source commit/,
    );
  });
  test("rejects an unexpected workflow", async () => {
    await expect(
      verifyPublished({ ...base, repository: "https://github.com/evil/x" }, deps()),
    ).rejects.toThrow(/workflow/);
  });
});

type Ref = { object: { type: string; sha: string } } | null;
const fakeGh = (state: { ref?: Ref; annotated?: unknown; release?: unknown }) => {
  const writes: string[] = [];
  return {
    writes,
    get: async (path: string) => {
      if (path.startsWith("git/ref/")) return state.ref ?? null;
      if (path.startsWith("git/tags/")) return state.annotated;
      return state.release ?? null;
    },
    post: async (path: string) => {
      writes.push(path);
      if (path === "git/refs") state.ref = { object: { type: "commit", sha: sourceSha } };
      return { sha: "annotated" };
    },
    createRelease: async () => {
      writes.push("release");
    },
  };
};
const ids = { tag: "v1.2.3", sourceSha };

describe("finalizeRelease", () => {
  test("creates a missing tag and release", async () => {
    const gh = fakeGh({});
    await finalizeRelease(ids, gh);
    expect(gh.writes).toEqual(["git/tags", "git/refs", "release"]);
  });
  test("creates only the missing release", async () => {
    const gh = fakeGh({ ref: { object: { type: "commit", sha: sourceSha } } });
    await finalizeRelease(ids, gh);
    expect(gh.writes).toEqual(["release"]);
  });
  test("is a no-op when already finalized", async () => {
    const gh = fakeGh({
      ref: { object: { type: "commit", sha: sourceSha } },
      release: { draft: false },
    });
    expect(await finalizeRelease(ids, gh)).toBe("already finalized");
    expect(gh.writes).toEqual([]);
  });
  test("fails without writes on a conflicting tag", async () => {
    const gh = fakeGh({ ref: { object: { type: "commit", sha: "e".repeat(40) } } });
    await expect(finalizeRelease(ids, gh)).rejects.toThrow(/different commit/);
    expect(gh.writes).toEqual([]);
  });
  test("fails without writes on a draft release", async () => {
    const gh = fakeGh({
      ref: { object: { type: "commit", sha: sourceSha } },
      release: { draft: true },
    });
    await expect(finalizeRelease(ids, gh)).rejects.toThrow(/draft/);
    expect(gh.writes).toEqual([]);
  });
});

describe("auditSignatures", () => {
  const noSleep = async () => {};
  test("retries a transient registry failure", async () => {
    const results = [
      { ok: false, output: "npm error code FETCH_ERROR ... invalid json response body" },
      { ok: true, output: "" },
    ];
    let i = 0;
    expect(await auditSignatures(async () => results[i++], { sleep: noSleep })).toBe(2);
  });
  test("does not retry an invalid signature", async () => {
    let calls = 0;
    await expect(
      auditSignatures(
        async () => {
          calls++;
          return { ok: false, output: "1 package has an invalid registry signature" };
        },
        { sleep: noSleep },
      ),
    ).rejects.toThrow(/invalid/);
    expect(calls).toBe(1);
  });
  test("fails closed when a transient pattern accompanies a real failure", () => {
    expect(isTransientAuditFailure("FETCH_ERROR and invalid signature")).toBe(false);
  });
  test("stops after the attempt budget", async () => {
    let calls = 0;
    await expect(
      auditSignatures(
        async () => {
          calls++;
          return { ok: false, output: "ECONNRESET" };
        },
        {
          attempts: 3,
          sleep: noSleep,
        },
      ),
    ).rejects.toThrow(/attempt 3/);
    expect(calls).toBe(3);
  });
});

describe("ownPackageVerified", () => {
  test("accepts one verified signature and attestation", () => {
    expect(
      ownPackageVerified(
        "audited 1 package\n\n1 package has a verified registry signature\n\n1 package has a verified attestation",
      ),
    ).toBe(true);
  });
  test("rejects a missing attestation", () => {
    expect(ownPackageVerified("1 package has a verified registry signature")).toBe(false);
  });
  test("rejects invalid signatures", () => {
    expect(ownPackageVerified("1 package has an invalid registry signature")).toBe(false);
  });
});
