import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { startTestServer, type TestServer } from "../test/harness";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});
const start = async (options?: Parameters<typeof startTestServer>[0]) => {
  const server = await startTestServer(options);
  open.push(server);
  return server;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

type UploadAnswer = { exists: true } | { exists: false; url: string; method: "PUT"; headers: Record<string, string> };

async function requestUpload(server: TestServer, bytes: Uint8Array) {
  const res = await server.request("/api/blobs/uploads", json({ sha256: sha256(bytes), size: bytes.byteLength }));
  return { res, body: (await res.json()) as UploadAnswer & { error?: string } };
}

describe("POST /api/blobs/uploads", () => {
  it("hands out a signed upload URL for new bytes, and says 'exists' once they are stored", async () => {
    const server = await start();
    const bytes = new TextEncoder().encode("a,b\n1,2\n");
    const first = await requestUpload(server, bytes);
    expect(first.res.status).toBe(200);
    if (first.body.exists) throw new Error("expected an upload URL");
    expect((await server.fetch(`http://querycast.test${first.body.url}`, { method: "PUT", body: bytes as BodyInit })).ok).toBe(true);

    expect((await requestUpload(server, bytes)).body).toEqual({ exists: true });
    expect(await server.blobs.list()).toHaveLength(1);
  });

  it("refuses an oversized snapshot with a message naming the limit, before any URL is signed", async () => {
    const server = await start({ settings: { maxSnapshotMb: 1 } });
    const res = await server.request("/api/blobs/uploads", json({ sha256: "a".repeat(64), size: 1024 * 1024 + 1 }));
    expect(res.status).toBe(413);
    const body = (await res.json()) as { error: string; limitMb: number };
    expect(body.error).toContain("1 MB");
    expect(body.limitMb).toBe(1);
    // exactly at the limit is fine
    const ok = await server.request("/api/blobs/uploads", json({ sha256: "a".repeat(64), size: 1024 * 1024 }));
    expect(ok.status).toBe(200);
  });

  it("enforces the limit on the bytes themselves, not just on the size the client declared", async () => {
    const server = await start({ settings: { maxSnapshotMb: 1 } });
    const bytes = new Uint8Array(1024 * 1024 + 10).fill(7);
    const declaredSmall = await server.request("/api/blobs/uploads", json({ sha256: sha256(bytes), size: 10 }));
    const answer = (await declaredSmall.json()) as { exists: false; url: string };
    const put = await server.fetch(`http://querycast.test${answer.url}`, { method: "PUT", body: bytes as BodyInit });
    expect(put.ok).toBe(false);
    expect(await server.blobs.list()).toEqual([]);
  });

  it("rejects a malformed request", async () => {
    const server = await start();
    expect((await server.request("/api/blobs/uploads", json({ sha256: "nope", size: 1 }))).status).toBe(400);
    expect((await server.request("/api/blobs/uploads", json({ sha256: "a".repeat(64), size: 0 }))).status).toBe(400);
    expect((await server.request("/api/blobs/uploads", json({ sha256: "a".repeat(64), size: -1 }))).status).toBe(400);
    expect((await server.request("/api/blobs/uploads", { method: "POST", body: "not json" })).status).toBe(400);
  });

  it("signs absolute URLs when a public base URL is set", async () => {
    const server = await start({ settings: { baseUrl: "https://studio.example.com" } });
    const { body } = await requestUpload(server, new TextEncoder().encode("x"));
    if (body.exists) throw new Error("expected an upload URL");
    expect(body.url.startsWith("https://studio.example.com/blobs/")).toBe(true);
  });
});

describe("report files over the blob store", () => {
  it("serves a file through a signed download URL, never through the API", async () => {
    const server = await start();
    const report = await server.reports.create(createEmptyReport());
    await server.files.put(report.id, "ds_1", new File(["x,y\n1,2\n"], "data.csv", { type: "text/csv" }));

    const meta = await server.request(`/api/reports/${report.id}/files/ds_1`);
    expect(meta.headers.get("content-type")).toContain("json");
    const body = (await meta.json()) as { name: string; type: string; sha256: string; download: { url: string } };
    expect(body).toMatchObject({ name: "data.csv", type: "text/csv", sha256: sha256(new TextEncoder().encode("x,y\n1,2\n")) });
    expect(body.download.url).toContain("/blobs/");
  });

  it("stores two reports' identical files as one blob and keeps the blob while either report uses it", async () => {
    const server = await start();
    const a = await server.reports.create(createEmptyReport());
    const b = await server.reports.create({ ...createEmptyReport(), id: "other" });
    const csv = () => new File(["same,data\n1,2\n"], "same.csv", { type: "text/csv" });
    await server.files.put(a.id, "ds_1", csv());
    await server.files.put(b.id, "ds_9", csv());
    expect(await server.blobs.list()).toHaveLength(1);
    expect(await (await server.files.get(b.id, "ds_9"))!.text()).toBe("same,data\n1,2\n");
  });

  it("refuses to register a file whose bytes were never uploaded", async () => {
    const server = await start();
    const report = await server.reports.create(createEmptyReport());
    const res = await server.request(
      `/api/reports/${report.id}/files/ds_1`,
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ sha256: "c".repeat(64), name: "x.csv", type: "text/csv" }) },
    );
    expect(res.status).toBe(409);
    expect(await server.files.get(report.id, "ds_1")).toBeNull();
  });

  it("copies a duplicated report's files without copying bytes", async () => {
    const server = await start();
    const report = await server.reports.create({ ...createEmptyReport(), dataSources: [{ id: "ds_1", name: "Sales", kind: "csv", fileName: "sales.csv", fields: [] }] });
    await server.files.put(report.id, "ds_1", new File(["1,2\n"], "a.csv", { type: "text/csv" }));
    const copy = await server.reports.duplicate(report.id);
    expect(await (await server.files.get(copy!.id, "ds_1"))!.text()).toBe("1,2\n");
    expect(await server.blobs.list()).toHaveLength(1);
  });
});

