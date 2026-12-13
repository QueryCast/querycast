import { describe, expect, it } from "vitest";
import { resolveSettings } from "../settings";
import { createBlobStore } from "./selectBlobStore";

const settingsOf = (env: Record<string, string>) => {
  const result = resolveSettings(["--data-dir", "/srv/querycast"], env);
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.settings;
};

const S3 = {
  QUERYCAST_BLOB_STORE: "s3",
  QUERYCAST_S3_ENDPOINT: "http://minio.test:9000",
  QUERYCAST_S3_BUCKET: "querycast-blobs",
  QUERYCAST_S3_ACCESS_KEY_ID: "key-id",
  QUERYCAST_S3_SECRET_ACCESS_KEY: "secret",
};
const key = { workspaceId: "w", sha256: "a".repeat(64) };

describe("choosing the blob store", () => {
  it("uses local disk in the data dir when nothing is set, with signed links on this server", async () => {
    const selected = createBlobStore(settingsOf({}));
    expect(selected.description).toBe("Blob store: local disk at /srv/querycast/blobs");
    expect(selected.store.routes).toBeDefined();
    expect((await selected.store.signDownload(key)).url).toMatch(/^\/blobs\/w\/a{64}\?/);
  });

  it("uses the bucket with --blob-store s3, signing links that point at it", async () => {
    const selected = createBlobStore(settingsOf(S3));
    expect(selected.description).toBe('Blob store: S3 bucket "querycast-blobs" at http://minio.test:9000');
    expect(selected.store.routes).toBeUndefined();
    const url = new URL((await selected.store.signDownload(key)).url);
    expect(url.origin + url.pathname).toBe(`http://minio.test:9000/querycast-blobs/w/${"a".repeat(64)}`);
    expect(url.searchParams.get("X-Amz-Credential")).toMatch(/^key-id\/\d{8}\/us-east-1\/s3\/aws4_request$/);
  });

  it("reads the secret from a file, trimmed, and says clearly when it cannot", () => {
    const env = { ...S3, QUERYCAST_S3_SECRET_ACCESS_KEY: "", QUERYCAST_S3_SECRET_ACCESS_KEY_FILE: "/run/secrets/s3" };
    const read = (path: string) => {
      if (path !== "/run/secrets/s3") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return "from-the-file\n";
    };
    expect(() => createBlobStore(settingsOf(env), read)).not.toThrow();
    expect(() => createBlobStore(settingsOf({ ...env, QUERYCAST_S3_SECRET_ACCESS_KEY_FILE: "/nope" }), read)).toThrow(
      /QUERYCAST_S3_SECRET_ACCESS_KEY_FILE: could not read \/nope/,
    );
    expect(() => createBlobStore(settingsOf(env), () => "  \n")).toThrow(/QUERYCAST_S3_SECRET_ACCESS_KEY_FILE: \/run\/secrets\/s3 is empty/);
  });
});
