/** Every `BlobStore` runs this suite, through its public interface and the URLs it signs only. */

import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BlobKey, BlobStore, SignedRequest } from "./blobStore";

export type BlobHarness = {
  store: BlobStore;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  advanceSeconds(seconds: number): void;
  /** Real time (a wait) for a remote store, whose bucket checks expiry against its own clock. */
  elapse(seconds: number): Promise<void>;
  now(): number;
  close(): Promise<void>;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bytesOf = (text: string) => new TextEncoder().encode(text);
const WS = "ws-one";
const keyOf = (bytes: Uint8Array, workspaceId = WS): BlobKey => ({ workspaceId, sha256: sha256(bytes) });

export function describeBlobStoreContract(name: string, make: () => Promise<BlobHarness>): void {
  describe(`blob store contract: ${name}`, () => {
    async function withStore(run: (h: BlobHarness) => Promise<void>) {
      const harness = await make();
      try {
        await run(harness);
      } finally {
        await harness.close();
      }
    }

    const send = (h: BlobHarness, signed: SignedRequest, body?: Uint8Array) =>
      h.fetch(signed.url, { method: signed.method, headers: signed.headers, body: body as BodyInit | undefined });

    async function upload(h: BlobHarness, bytes: Uint8Array, workspaceId = WS) {
      const key = keyOf(bytes, workspaceId);
      return send(h, await h.store.signUpload(key, { size: bytes.byteLength }), bytes);
    }

    it("stores bytes uploaded to a signed URL and serves them from a signed download URL", () =>
      withStore(async (h) => {
        const bytes = bytesOf("region,revenue\nAPAC,10\n");
        const key = keyOf(bytes);
        expect(await h.store.head(key)).toBeNull();
        const put = await upload(h, bytes);
        expect(put.ok).toBe(true);

        expect(await h.store.head(key)).toMatchObject({ ...key, size: bytes.byteLength });
        const got = await send(h, await h.store.signDownload(key));
        expect(got.status).toBe(200);
        expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);
        expect(await h.store.read(key)).toEqual(bytes);
      }));

    it("stores identical bytes once, however many times they are uploaded", () =>
      withStore(async (h) => {
        const bytes = bytesOf("same file");
        expect((await upload(h, bytes)).ok).toBe(true);
        expect((await upload(h, bytes)).ok).toBe(true);
        expect(await h.store.list()).toHaveLength(1);
      }));

    it("stores a file by its path, and again after gc would have collected it", () =>
      withStore(async (h) => {
        const bytes = bytesOf("from a file");
        const folder = await mkdtemp(join(tmpdir(), "qc-blob-"));
        await writeFile(join(folder, "data"), bytes);
        await h.store.putFile(keyOf(bytes), join(folder, "data"));
        expect(await h.store.read(keyOf(bytes))).toEqual(bytes);
        await h.store.touch(keyOf(bytes), new Date(h.now() - 30 * 24 * 3600_000));
        await h.store.putFile(keyOf(bytes), join(folder, "data"));
        expect(Date.parse((await h.store.head(keyOf(bytes)))!.modifiedAt)).toBeGreaterThan(h.now() - 24 * 3600_000);
        await rm(folder, { recursive: true });
      }));

    it("keeps workspaces apart: the same bytes in two workspaces are two blobs", () =>
      withStore(async (h) => {
        const bytes = bytesOf("shared bytes");
        await upload(h, bytes, "ws-one");
        expect(await h.store.head(keyOf(bytes, "ws-two"))).toBeNull();
        await upload(h, bytes, "ws-two");
        expect(await h.store.list()).toHaveLength(2);
        await h.store.delete(keyOf(bytes, "ws-one"));
        expect(await h.store.head(keyOf(bytes, "ws-one"))).toBeNull();
        expect(await h.store.head(keyOf(bytes, "ws-two"))).not.toBeNull();
      }));

    it("copies a blob into another workspace, where it stays when the original goes; copying what is missing stores nothing", () =>
      withStore(async (h) => {
        const bytes = bytesOf("bytes to copy");
        await upload(h, bytes, "ws-one");
        expect(await h.store.copy(keyOf(bytes, "ws-one"), "ws-two")).toBe(true);
        expect(await h.store.copy(keyOf(bytes, "ws-one"), "ws-two")).toBe(true);
        await h.store.delete(keyOf(bytes, "ws-one"));
        expect(await h.store.read(keyOf(bytes, "ws-two"))).toEqual(bytes);
        const got = await send(h, await h.store.signDownload(keyOf(bytes, "ws-two")));
        expect(new Uint8Array(await got.arrayBuffer())).toEqual(bytes);

        const missing = bytesOf("never uploaded");
        expect(await h.store.copy(keyOf(missing, "ws-one"), "ws-two")).toBe(false);
        expect(await h.store.head(keyOf(missing, "ws-two"))).toBeNull();
      }));

    it("refuses an upload whose bytes do not hash to the key, and stores nothing", () =>
      withStore(async (h) => {
        const claimed = keyOf(bytesOf("what the client said"));
        const sent = bytesOf("something else, sent"); // the same length, so only the hash can refuse it
        expect(sent.byteLength).toBe(bytesOf("what the client said").byteLength);
        const signed = await h.store.signUpload(claimed, { size: sent.byteLength });
        const res = await send(h, signed, sent);
        expect(res.ok).toBe(false);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(await h.store.head(claimed)).toBeNull();
        expect(await h.store.list()).toEqual([]);
      }));

    // Refused as too large (413, local disk) or as not matching its signature (403, S3: the size is signed in).
    it("refuses an upload larger than the size it was signed for, and stores nothing", () =>
      withStore(async (h) => {
        const bytes = bytesOf("x".repeat(2000));
        const res = await send(h, await h.store.signUpload(keyOf(bytes), { size: 1000 }), bytes);
        expect([403, 413]).toContain(res.status);
        expect(await h.store.list()).toEqual([]);
      }));

    it("refuses an upload smaller than the size it was signed for, and stores nothing", () =>
      withStore(async (h) => {
        const bytes = bytesOf("short");
        const res = await send(h, await h.store.signUpload(keyOf(bytes), { size: 1000 }), bytes);
        expect(res.ok).toBe(false);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).toBeLessThan(500);
        expect(await h.store.list()).toEqual([]);
      }));

    it("refuses an upload that leaves out the headers it was signed with", () =>
      withStore(async (h) => {
        const bytes = bytesOf("signed headers");
        const signed = await h.store.signUpload(keyOf(bytes), { size: bytes.byteLength });
        expect(Object.keys(signed.headers).map((name) => name.toLowerCase())).not.toContain("content-length");
        if (Object.keys(signed.headers).length === 0) return;
        const res = await h.fetch(signed.url, { method: signed.method, body: bytes as BodyInit });
        expect(res.ok).toBe(false);
        expect(await h.store.list()).toEqual([]);
      }));

    it(
      "refuses signed URLs after they expire",
      () =>
        withStore(async (h) => {
          const bytes = bytesOf("expiring");
          const key = keyOf(bytes);
          // Short, so a remote store's check against real time takes seconds, not minutes.
          const up = await h.store.signUpload(key, { size: bytes.byteLength, expiresInSeconds: 2 });
          await h.elapse(3);
          expect((await send(h, up, bytes)).status).toBe(403);
          expect(await h.store.head(key)).toBeNull();

          await upload(h, bytes);
          const down = await h.store.signDownload(key, { expiresInSeconds: 2 });
          expect((await send(h, down)).status).toBe(200);
          await h.elapse(3);
          expect((await send(h, down)).status).toBe(403);
        }),
      30_000,
    );

    it("refuses a signed URL that was changed", () =>
      withStore(async (h) => {
        const bytes = bytesOf("tamper");
        const other = bytesOf("another file");
        const key = keyOf(bytes);
        const up = await h.store.signUpload(key, { size: bytes.byteLength });

        const flipped = { ...up, url: up.url.slice(0, -1) + (up.url.endsWith("0") ? "1" : "0") };
        expect((await send(h, flipped, bytes)).status).toBe(403);

        // The same signature on another key (signed for the other file's size, so only the key differs).
        const forOther = await h.store.signUpload(key, { size: other.byteLength });
        const swapped = { ...forOther, url: forOther.url.replace(key.sha256, sha256(other)) };
        expect((await send(h, swapped, other)).status).toBe(403);
        expect(await h.store.list()).toEqual([]);

        await upload(h, bytes);
        const down = await h.store.signDownload(key);
        const downFlipped = { ...down, url: down.url.slice(0, -1) + (down.url.endsWith("0") ? "1" : "0") };
        expect((await send(h, downFlipped)).status).toBe(403);
      }));

    it("does not let a download URL upload, or an upload URL download", () =>
      withStore(async (h) => {
        const bytes = bytesOf("one method per url");
        const key = keyOf(bytes);
        await upload(h, bytes);
        const down = await h.store.signDownload(key);
        expect((await h.fetch(down.url, { method: "PUT", body: bytes as BodyInit })).ok).toBe(false);
        const up = await h.store.signUpload(key, { size: bytes.byteLength });
        expect((await h.fetch(up.url, { method: "GET" })).ok).toBe(false);
      }));

    it("answers 404 for a download of a blob that is not stored", () =>
      withStore(async (h) => {
        const down = await h.store.signDownload(keyOf(bytesOf("never uploaded")));
        expect((await send(h, down)).status).toBe(404);
      }));

    it("lists, reads and deletes by key; deleting a missing blob is a no-op", () =>
      withStore(async (h) => {
        const a = bytesOf("first");
        const b = bytesOf("second");
        await upload(h, a);
        await upload(h, b);
        const listed = await h.store.list();
        expect(listed.map((info) => info.sha256).sort()).toEqual([sha256(a), sha256(b)].sort());
        expect(listed.every((info) => Number.isFinite(Date.parse(info.modifiedAt)))).toBe(true);
        await h.store.delete(keyOf(a));
        await h.store.delete(keyOf(a));
        expect(await h.store.read(keyOf(a))).toBeNull();
        expect(await h.store.stream(keyOf(a))).toBeNull();
        expect(await h.store.read(keyOf(b))).toEqual(b);
        const streamed = await h.store.stream(keyOf(b));
        expect(new Uint8Array(await new Response(streamed).arrayBuffer())).toEqual(b);
      }));

    it("copies a blob larger than one network packet intact, up and down", () =>
      withStore(async (h) => {
        const big = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 7919) % 251);
        expect((await upload(h, big)).ok).toBe(true);
        expect((await h.store.head(keyOf(big)))!.size).toBe(big.byteLength);
        const got = await send(h, await h.store.signDownload(keyOf(big)));
        expect(sha256(new Uint8Array(await got.arrayBuffer()))).toBe(sha256(big));
        expect(await h.store.copy(keyOf(big), "ws-two")).toBe(true);
        expect(sha256((await h.store.read(keyOf(big, "ws-two")))!)).toBe(sha256(big));
      }));

    it("touch restarts a blob's age, and ignores a blob that is not stored", () =>
      withStore(async (h) => {
        const a = bytesOf("aging");
        await upload(h, a);
        const long = new Date("2020-01-01T00:00:00Z");
        await h.store.touch(keyOf(a), long);
        expect((await h.store.head(keyOf(a)))!.modifiedAt).toBe(long.toISOString());
        // Against the store's clock, not the machine's: a test clock is fixed, so real time would drift away from it.
        h.advanceSeconds(3600);
        await h.store.touch(keyOf(a));
        expect(Math.abs(Date.parse((await h.store.head(keyOf(a)))!.modifiedAt) - h.now())).toBeLessThan(60_000);
        await h.store.touch(keyOf(bytesOf("never stored")));
        expect(await h.store.head(keyOf(bytesOf("never stored")))).toBeNull();
      }));

    it("stores bytes the server put itself, refusing bytes that do not hash to the key", () =>
      withStore(async (h) => {
        const a = bytesOf("made on the server");
        await h.store.put(keyOf(a), a);
        await h.store.put(keyOf(a), a);
        expect(await h.store.read(keyOf(a))).toEqual(a);
        expect(await (await send(h, await h.store.signDownload(keyOf(a)))).arrayBuffer()).toEqual(a.buffer.slice(a.byteOffset, a.byteOffset + a.byteLength));
        const other = bytesOf("not these");
        await expect(h.store.put(keyOf(other), bytesOf("something else"))).rejects.toThrow();
        expect(await h.store.head(keyOf(other))).toBeNull();
      }));

    it("rejects keys that are not a workspace id and a sha256", () =>
      withStore(async (h) => {
        await expect(h.store.signDownload({ workspaceId: "../etc", sha256: sha256(bytesOf("x")) })).rejects.toThrow();
        await expect(h.store.signUpload({ workspaceId: WS, sha256: "../../passwd" }, { size: 10 })).rejects.toThrow();
      }));
  });
}