describe("GET /api/blobs/:sha256", () => {
  it("signs a download URL for a stored blob and 404s for one that is not stored", async () => {
    const server = await start();
    const report = await server.reports.create(createEmptyReport());
    const bytes = new TextEncoder().encode("snapshot bytes");
    await server.files.put(report.id, "ds_1", new File([bytes], "s.parquet", { type: "application/vnd.apache.parquet" }));
    const found = await server.request(`/api/blobs/${sha256(bytes)}`);
    expect(found.status).toBe(200);
    const body = (await found.json()) as { url: string; size: number };
    expect(body.size).toBe(bytes.byteLength);
    expect((await server.fetch(`http://querycast.test${body.url}`)).status).toBe(200);
    expect((await server.request(`/api/blobs/${"d".repeat(64)}`)).status).toBe(404);
    expect((await server.request("/api/blobs/not-a-hash")).status).toBe(400);
  });
});

describe("reading a file by its content hash (FileRepository.getByHash)", () => {
  it("returns the bytes a reference names even after another tab registered newer bytes under the same file id", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("Two tabs"));
    const older = new File(["PAR1-older"], "ds_1.parquet", { type: "application/vnd.apache.parquet" });
    const newer = new File(["PAR1-newer"], "ds_1.parquet", { type: "application/vnd.apache.parquet" });
    await server.files.put(created.id, "ds_1", older);
    await server.files.put(created.id, "ds_1", newer); // the other tab's re-attach
    const olderHash = sha256(new Uint8Array(await older.arrayBuffer()));

    expect(await (await server.files.get(created.id, "ds_1"))!.text()).toBe("PAR1-newer");
    const byHash = await server.files.getByHash!(olderHash, "ds_1.parquet", "application/vnd.apache.parquet");
    expect(await byHash!.text()).toBe("PAR1-older");
    expect(byHash!.name).toBe("ds_1.parquet");
    expect(byHash!.type).toBe("application/vnd.apache.parquet");
    expect(await server.files.getByHash!("0".repeat(64), "x.parquet", "application/vnd.apache.parquet")).toBeNull();
  });
});

describe("with accounts", () => {
  it("asks for sign-in to get a signed URL, but the signed URL itself needs no cookie", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const bytes = new TextEncoder().encode("behind sign-in");
    expect((await requestUpload(server, bytes)).res.status).toBe(401);

    const { cookie } = await server.signIn("ada@example.com");
    const asked = await server.request("/api/blobs/uploads", { ...json({ sha256: sha256(bytes), size: bytes.byteLength }), headers: { "content-type": "application/json", cookie } });
    const answer = (await asked.json()) as { url: string };
    // No cookie on the PUT: the signature is the authorisation.
    expect((await server.request(answer.url, { method: "PUT", body: bytes as BodyInit })).status).toBe(204);
    expect(await server.blobs.list()).toHaveLength(1);
  });
});
