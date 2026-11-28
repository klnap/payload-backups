import { describe } from "bun:test";
import { cloudflareR2BackupStorage } from "../../src/storage/r2.js";
import { runStorageContract } from "./contract.js";

const accountId = process.env.R2_TEST_ACCOUNT_ID;
const bucket = process.env.R2_TEST_BUCKET;
const accessKeyId = process.env.R2_TEST_ACCESS_KEY_ID;
const secretAccessKey = process.env.R2_TEST_SECRET_ACCESS_KEY;
const configured = [accountId, bucket, accessKeyId, secretAccessKey].every(
  (value) => value !== undefined && value !== "",
);
if (!configured) {
  console.log(
    "SKIPPED r2 storage contract: set R2_TEST_ACCOUNT_ID, R2_TEST_BUCKET, R2_TEST_ACCESS_KEY_ID and R2_TEST_SECRET_ACCESS_KEY to run it.",
  );
}

/**
 * Not executed unless all four R2_TEST_* variables are set. A skipped suite is not a pass.
 * Uses 25 objects, below the default 1,000-key page size, so list pagination is not exercised here.
 */
describe.skipIf(!configured)(
  "R2 storage contract (NOT EXECUTED without R2_TEST_* credentials)",
  () => {
    runStorageContract(
      () =>
        cloudflareR2BackupStorage({
          accountId: accountId ?? "",
          bucket: bucket ?? "",
          accessKeyId: accessKeyId ?? "",
          secretAccessKey: secretAccessKey ?? "",
        }),
      { listCount: 25 },
    );
  },
);
