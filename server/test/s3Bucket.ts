/** Every S3 test starts by deleting everything in the bucket: never point these at a bucket you care about. */

import { createS3BlobStore, type S3BlobStoreOptions } from "../blobs/s3BlobStore";

export function testS3Options(env: Record<string, string | undefined> = process.env): S3BlobStoreOptions | null {
  const { TEST_S3_ENDPOINT, TEST_S3_BUCKET, TEST_S3_ACCESS_KEY_ID, TEST_S3_SECRET_ACCESS_KEY } = env;
  if (!TEST_S3_ENDPOINT || !TEST_S3_BUCKET || !TEST_S3_ACCESS_KEY_ID || !TEST_S3_SECRET_ACCESS_KEY) {
    // The CI job sets this, so a renamed or missing variable fails the job instead of quietly skipping every test.
    if (env.TEST_S3_REQUIRED) throw new Error("TEST_S3_REQUIRED is set, but TEST_S3_ENDPOINT, TEST_S3_BUCKET, TEST_S3_ACCESS_KEY_ID or TEST_S3_SECRET_ACCESS_KEY is not");
    return null;
  }
  return {
    endpoint: TEST_S3_ENDPOINT,
    bucket: TEST_S3_BUCKET,
    accessKeyId: TEST_S3_ACCESS_KEY_ID,
    secretAccessKey: TEST_S3_SECRET_ACCESS_KEY,
    region: env.TEST_S3_REGION || "us-east-1",
  };
}

export async function emptyBucket(options: S3BlobStoreOptions): Promise<void> {
  const store = createS3BlobStore(options);
  for (const blob of await store.list()) await store.delete(blob);
}
