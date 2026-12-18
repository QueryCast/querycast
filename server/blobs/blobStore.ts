/**
 * Bytes never pass through the JSON API: callers get signed URLs. Keys are `<workspace_id>/<sha256>`, so a hash is never
 * readable from another workspace. A signed upload takes exactly its `size`, not a limit: an S3 presigned PUT can only
 * cap size by signing `content-length`. `blobStoreContract.ts` checks every implementation.
 */

import type { Hono } from "hono";

export type BlobKey = { workspaceId: string; sha256: string };

export type BlobInfo = BlobKey & {
  size: number;
  modifiedAt: string;
};

export type SignedRequest = {
  url: string;
  method: "PUT" | "GET";
  /** Never `content-length`, which browsers refuse to set themselves. */
  headers: Record<string, string>;
  expiresAt: string;
};

export type SignOptions = {
  expiresInSeconds?: number;
};

export interface BlobStore {
  signUpload(key: BlobKey, options: SignOptions & { size: number }): Promise<SignedRequest>;
  /** Signing does not check the blob exists: the GET answers 404 if not. */
  signDownload(key: BlobKey, options?: SignOptions): Promise<SignedRequest>;
  head(key: BlobKey): Promise<BlobInfo | null>;
  check(): Promise<void>;
  list(): Promise<BlobInfo[]>;
  /** Throws, storing nothing, when the bytes don't hash to `key.sha256`. Readers never see half the bytes. */
  put(key: BlobKey, bytes: Uint8Array): Promise<void>;
  /** `put` for bytes in a file. The caller hashed them, so they are not read again to check. */
  putFile(key: BlobKey, path: string): Promise<void>;
  /** Loads the whole blob in memory. */
  read(key: BlobKey): Promise<Uint8Array | null>;
  stream(key: BlobKey): Promise<ReadableStream<Uint8Array> | null>;
  /** `false`, storing nothing, when `from` is not stored. The bytes never pass through the caller. */
  copy(from: BlobKey, to: string): Promise<boolean>;
  /** Restarts the blob's age for gc. A no-op when the blob is not stored. */
  touch(key: BlobKey, at?: Date): Promise<void>;
  delete(key: BlobKey): Promise<void>;
  /** For implementations whose signed URLs point at this binary. */
  routes?: Hono;
}

export const DEFAULT_SIGNED_URL_SECONDS = 300;

export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const WORKSPACE_PATTERN = /^[\w-]+$/;

export const isBlobKey = (key: BlobKey): boolean => SHA256_PATTERN.test(key.sha256) && WORKSPACE_PATTERN.test(key.workspaceId);
