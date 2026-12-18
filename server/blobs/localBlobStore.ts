/**
 * Signed URLs are an HMAC over (method, key, expiry, exact size) with a process-local secret, so a restart invalidates
 * outstanding links. Like an S3 presigned URL, a link may be reused until it expires: nothing records it as used.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, opendir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Hono } from "hono";
import { DEFAULT_SIGNED_URL_SECONDS, isBlobKey, SHA256_PATTERN, type BlobInfo, type BlobKey, type BlobStore, type SignedRequest } from "./blobStore";

export const BLOB_ROUTE_PREFIX = "/blobs";

export type LocalBlobStoreOptions = {
  dir: string;
  /** `null`: URLs are relative to the page's origin. */
  baseUrl?: string | null;
  secret?: Uint8Array;
  now?: () => number;
};

export type LocalBlobStore = BlobStore & { routes: Hono };

type ReceiveResult = { ok: true } | { ok: false; status: 400 | 413; error: string };

const tooLarge = (size: number) => `The file is larger than the ${size} bytes this link was made for.`;
const tooSmall = (size: number) => `The file is smaller than the ${size} bytes this link was made for.`;

export function createLocalBlobStore(options: LocalBlobStoreOptions): LocalBlobStore {
  const { dir } = options;
  const secret = options.secret ?? randomBytes(32);
  const now = options.now ?? Date.now;
  const base = (options.baseUrl ?? "").replace(/\/+$/, "");

  const fileOf = (key: BlobKey) => join(dir, key.workspaceId, key.sha256);
  /** `false` when gc deleted it just now, so a caller can store it again; any other failure throws. */
  const markUsed = (key: BlobKey, at = new Date(now())): Promise<boolean> =>
    utimes(fileOf(key), at, at).then(
      () => true,
      (err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return false;
        throw err;
      },
    );
  const assertKey = (key: BlobKey) => {
    if (!isBlobKey(key)) throw new Error("Not a blob key: expected a workspace id and a lowercase hex sha256.");
  };
  const signature = (method: string, key: BlobKey, exp: number, size: number) =>
    createHmac("sha256", secret).update(`${method}\n${key.workspaceId}/${key.sha256}\n${exp}\n${size}`).digest("base64url");

  function sign(method: "PUT" | "GET", key: BlobKey, size: number, expiresInSeconds: number | undefined): SignedRequest {
    assertKey(key);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("The size to sign an upload for must be a whole number of bytes");
    const exp = Math.floor(now() / 1000) + (expiresInSeconds ?? DEFAULT_SIGNED_URL_SECONDS);
    const query = new URLSearchParams({ exp: String(exp) });
    if (method === "PUT") query.set("size", String(size));
    // `sig` last, so a change to the end of the URL (the signature itself) fails verification like any other change.
    query.set("sig", signature(method, key, exp, size));
    return {
      url: `${base}${BLOB_ROUTE_PREFIX}/${key.workspaceId}/${key.sha256}?${query}`,
      method,
      headers: {},
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  function authorised(method: "PUT" | "GET", key: BlobKey, params: URLSearchParams): { size: number } | null {
    if (!isBlobKey(key)) return null;
    const exp = Number(params.get("exp"));
    const size = method === "PUT" ? Number(params.get("size")) : 0;
    const given = Buffer.from(params.get("sig") ?? "");
    const expected = Buffer.from(signature(method, key, exp, size));
    if (!Number.isFinite(exp) || !Number.isFinite(size) || given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    return Math.floor(now() / 1000) < exp ? { size } : null;
  }

  async function receive(key: BlobKey, body: ReadableStream<Uint8Array> | null, expectedSize: number): Promise<ReceiveResult> {
    const final = fileOf(key);
    await mkdir(join(dir, key.workspaceId), { recursive: true });
    const partial = `${final}.${randomBytes(6).toString("hex")}.partial`;
    const handle = await open(partial, "w");
    const hash = createHash("sha256");
    let size = 0;
    let failure: ReceiveResult = { ok: true };
    try {
      if (body) {
        const reader = body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > expectedSize) {
            failure = { ok: false, status: 413, error: tooLarge(expectedSize) };
            await reader.cancel().catch(() => undefined);
            break;
          }
          hash.update(value);
          await handle.write(value);
        }
      }
    } catch (err) {
      await handle.close().catch(() => undefined);
      await rm(partial, { force: true });
      throw err;
    }
    await handle.close();
    if (failure.ok && size < expectedSize) failure = { ok: false, status: 400, error: tooSmall(expectedSize) };
    if (failure.ok && hash.digest("hex") !== key.sha256) {
      failure = { ok: false, status: 400, error: "The uploaded bytes do not match the sha256 this link was made for." };
    }
    if (!failure.ok) {
      await rm(partial, { force: true });
      return failure;
    }
    await rename(partial, final);
    return failure;
  }

  async function head(key: BlobKey): Promise<BlobInfo | null> {
    assertKey(key);
    try {
      const info = await stat(fileOf(key));
      return info.isFile() ? { ...key, size: info.size, modifiedAt: info.mtime.toISOString() } : null;
    } catch {
      return null;
    }
  }

  async function store(key: BlobKey, write: (partial: string) => Promise<void>): Promise<void> {
    // Storing it again is a use, so an old unreferenced copy is not collected before it is registered.
    if ((await head(key)) && (await markUsed(key))) return;
    await mkdir(join(dir, key.workspaceId), { recursive: true });
    const partial = `${fileOf(key)}.${randomBytes(6).toString("hex")}.partial`;
    try {
      await write(partial);
    } catch (err) {
      await rm(partial, { force: true });
      throw err;
    }
    await rename(partial, fileOf(key));
  }

  const routes = new Hono();
  const keyOfRequest = (workspaceId: string, sha256: string): BlobKey => ({ workspaceId, sha256 });

  routes.put(`${BLOB_ROUTE_PREFIX}/:workspaceId/:sha256`, async (c) => {
    const key = keyOfRequest(c.req.param("workspaceId"), c.req.param("sha256"));
    const allowed = authorised("PUT", key, new URL(c.req.url).searchParams);
    if (!allowed) return c.json({ error: "This link has expired or is not valid. Try again." }, 403);
    const header = c.req.header("content-length");
    const declared = header === undefined ? NaN : Number(header);
    if (Number.isFinite(declared) && declared > allowed.size) return c.json({ error: tooLarge(allowed.size) }, 413);
    if (Number.isFinite(declared) && declared < allowed.size) return c.json({ error: tooSmall(allowed.size) }, 400);
    const result = await receive(key, c.req.raw.body, allowed.size);
    return result.ok ? c.body(null, 204) : c.json({ error: result.error }, result.status);
  });

  routes.get(`${BLOB_ROUTE_PREFIX}/:workspaceId/:sha256`, async (c) => {
    const key = keyOfRequest(c.req.param("workspaceId"), c.req.param("sha256"));
    if (!authorised("GET", key, new URL(c.req.url).searchParams)) {
      return c.json({ error: "This link has expired or is not valid. Try again." }, 403);
    }
    const info = await head(key);
    if (!info) return c.json({ error: "File not found" }, 404);
    return new Response(Readable.toWeb(createReadStream(fileOf(key))) as unknown as ReadableStream<Uint8Array>, {
      headers: { "content-type": "application/octet-stream", "content-length": String(info.size), "cache-control": "private, no-store" },
    });
  });

  return {
    routes,
    signUpload: async (key, opts) => sign("PUT", key, opts.size, opts.expiresInSeconds),
    signDownload: async (key, opts) => sign("GET", key, 0, opts?.expiresInSeconds),
    head,

    async check() {
      try { await (await opendir(dir)).close(); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    },

    async list() {
      const out: BlobInfo[] = [];
      for (const workspace of await readdir(dir).catch(() => [] as string[])) {
        for (const name of await readdir(join(dir, workspace)).catch(() => [] as string[])) {
          if (!SHA256_PATTERN.test(name)) continue;
          const info = await head({ workspaceId: workspace, sha256: name });
          if (info) out.push(info);
        }
      }
      return out;
    },

    async put(key, bytes) {
      assertKey(key);
      if (createHash("sha256").update(bytes).digest("hex") !== key.sha256) throw new Error("The bytes do not match the sha256 they are stored under");
      await store(key, (partial) => writeFile(partial, bytes));
    },

    async putFile(key, path) {
      assertKey(key);
      await store(key, (partial) => copyFile(path, partial));
    },

    async read(key) {
      assertKey(key);
      try {
        return new Uint8Array(await readFile(fileOf(key)));
      } catch {
        return null;
      }
    },

    async stream(key) {
      assertKey(key);
      // Opened before streaming, so a file deleted in between answers null rather than failing the stream.
      const handle = await open(fileOf(key), "r").catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      return handle && (Readable.toWeb(handle.createReadStream()) as unknown as ReadableStream<Uint8Array>);
    },

    async copy(from, to) {
      assertKey(from);
      const target = { workspaceId: to, sha256: from.sha256 };
      assertKey(target);
      if (!(await head(from))) return false;
      if ((await head(target)) && (await markUsed(target))) return true;
      await mkdir(join(dir, to), { recursive: true });
      // Through a partial file and a rename: a reader never sees half the bytes.
      const partial = `${fileOf(target)}.${randomBytes(6).toString("hex")}.partial`;
      try {
        await copyFile(fileOf(from), partial);
      } catch {
        await rm(partial, { force: true });
        return false;
      }
      await rename(partial, fileOf(target));
      return true;
    },

    async touch(key, at = new Date(now())) {
      assertKey(key);
      // A touch never fails its caller.
      await markUsed(key, at).catch(() => undefined);
    },

    async delete(key) {
      assertKey(key);
      await rm(fileOf(key), { force: true });
    },
  };
}
