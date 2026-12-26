/**
 * The blob store contract against a real S3-compatible bucket (MinIO in CI). Skipped unless the `TEST_S3_*` variables
 * name a scratch bucket (server/test/s3Bucket.ts): **every test starts by deleting everything in it.**
 */

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { emptyBucket, testS3Options } from "../test/s3Bucket";
import { describeBlobStoreContract } from "./blobStoreContract";
import { createS3BlobStore, USED_AT_HEADER } from "./s3BlobStore";

const options = testS3Options();
// oxlint-disable-next-line querycast/no-sleep-in-tests -- real S3 bucket checks presigned URL expiry against its own clock
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Answers a real bucket gives rarely or never on demand (truncated listings, errors under a 200), from a fake `fetch`.
 * These run without a bucket.
 */
describe("S3 blob store against scripted bucket answers", () => {
  type Seen = { method: string; url: URL; headers: Record<string, string> };
  const HASH = "b".repeat(64);
  const KEY = { workspaceId: "w", sha256: HASH };

  function scripted(answer: (request: Seen) => Response, now = () => Date.parse("2026-11-29T12:00:00Z")) {
    const seen: Seen[] = [];
    const store = createS3BlobStore({
      endpoint: "http://bucket.test",
      region: "us-east-1",
      bucket: "blobs",
      accessKeyId: "id",
      secretAccessKey: "secret",
      now,
      fetch: async (url, init) => {
        const request = { method: init?.method ?? "GET", url: new URL(url), headers: (init?.headers ?? {}) as Record<string, string> };
        seen.push(request);
        return answer(request);
      },
    });
    return { store, seen };
  }
  const xml = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "application/xml" } });
  const headUsedAt = (iso: string) => new Response(null, { status: 200, headers: { "content-length": "3", [USED_AT_HEADER]: iso } });

  it("follows continuation tokens through a truncated listing, decoding escaped tokens and skipping keys that aren't blobs", async () => {
    const page1 = `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>a&amp;b&#43;c</NextContinuationToken>
      <Contents><Key>w/${HASH}</Key><LastModified>2026-11-01T00:00:00.000Z</LastModified><Size>3</Size></Contents>
      <Contents><Key>notes/readme.txt</Key><LastModified>2026-11-01T00:00:00.000Z</LastModified><Size>9</Size></Contents></ListBucketResult>`;
    const page2 = `<ListBucketResult><IsTruncated>false</IsTruncated>
      <Contents><Key>v/${"c".repeat(64)}</Key><LastModified>2026-11-02T00:00:00.000Z</LastModified><Size>4</Size></Contents>
      <Contents><Key>v/${"c".repeat(64)}/extra</Key><LastModified>2026-11-02T00:00:00.000Z</LastModified><Size>4</Size></Contents></ListBucketResult>`;
    const { store, seen } = scripted((request) => xml(request.url.searchParams.has("continuation-token") ? page2 : page1));
    const listed = await store.list();
    expect(listed.map((blob) => `${blob.workspaceId}/${blob.sha256}`)).toEqual([`w/${HASH}`, `v/${"c".repeat(64)}`]);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.url.searchParams.get("continuation-token")).toBe("a&b+c");
  });

  it("treats a copy whose source is missing as false, under a 404 or a 200", async () => {
    for (const status of [404, 200]) {
      const { store } = scripted(() => xml(`<?xml version="1.0"?><Error xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Code>NoSuchKey</Code></Error>`, status));
      expect(await store.copy(KEY, "other")).toBe(false);
    }
  });

  it("fails a copy the bucket refuses, including an error under a 200 and a missing bucket", async () => {
    const answers = [
      xml(`<?xml version="1.0"?>\n<Error xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Code>InternalError</Code><Message>We&#39;re sorry</Message></Error>`),
      xml(`<Error><Code>NoSuchBucket</Code></Error>`, 404),
    ];
    for (const answer of answers) {
      const { store } = scripted(() => answer.clone());
      await expect(store.copy(KEY, "other")).rejects.toThrow(/S3 blob store: copying/);
    }
    const { store } = scripted(() => answers[0]!.clone());
    await expect(store.copy(KEY, "other")).rejects.toThrow("We're sorry");
  });

  it("touch copies only when the blob was not already used in the last day", async () => {
    const recent = scripted((request) => (request.method === "HEAD" ? headUsedAt("2026-11-29T00:00:00.000Z") : xml("<CopyObjectResult/>")));
    await recent.store.touch(KEY);
    expect(recent.seen.map((request) => request.method)).toEqual(["HEAD"]);

    const old = scripted((request) => (request.method === "HEAD" ? headUsedAt("2026-11-27T00:00:00.000Z") : xml("<CopyObjectResult/>")));
    await old.store.touch(KEY);
    expect(old.seen.map((request) => request.method)).toEqual(["HEAD", "PUT"]);
    expect(old.seen[1]!.headers[USED_AT_HEADER]).toBe("2026-11-29T12:00:00.000Z");

    // An earlier time than the recorded one is always written.
    const backdate = scripted((request) => (request.method === "HEAD" ? headUsedAt("2026-11-29T00:00:00.000Z") : xml("<CopyObjectResult/>")));
    await backdate.store.touch(KEY, new Date("2026-11-28T23:00:00.000Z"));
    expect(backdate.seen.map((request) => request.method)).toEqual(["HEAD", "PUT"]);
  });

  it("put of bytes already held marks them used rather than uploading them again", async () => {
    const bytes = new TextEncoder().encode("abc");
    const key = { workspaceId: "w", sha256: createHash("sha256").update(bytes).digest("hex") };
    const { store, seen } = scripted((request) => (request.method === "HEAD" ? headUsedAt("2026-11-01T00:00:00.000Z") : xml("<CopyObjectResult/>")));
    await store.put(key, bytes);
    expect(seen.map((request) => request.method)).toEqual(["HEAD", "PUT"]);
    expect(seen[1]!.headers["x-amz-copy-source"]).toBe(`/blobs/w/${key.sha256}`);
  });

  it("put stores the bytes after all when gc deleted the held blob between head and the touch", async () => {
    const bytes = new TextEncoder().encode("abc");
    const key = { workspaceId: "w", sha256: createHash("sha256").update(bytes).digest("hex") };
    const { store, seen } = scripted((request) => {
      if (request.method === "HEAD") return headUsedAt("2026-11-01T00:00:00.000Z");
      if (request.headers["x-amz-copy-source"]) return xml(`<Error><Code>NoSuchKey</Code></Error>`, 404);
      return new Response(null, { status: 200 });
    });
    await store.put(key, bytes);
    expect(seen.map((request) => `${request.method}${request.headers["x-amz-copy-source"] ? " copy" : ""}`)).toEqual(["HEAD", "PUT copy", "PUT"]);
    expect(seen[2]!.headers["x-amz-content-sha256"]).toBe(key.sha256);
  });

  it("fails a copy whose 200 answer is cut off before the outcome arrives", async () => {
    const cut = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(" "));
            controller.error(new Error("connection reset"));
          },
        }),
        { status: 200 },
      );
    const { store } = scripted(cut);
    await expect(store.copy(KEY, "other")).rejects.toThrow();
  });

  it("takes a blob the bucket stamped a little ahead of our clock as recently used", async () => {
    const { store, seen } = scripted((request) => (request.method === "HEAD" ? headUsedAt("2026-11-29T12:01:00.000Z") : xml("<CopyObjectResult/>")));
    await store.touch(KEY);
    expect(seen.map((request) => request.method)).toEqual(["HEAD"]);
  });

  it("forces safe octet-stream attachment headers in presigned download URLs", async () => {
    const { store } = scripted(() => new Response(null, { status: 200 }));
    const signed = await store.signDownload(KEY);
    const params = new URL(signed.url).searchParams;
    expect(params.get("response-content-type")).toBe("application/octet-stream");
    expect(params.get("response-content-disposition")).toBe("attachment");
    expect(params.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe.skipIf(!options)("S3 blob store (set TEST_S3_ENDPOINT, TEST_S3_BUCKET, TEST_S3_ACCESS_KEY_ID, TEST_S3_SECRET_ACCESS_KEY)", () => {
  describeBlobStoreContract("S3-compatible bucket", async () => {
    const s3 = options!;
    await emptyBucket(s3);
    let offsetMs = 0;
    const now = () => Date.now() + offsetMs;
    return {
      store: createS3BlobStore({ ...s3, now }),
      fetch: (url, init) => fetch(url, init),
      advanceSeconds: (seconds) => {
        offsetMs += seconds * 1000;
      },
      // The bucket checks expiry against its own clock, so time has to really pass.
      elapse: (seconds) => sleep(seconds * 1000),
      now,
      close: () => emptyBucket(s3),
    };
  });

  describe("S3 blob store", () => {
    it("signs uploads for the exact size and the key's checksum, and hands out only the checksum header", async () => {
      const s3 = options!;
      const store = createS3BlobStore(s3);
      const signed = await store.signUpload({ workspaceId: "w", sha256: "a".repeat(64) }, { size: 1234 });
      const params = new URL(signed.url).searchParams;
      expect(params.get("X-Amz-SignedHeaders")).toBe("content-length;host;x-amz-checksum-sha256");
      expect(signed.headers).toEqual({ "x-amz-checksum-sha256": Buffer.from("a".repeat(64), "hex").toString("base64") });
      expect(new URL(signed.url).pathname).toBe(`/${s3.bucket}/w/${"a".repeat(64)}`);
    });

    it("reports a bad secret with the bucket's own reason", async () => {
      const s3 = options!;
      const store = createS3BlobStore({ ...s3, secretAccessKey: "not-the-secret" });
      await expect(store.list()).rejects.toThrow(/S3 blob store: listing the blobs in bucket .* failed \(403 SignatureDoesNotMatch/);
    });
  });
});
