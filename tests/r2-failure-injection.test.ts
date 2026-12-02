import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackupStorageError } from "../src/core/storage.js";
import { createR2BackupStorageForTesting } from "../src/storage/r2/adapter.js";

// These tests use a fake SDK client. They prove error mapping, retry and reconciliation logic only.
// They do not prove R2 compatibility; see tests/storage-contract/r2.test.ts for that.

const MIB = 1024 * 1024;
const KEY = "backups/fake/object";

type Input = {
  Key: string;
  ContentLength?: number;
  Metadata?: Record<string, string>;
  IfNoneMatch?: string;
};
type Command = { constructor: { name: string }; input: Input };
type Behavior = (command: Command, options?: { abortSignal?: AbortSignal }) => unknown;

const sdkError = (name: string, status?: number) =>
  Object.assign(new Error(name), {
    name,
    $metadata: status === undefined ? {} : { httpStatusCode: status },
  });

const makeFake = () => {
  const objects = new Map<string, { size: number; metadata: Record<string, string> }>();
  const calls: string[] = [];
  const queued = new Map<string, Behavior[]>();

  const commit = (input: Input) => {
    objects.set(input.Key, { size: input.ContentLength ?? 0, metadata: input.Metadata ?? {} });
  };

  // One multipart upload at a time, as the adapter uses it: open from create until completion or abort.
  let upload: { key: string; metadata: Record<string, string>; size: number } | undefined;

  /** Completes the open upload. A refused condition removes it, as R2 does. */
  const complete = (input: Input) => {
    if (upload === undefined) throw sdkError("NoSuchUpload", 404);
    const { key, metadata, size } = upload;
    upload = undefined;
    if (input.IfNoneMatch === "*" && objects.has(key)) throw sdkError("PreconditionFailed", 412);
    objects.set(key, { size, metadata });
    return {};
  };

  const defaults: Record<string, Behavior> = {
    // biome-ignore lint/correctness/noComponentHookFactories: fake AWS SDK command handler, not a React component.
    PutObjectCommand: ({ input }) => {
      if (input.IfNoneMatch === "*" && objects.has(input.Key)) {
        throw sdkError("PreconditionFailed", 412);
      }
      commit(input);
      return {};
    },
    // biome-ignore lint/correctness/noComponentHookFactories: fake AWS SDK command handler, not a React component.
    CreateMultipartUploadCommand: ({ input }) => {
      upload = { key: input.Key, metadata: input.Metadata ?? {}, size: 0 };
      return { UploadId: "upload-1" };
    },
    // biome-ignore lint/correctness/noComponentHookFactories: fake AWS SDK command handler, not a React component.
    UploadPartCommand: ({ input }) => {
      if (upload === undefined) throw sdkError("NoSuchUpload", 404);
      upload.size += input.ContentLength ?? 0;
      return { ETag: '"etag"' };
    },
    // biome-ignore lint/correctness/noComponentHookFactories: fake AWS SDK command handler, not a React component.
    CompleteMultipartUploadCommand: ({ input }) => complete(input),
    // biome-ignore lint/correctness/noComponentHookFactories: fake AWS SDK command handler, not a React component.
    AbortMultipartUploadCommand: () => {
      upload = undefined;
      return {};
    },
    // biome-ignore lint/correctness/noComponentHookFactories: fake AWS SDK command handler, not a React component.
    ListMultipartUploadsCommand: () => ({
      Uploads: upload ? [{ Key: upload.key, UploadId: "upload-1" }] : [],
      IsTruncated: false,
    }),
    // biome-ignore lint/correctness/noComponentHookFactories: fake AWS SDK command handler, not a React component.
    HeadObjectCommand: ({ input }) => {
      const object = objects.get(input.Key);
      if (object === undefined) {
        throw sdkError("NotFound", 404);
      }
      return { ContentLength: object.size, Metadata: object.metadata };
    },
    ...staticBehaviors,
  };

  return {
    calls,
    objects,
    commit,
    complete,
    queue(name: string, ...behaviors: Behavior[]) {
      queued.set(name, [...(queued.get(name) ?? []), ...behaviors]);
    },
    client: {
      async send(command: object, options?: { abortSignal?: AbortSignal }) {
        const { name } = (command as Command).constructor;
        calls.push(name);
        const next = queued.get(name)?.shift();
        const behavior = next ?? defaults[name];
        if (behavior === undefined) {
          throw new Error(`Unexpected command ${name}`);
        }
        return behavior(command as Command, options);
      },
    },
  };
};

