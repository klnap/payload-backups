import { randomUUID } from "node:crypto";
import {
  AbortMultipartUploadCommand,
  CreateMultipartUploadCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { describe, expect, test } from "bun:test";
import { createR2BackupStorageForTesting } from "../../src/storage/r2/adapter.js";
import { runStorageContract } from "./contract.js";

const accountId = process.env.R2_TEST_ACCOUNT_ID;
const bucket = process.env.R2_TEST_BUCKET;
const accessKeyId = process.env.R2_TEST_ACCESS_KEY_ID;
const secretAccessKey = process.env.R2_TEST_SECRET_ACCESS_KEY;
const configured = [accountId, bucket, accessKeyId, secretAccessKey].every(
  (value) => value !== undefined && value !== "",
);
if (!configured && process.env.PAYLOAD_BACKUPS_REQUIRE_R2 === "1") {
  throw new Error(
    "R2 live contract cannot run: set R2_TEST_ACCOUNT_ID, R2_TEST_BUCKET, R2_TEST_ACCESS_KEY_ID and R2_TEST_SECRET_ACCESS_KEY.",
  );
}
const options = () => ({
  accountId: accountId ?? "",
  bucket: bucket ?? "",
  accessKeyId: accessKeyId ?? "",
  secretAccessKey: secretAccessKey ?? "",
  namespace: "contract/r2",
  limits: { singlePutBytes: 8 * 1024 * 1024, partBytes: 5 * 1024 * 1024 },
});
if (!configured) {
  console.log(
    "SKIPPED r2 storage contract: set R2_TEST_ACCOUNT_ID, R2_TEST_BUCKET, R2_TEST_ACCESS_KEY_ID and R2_TEST_SECRET_ACCESS_KEY to run it.",
  );
}

/**
 * Not executed unless all four R2_TEST_* variables are set. A skipped suite is not a pass.
 * Exercises multipart uploads with a valid 5 MiB minimum part size and crosses the 1,000-key list page.
 */
describe.skipIf(!configured)(
  "R2 storage contract (NOT EXECUTED without R2_TEST_* credentials)",
  () => {
    runStorageContract(() => createR2BackupStorageForTesting(options()), { listCount: 1_001 });

    test("lists and aborts 100 just-created multipart uploads", async () => {
      const storage = createR2BackupStorageForTesting(options());
      const client = new S3Client({
        region: "auto",
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId: accessKeyId ?? "", secretAccessKey: secretAccessKey ?? "" },
      });
      const prefix = `contract-live-${randomUUID()}`;
      try {
        for (let i = 0; i < 100; i++) {
          const key = `${prefix}/pending-${i}`;
          const upload = await client.send(
            new CreateMultipartUploadCommand({ Bucket: bucket, Key: key }),
          );
          if (!upload.UploadId) {
            await storage.abortUploads?.(key);
            throw new Error("R2 returned no multipart UploadId.");
          }
          try {
            const visible: string[] = [];
            for await (const listed of storage.listUploads?.(key) ?? []) visible.push(listed);
            expect(visible).toContain(key);
            expect(await storage.abortUploads?.(key)).toBe(true);

            const remaining: string[] = [];
            for await (const listed of storage.listUploads?.(key) ?? []) remaining.push(listed);
            expect(remaining).toEqual([]);

            await expect(
              client.send(
                new UploadPartCommand({
                  Bucket: bucket,
                  Key: key,
                  UploadId: upload.UploadId,
                  PartNumber: 1,
                  Body: Buffer.from("x"),
                }),
              ),
            ).rejects.toMatchObject({ name: "NoSuchUpload" });
          } finally {
            await client
              .send(
                new AbortMultipartUploadCommand({
                  Bucket: bucket,
                  Key: key,
                  UploadId: upload.UploadId,
                }),
              )
              .catch(() => undefined);
          }
        }
      } finally {
        client.destroy();
      }
    });
  },
);
