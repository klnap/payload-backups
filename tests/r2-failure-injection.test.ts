import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { BackupStorageError } from "../src/core/storage.js";
import { cloudflareR2BackupStorage } from "../src/storage/r2.js";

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
  CreateMultipartUploadCommand: () => ({ UploadId: "upload-1" }),
  UploadPartCommand: () => ({ ETag: '"etag"' }),
  AbortMultipartUploadCommand: () => ({}),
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
    const adapter = cloudflareR2BackupStorage({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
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
    const adapter = cloudflareR2BackupStorage({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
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
    const adapter = cloudflareR2BackupStorage({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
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
    const adapter = cloudflareR2BackupStorage({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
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
    const adapter = cloudflareR2BackupStorage({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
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
    const adapter = cloudflareR2BackupStorage({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
    });
    const info = await adapter.put(KEY, small, { overwrite: false });
    expect(info).toEqual({ key: KEY, size: 12 });
    expect(fake.calls.filter((name) => name === "PutObjectCommand")).toHaveLength(2);
  });

  test("abort during multipart upload calls AbortMultipartUpload (fake SDK, abort path only)", async () => {
    const fake = makeFake();
    // Sparse file: reports 4.5 GiB without writing it, so the multipart path runs.
    const big = join(dir, "big.bin");
    await writeFile(big, "");
    await truncate(big, 4_500 * MIB);
    let partStarted!: () => void;
    const firstPart = new Promise<void>((resolve) => {
      partStarted = resolve;
    });
    fake.queue("UploadPartCommand", (_command, options) => {
      partStarted();
      return new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener("abort", () => reject(sdkError("AbortError")));
      });
    });
    const adapter = cloudflareR2BackupStorage({
      accountId: "a",
      bucket: "b",
      accessKeyId: "k",
      secretAccessKey: "s",
      client: fake.client,
    });
    const controller = new AbortController();
    const outcome = adapter.put(KEY, big, { overwrite: false, signal: controller.signal });
    await firstPart;
    controller.abort();
    await expect(outcome).rejects.toThrow();
    expect(fake.calls).toContain("AbortMultipartUploadCommand");
    expect(fake.calls).not.toContain("CompleteMultipartUploadCommand");
    expect(fake.objects.has(KEY)).toBe(false);
  });
});