const staticBehaviors: Record<string, Behavior> = {
  DeleteObjectCommand: () => ({}),
};

describe("R2 adapter failure injection (fake SDK, error mapping and reconciliation only)", () => {
  let dir: string;
  let small: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "r2-failure-"));
    small = join(dir, "small.bin");
    await writeFile(small, "fake payload");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("412 maps to exists without retry (fake SDK)", async () => {
    const fake = makeFake();
    fake.queue("PutObjectCommand", () => {
      throw sdkError("PreconditionFailed", 412);
    });
    const adapter = createR2BackupStorageForTesting({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
      namespace: "test/migrated",
    });
    const error = await adapter.put(KEY, small, { overwrite: false }).catch((e: unknown) => e);
    expect((error as BackupStorageError).code).toBe("exists");
    expect(fake.calls.filter((name) => name === "PutObjectCommand")).toHaveLength(1);
  });

  test("409 ObjectLockedByBucketPolicy maps to locked without retry (fake SDK)", async () => {
    const fake = makeFake();
    fake.queue("PutObjectCommand", () => {
      throw sdkError("ObjectLockedByBucketPolicy", 409);
    });
    const adapter = createR2BackupStorageForTesting({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
      namespace: "test/migrated",
    });
    const error = await adapter.put(KEY, small, { overwrite: false }).catch((e: unknown) => e);
    expect((error as { code: string }).code).toBe("locked");
    expect(fake.calls.filter((name) => name === "PutObjectCommand")).toHaveLength(1);
  });

  test("timeout after the write committed, with HEAD write-id match, succeeds (fake SDK, reconciliation only)", async () => {
    const fake = makeFake();
    fake.queue("PutObjectCommand", (command) => {
      fake.commit(command.input);
      throw sdkError("TimeoutError");
    });
    const adapter = createR2BackupStorageForTesting({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
      namespace: "test/migrated",
    });
    const info = await adapter.put(KEY, small, { overwrite: false });
    expect(info).toEqual({ key: KEY, size: 12 });
    expect(fake.calls).toContain("HeadObjectCommand");
  });

  test("timeout with HEAD 404 is ambiguous, not a proven failure (fake SDK, reconciliation only)", async () => {
    const fake = makeFake();
    fake.queue(
      "PutObjectCommand",
      () => {
        throw sdkError("TimeoutError");
      },
      () => {
        throw sdkError("TimeoutError");
      },
      () => {
        throw sdkError("TimeoutError");
      },
    );
    const adapter = createR2BackupStorageForTesting({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
      namespace: "test/migrated",
    });
    const error = await adapter.put(KEY, small, { overwrite: false }).catch((e: unknown) => e);
    expect((error as { code: string }).code).toBe("ambiguous");
    expect(fake.calls.filter((name) => name === "PutObjectCommand")).toHaveLength(3);
  });

  test("commit followed by 503 reconciles a retried 412 to success, not exists (fake SDK, reconciliation only)", async () => {
    const fake = makeFake();
    fake.queue("PutObjectCommand", (command) => {
      fake.commit(command.input);
      throw sdkError("ServiceUnavailable", 503);
    });
    const adapter = createR2BackupStorageForTesting({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
      namespace: "test/migrated",
    });
    const info = await adapter.put(KEY, small, { overwrite: false });
    expect(info.size).toBe(12);
    expect(fake.calls.filter((name) => name === "PutObjectCommand")).toHaveLength(2);
  });

  test("503 is retried and then succeeds (fake SDK, retry only)", async () => {
    const fake = makeFake();
    fake.queue("PutObjectCommand", () => {
      throw sdkError("ServiceUnavailable", 503);
    });
    const adapter = createR2BackupStorageForTesting({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
      namespace: "test/migrated",
    });
    const info = await adapter.put(KEY, small, { overwrite: false });
    expect(info).toEqual({ key: KEY, size: 12 });
    expect(fake.calls.filter((name) => name === "PutObjectCommand")).toHaveLength(2);
  });

  const bigObject = async () => {
    const big = join(dir, "big.bin");
    await writeFile(big, "");
    await truncate(big, 4_500 * MIB);
    return big;
  };
  const adapterFor = (client: object) =>
    createR2BackupStorageForTesting({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: client as Parameters<typeof createR2BackupStorageForTesting>[0]["client"],
      namespace: "test/migrated",
    });

  test("an object above a single PutObject uses multipart: 128 MiB parts, then one conditional completion, no PutObject", async () => {
    const fake = makeFake();
    const big = await bigObject();
    const info = await adapterFor(fake.client).put(KEY, big, { overwrite: false });
    expect(info).toEqual({ key: KEY, size: 4_500 * MIB });
    expect(fake.calls.filter((name) => name === "CreateMultipartUploadCommand")).toHaveLength(1);
    expect(fake.calls.filter((name) => name === "UploadPartCommand")).toHaveLength(36);
    expect(fake.calls.filter((name) => name === "CompleteMultipartUploadCommand")).toHaveLength(1);
    expect(fake.calls).not.toContain("PutObjectCommand");
    expect(fake.calls).not.toContain("AbortMultipartUploadCommand");
    expect(fake.objects.get(KEY)?.size).toBe(4_500 * MIB);
  });

  test("a completion applied with a lost response is confirmed by read-back, not reported as a failure", async () => {
    const fake = makeFake();
    fake.queue("CompleteMultipartUploadCommand", (command) => {
      fake.complete((command as Command).input);
      throw sdkError("ServiceUnavailable", 503);
    });
    const info = await adapterFor(fake.client).put(KEY, await bigObject(), { overwrite: false });
    expect(info).toEqual({ key: KEY, size: 4_500 * MIB });
    // The retry finds the upload gone (404), and the read-back shows this write's write-id.
    expect(fake.calls.filter((name) => name === "CompleteMultipartUploadCommand")).toHaveLength(2);
    expect(fake.calls).not.toContain("AbortMultipartUploadCommand");
  });

  test("a transient completion failure retries and accepts the documented 200 response", async () => {
    const fake = makeFake();
    fake.queue("CompleteMultipartUploadCommand", () => {
      throw sdkError("ServiceUnavailable", 503);
    });
    const info = await adapterFor(fake.client).put(KEY, await bigObject(), { overwrite: false });
    expect(info).toEqual({ key: KEY, size: 4_500 * MIB });
    expect(fake.calls.filter((name) => name === "CompleteMultipartUploadCommand")).toHaveLength(2);
    expect(fake.calls).not.toContain("HeadObjectCommand");
    expect(fake.calls).not.toContain("AbortMultipartUploadCommand");
    expect(fake.objects.get(KEY)?.size).toBe(4_500 * MIB);
  });

  test("a completion refused by If-None-Match maps to exists, and the existing object is kept", async () => {
    const fake = makeFake();
    fake.objects.set(KEY, { size: 1, metadata: {} });
    const error = await adapterFor(fake.client)
      .put(KEY, await bigObject(), { overwrite: false })
      .catch((caught: unknown) => caught);
    expect((error as BackupStorageError).code).toBe("exists");
    expect(fake.objects.get(KEY)?.size).toBe(1);
  });

  test("a part refused definitively aborts the upload, and nothing is completed", async () => {
    const fake = makeFake();
    fake.queue(
      "UploadPartCommand",
      () => ({ ETag: '"etag"' }),
      () => {
        throw sdkError("BadRequest", 400);
      },
    );
    await expect(
      adapterFor(fake.client).put(KEY, await bigObject(), { overwrite: false }),
    ).rejects.toMatchObject({ name: "BadRequest" });
    expect(fake.calls).not.toContain("CompleteMultipartUploadCommand");
    expect(fake.calls).toContain("AbortMultipartUploadCommand");
    expect(fake.objects.has(KEY)).toBe(false);
  });
});
