/** The server, gc and backup all get their store here, so they always agree on where blobs live. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Settings } from "../settings";
import type { BlobStore } from "./blobStore";
import { createLocalBlobStore } from "./localBlobStore";
import { createS3BlobStore } from "./s3BlobStore";

export type BlobStoreSettings = Pick<
  Settings,
  "blobStore" | "dataDir" | "baseUrl" | "s3Endpoint" | "s3Region" | "s3Bucket" | "s3AccessKeyId" | "s3SecretAccessKey" | "s3SecretAccessKeyFile"
>;

export type SelectedBlobStore = {
  store: BlobStore;
  /** Logged at startup: never holds a secret. */
  description: string;
};

export const localBlobDir = (settings: Pick<Settings, "dataDir">): string => join(settings.dataDir, "blobs");

/** `resolveSettings` has already refused bad settings; only reading the secret file can fail here. */
export function createBlobStore(settings: BlobStoreSettings, read: (path: string) => string = (path) => readFileSync(path, "utf8")): SelectedBlobStore {
  if (settings.blobStore !== "s3") {
    const dir = localBlobDir(settings);
    return { store: createLocalBlobStore({ dir, baseUrl: settings.baseUrl }), description: `Blob store: local disk at ${dir}` };
  }
  const endpoint = settings.s3Endpoint!;
  const bucket = settings.s3Bucket!;
  return {
    store: createS3BlobStore({
      endpoint,
      bucket,
      region: settings.s3Region,
      accessKeyId: settings.s3AccessKeyId!,
      secretAccessKey: settings.s3SecretAccessKey ?? readSecretFile(settings.s3SecretAccessKeyFile!, read),
    }),
    description: `Blob store: S3 bucket "${bucket}" at ${endpoint}`,
  };
}

function readSecretFile(path: string, read: (path: string) => string): string {
  let text: string;
  try {
    text = read(path);
  } catch (err) {
    const reason = (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));
    throw new Error(`QUERYCAST_S3_SECRET_ACCESS_KEY_FILE: could not read ${path} (${reason})`);
  }
  const secret = text.trim();
  if (!secret) throw new Error(`QUERYCAST_S3_SECRET_ACCESS_KEY_FILE: ${path} is empty`);
  return secret;
}
