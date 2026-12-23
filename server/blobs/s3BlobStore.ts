/**
 * R2 has no presigned POST policies, so a presigned PUT signs `content-length` and `x-amz-checksum-sha256`: the bucket
 * refuses another length or other bytes and stores nothing. S3 can't set LastModified, so `touch` copies the object onto
 * itself with `querycast-used-at` metadata; `list` may then be later than `head`, which only ever delays a gc deletion.
 * Path-style addressing, which R2, MinIO and AWS S3 all answer.
 */

import { createHash } from "node:crypto";
import { openAsBlob } from "node:fs";
import {
  DEFAULT_SIGNED_URL_SECONDS,
  isBlobKey,
  SHA256_PATTERN,
  WORKSPACE_PATTERN,
  type BlobInfo,
  type BlobKey,
  type BlobStore,
  type SignedRequest,
} from "./blobStore";
import { EMPTY_SHA256, presignUrl, signHeaders, type SigningCredentials } from "./sigv4";

// Registration checks and gc deletes run under a database transaction, which on SQLite every request waits behind.
const LOCKED_CALL_TIMEOUT_MS = 10_000;

export type S3BlobStoreOptions = {
  endpoint: string;
  /** `auto` on R2; R2 and MinIO also accept the default `us-east-1`. */
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Only what `touch` and `copy` stamp: requests are always signed with the real clock, which the bucket checks. */
  now?: () => number;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
};

export const USED_AT_HEADER = "x-amz-meta-querycast-used-at";

const hexToBase64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");

const NAMED_ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

/** Numeric entities too: MinIO's Go encoder writes `&#39;` and `&#x27;`. */
const unescapeXml = (text: string) =>
  text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] !== "#") return NAMED_ENTITIES[name] ?? entity;
    const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });

/** Keys and tokens we read never need more than this. */
const xmlValues = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map((match) => unescapeXml(match[1]!));

/** The root may carry attributes (`<Error xmlns="…">`). */
const isErrorDocument = (xml: string) => /<Error[\s>]/.test(xml);

/**
 * On S3 a touch is a full server-side copy, and every upload check and file registration touches. gc only collects
 * blobs unused for 7 days, so marking use at most daily keeps six days of margin.
 */
export const TOUCH_INTERVAL_MS = 24 * 3600_000;

/** How far the bucket's clock may run ahead of ours before a use "in the past" is taken as a deliberate backdate. */
const CLOCK_SKEW_MS = 5 * 60_000;

