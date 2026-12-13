import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { describeBlobStoreContract } from "./blobStoreContract";
import { createLocalBlobStore } from "./localBlobStore";

const ORIGIN = "http://blobs.test";

function harness(options: { baseUrl?: string | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "querycast-blobs-"));
  let nowMs = Date.parse("2026-11-25T10:00:00Z");
  const store = createLocalBlobStore({ dir, baseUrl: options.baseUrl ?? null, now: () => nowMs });
  const app = new Hono();
  app.route("/", store.routes);
  return {
    dir,
    store,
    fetch: (url: string, init?: RequestInit) => Promise.resolve(app.fetch(new Request(new URL(url, ORIGIN), init))),
    advanceSeconds: (seconds: number) => {
      nowMs += seconds * 1000;
    },
    elapse: async (seconds: number) => {
      nowMs += seconds * 1000;
    },
    now: () => nowMs,
    close: async () => rmSync(dir, { recursive: true, force: true }),
  };
}

describeBlobStoreContract("local disk", async () => harness());

describe("local blob store", () => {
  it("signs relative URLs unless a public base URL is set", async () => {
    const key = { workspaceId: "w", sha256: "a".repeat(64) };
    const relative = harness();
    expect((await relative.store.signDownload(key)).url).toMatch(/^\/blobs\/w\/a{64}\?/);
    const absolute = harness({ baseUrl: "https://studio.example.com" });
    expect((await absolute.store.signDownload(key)).url).toMatch(/^https:\/\/studio\.example\.com\/blobs\/w\/a{64}\?/);
    await relative.close();
    await absolute.close();
  });

  it("keeps blobs under <dir>/<workspace>/<sha256> and leaves no partial files behind a refused upload", async () => {
    const h = harness();
    const bytes = new TextEncoder().encode("on disk");
    const { createHash } = await import("node:crypto");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const signed = await h.store.signUpload({ workspaceId: "w", sha256 }, { size: bytes.byteLength });
    await h.fetch(signed.url, { method: "PUT", body: bytes });
    expect(readdirSync(join(h.dir, "w"))).toEqual([sha256]);

    const wrong = await h.store.signUpload({ workspaceId: "w", sha256: "b".repeat(64) }, { size: bytes.byteLength });
    expect((await h.fetch(wrong.url, { method: "PUT", body: bytes })).ok).toBe(false);
    expect(readdirSync(join(h.dir, "w"))).toEqual([sha256]);
    await h.close();
  });
});