export function createS3BlobStore(options: S3BlobStoreOptions): BlobStore {
  const endpoint = options.endpoint.replace(/\/+$/, "");
  const { bucket } = options;
  const credentials: SigningCredentials = { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey, region: options.region };
  const now = options.now ?? Date.now;
  const doFetch = options.fetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));

  const assertKey = (key: BlobKey) => {
    if (!isBlobKey(key)) throw new Error("Not a blob key: expected a workspace id and a lowercase hex sha256.");
  };
  const objectUrl = (key: BlobKey) => new URL(`${endpoint}/${bucket}/${key.workspaceId}/${key.sha256}`);

  async function call(method: string, url: URL, init: { headers?: Record<string, string>; body?: Uint8Array | Blob; payloadHash?: string; signal?: AbortSignal } = {}) {
    const headers = signHeaders({ method, url, headers: init.headers, payloadHash: init.payloadHash ?? EMPTY_SHA256, date: new Date(), credentials });
    try {
      return await doFetch(url.toString(), { method, headers, body: init.body as BodyInit | undefined, signal: init.signal });
    } catch (err) {
      throw new Error(`S3 blob store: could not reach ${endpoint} (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  async function failure(res: Response, what: string): Promise<Error> {
    const body = await res.text().catch(() => "");
    const [code] = xmlValues(body, "Code");
    const [message] = xmlValues(body, "Message");
    const detail = [code, message].filter(Boolean).join(": ");
    return new Error(`S3 blob store: ${what} in bucket "${bucket}" at ${endpoint} failed (${res.status}${detail ? ` ${detail}` : ""})`);
  }

  /** A copy can answer 200 and still fail with an `<Error>` body, so the body is read. */
  async function copyObject(from: BlobKey, to: BlobKey, at: Date, what: string): Promise<boolean> {
    const res = await call("PUT", objectUrl(to), {
      headers: {
        "x-amz-copy-source": `/${bucket}/${from.workspaceId}/${from.sha256}`,
        "x-amz-metadata-directive": "REPLACE",
        [USED_AT_HEADER]: at.toISOString(),
      },
    });
    // AWS answers a long copy 200 at once and streams the outcome: a body cut off mid-copy is a failure, not a success.
    const body = res.ok ? await res.text() : await res.text().catch(() => "");
    if ((res.status === 404 || isErrorDocument(body)) && xmlValues(body, "Code")[0] === "NoSuchKey") return false;
    if (!res.ok || isErrorDocument(body)) throw await failure(new Response(body, { status: res.ok ? 500 : res.status }), what);
    return true;
  }

  async function head(key: BlobKey): Promise<BlobInfo | null> {
    assertKey(key);
    const res = await call("HEAD", objectUrl(key), { signal: AbortSignal.timeout(LOCKED_CALL_TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (!res.ok) throw await failure(res, `checking ${key.workspaceId}/${key.sha256}`);
    const usedAt = Date.parse(res.headers.get(USED_AT_HEADER) ?? "");
    const lastModified = Date.parse(res.headers.get("last-modified") ?? "");
    const modified = Number.isFinite(usedAt) ? usedAt : lastModified;
    return {
      ...key,
      size: Number(res.headers.get("content-length") ?? 0),
      modifiedAt: new Date(Number.isFinite(modified) ? modified : now()).toISOString(),
    };
  }

  async function get(key: BlobKey): Promise<Response | null> {
    assertKey(key);
    const res = await call("GET", objectUrl(key));
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) throw await failure(res, `reading ${key.workspaceId}/${key.sha256}`);
    return res;
  }

  /**
   * A time clearly earlier than the recorded one is always written (tests age blobs that way); within `CLOCK_SKEW_MS`
   * it counts as recent, since the bucket stamps LastModified by its own clock. `false` when gc deleted the blob since
   * `current` was read, so a caller can store it again.
   */
  async function markUsed(key: BlobKey, current: BlobInfo, at: Date): Promise<boolean> {
    const since = at.getTime() - Date.parse(current.modifiedAt);
    if (since > -CLOCK_SKEW_MS && since < TOUCH_INTERVAL_MS) return true;
    return copyObject(key, key, at, `touching ${key.workspaceId}/${key.sha256}`);
  }

  const presign = (method: "PUT" | "GET", url: URL, headers: Record<string, string>, expiresInSeconds: number | undefined): SignedRequest => {
    const expires = expiresInSeconds ?? DEFAULT_SIGNED_URL_SECONDS;
    const date = new Date();
    return {
      url: presignUrl({ method, url, headers, expiresInSeconds: expires, date, credentials }),
      method,
      // `content-length` is signed but not handed out: the caller's fetch sets it from the body (browsers refuse to).
      headers: Object.fromEntries(Object.entries(headers).filter(([name]) => name !== "content-length")),
      expiresAt: new Date(Math.floor(date.getTime() / 1000) * 1000 + expires * 1000).toISOString(),
    };
  };

  async function store(key: BlobKey, body: Uint8Array | Blob): Promise<void> {
    const held = await head(key);
    // Storing it again is a use: an old unreferenced copy must not be collected before it is registered.
    if (held && (await markUsed(key, held, new Date(now())))) return;
    // The payload hash is signed in, so the bucket refuses anything else (and S3 writes are all-or-nothing).
    const res = await call("PUT", objectUrl(key), { body, payloadHash: key.sha256 });
    if (!res.ok) throw await failure(res, `storing ${key.workspaceId}/${key.sha256}`);
    await res.body?.cancel();
  }

  return {
    async signUpload(key, opts) {
      assertKey(key);
      if (!Number.isSafeInteger(opts.size) || opts.size < 0) throw new Error("The size to sign an upload for must be a whole number of bytes");
      return presign("PUT", objectUrl(key), { "content-length": String(opts.size), "x-amz-checksum-sha256": hexToBase64(key.sha256) }, opts.expiresInSeconds);
    },

    async signDownload(key, opts) {
      assertKey(key);
      const url = objectUrl(key);
      // Force non-executable download headers on the bucket origin so uploaded bytes can never render as active HTML/SVG.
      url.searchParams.set("response-content-type", "application/octet-stream");
      url.searchParams.set("response-content-disposition", "attachment");
      return presign("GET", url, {}, opts?.expiresInSeconds);
    },

    head,

    async check() {
      const url = new URL(`${endpoint}/${bucket}`);
      url.searchParams.set("list-type", "2");
      url.searchParams.set("max-keys", "1");
      const res = await call("GET", url);
      if (!res.ok) throw await failure(res, "listing the blobs");
      await res.body?.cancel();
    },

    async list() {
      const out: BlobInfo[] = [];
      let token: string | undefined;
      do {
        const url = new URL(`${endpoint}/${bucket}`);
        url.searchParams.set("list-type", "2");
        if (token) url.searchParams.set("continuation-token", token);
        const res = await call("GET", url);
        if (!res.ok) throw await failure(res, "listing the blobs");
        const xml = await res.text();
        for (const entry of xml.split("<Contents>").slice(1)) {
          const [name] = xmlValues(entry, "Key");
          const [workspaceId, sha256, extra] = (name ?? "").split("/");
          // Only our own keys: anything else in the bucket is not a blob, and gc must never touch it.
          if (!workspaceId || !sha256 || extra !== undefined || !WORKSPACE_PATTERN.test(workspaceId) || !SHA256_PATTERN.test(sha256)) continue;
          const modified = Date.parse(xmlValues(entry, "LastModified")[0] ?? "");
          out.push({ workspaceId, sha256, size: Number(xmlValues(entry, "Size")[0] ?? 0), modifiedAt: new Date(Number.isFinite(modified) ? modified : now()).toISOString() });
        }
        token = xmlValues(xml, "IsTruncated")[0] === "true" ? xmlValues(xml, "NextContinuationToken")[0] : undefined;
      } while (token);
      return out;
    },

    async put(key, bytes) {
      assertKey(key);
      if (createHash("sha256").update(bytes).digest("hex") !== key.sha256) throw new Error("The bytes do not match the sha256 they are stored under");
      await store(key, bytes);
    },

    async putFile(key, path) {
      assertKey(key);
      await store(key, await openAsBlob(path));
    },

    async read(key) {
      const res = await get(key);
      return res && new Uint8Array(await res.arrayBuffer());
    },

    async stream(key) {
      const res = await get(key);
      return res && res.body;
    },

    async copy(from, to) {
      assertKey(from);
      const target = { workspaceId: to, sha256: from.sha256 };
      assertKey(target);
      return copyObject(from, target, new Date(now()), `copying ${from.workspaceId}/${from.sha256} to ${to}`);
    },

    async touch(key, at = new Date(now())) {
      const current = await head(key);
      if (current) await markUsed(key, current, at);
    },

    async delete(key) {
      assertKey(key);
      const res = await call("DELETE", objectUrl(key), { signal: AbortSignal.timeout(LOCKED_CALL_TIMEOUT_MS) });
      if (!res.ok && res.status !== 404) throw await failure(res, `deleting ${key.workspaceId}/${key.sha256}`);
      await res.body?.cancel();
    },
  };
}
