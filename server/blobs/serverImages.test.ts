import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { fileToDataUrl } from "../../src/document/images";
import { isDecoration } from "../../src/document/selectors";
import { parseReport } from "../../src/document/serialize";
import type { DecorationWidget, Report } from "../../src/document/types";
import { serializeReportForExport } from "../../src/persistence/fileIO";
import { hasEmbeddedImages, importReportWithImages, migrateReportImages } from "../../src/persistence/reportImages";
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

function makeBytes(size: number, seed: number) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 37 + seed * 13) & 0xff;
  return bytes;
}

function imageWidgets(report: Report): DecorationWidget[] {
  return report.pages
    .flatMap((page) => page.widgets)
    .filter((w): w is DecorationWidget => isDecoration(w) && w.kind === "image");
}

describe("images on the server", () => {
  it("stores image files in the blob store as kind 'image', serves them through signed URLs, and preserves File.type", async () => {
    const server = await start();
    const report = await server.reports.create(createEmptyReport("Gallery"));
    const fixtures = [
      { id: "img_png", name: "logo.png", type: "image/png", bytes: makeBytes(256, 1) },
      { id: "img_jpg", name: "photo.jpg", type: "image/jpeg", bytes: makeBytes(300, 2) },
      { id: "img_webp", name: "banner.webp", type: "image/webp", bytes: makeBytes(200, 3) },
      { id: "img_gif", name: "badge.gif", type: "image/gif", bytes: makeBytes(128, 4) },
    ];

    for (const f of fixtures) {
      await server.files.put(report.id, f.id, new File([f.bytes], f.name, { type: f.type }));

      const metaRes = await server.request(`/api/reports/${report.id}/files/${f.id}`);
      expect(metaRes.status).toBe(200);
      expect(metaRes.headers.get("content-type")).toContain("json");
      const meta = (await metaRes.json()) as { name: string; type: string; sha256: string; download: { url: string; method: string } };
      expect(meta).toMatchObject({ name: f.name, type: f.type, sha256: sha256(f.bytes) });
      expect(meta.download.method).toBe("GET");
      expect(meta.download.url).toMatch(/^\/blobs\/.+\?.*sig=/);

      const loaded = await server.files.get(report.id, f.id);
      expect(loaded).not.toBeNull();
      expect(loaded!.name).toBe(f.name);
      expect(loaded!.type).toBe(f.type);
      expect(new Uint8Array(await loaded!.arrayBuffer())).toEqual(f.bytes);
    }

    expect(await server.blobs.list()).toHaveLength(fixtures.length);
    const blobRows = await server.database.db.selectFrom("blobs").select(["sha256", "kind"]).execute();
    expect(blobRows).toHaveLength(fixtures.length);
    expect(blobRows.every((row) => row.kind === "image")).toBe(true);
  });

  it("stores identical images once across reports and within a report, and keeps the blob while any report uses it", async () => {
    const server = await start();
    const first = await server.reports.create(createEmptyReport("First"));
    const second = await server.reports.create({ ...createEmptyReport("Second"), id: "rep_second" });
    const bytes = makeBytes(1024, 9);
    const imageFile = (name: string) => new File([bytes], name, { type: "image/png" });

    await server.files.put(first.id, "img_a", imageFile("img_a.png"));
    await server.files.put(first.id, "img_b", imageFile("img_b.png"));
    await server.files.put(second.id, "img_c", imageFile("img_c.png"));

    expect(await server.blobs.list()).toHaveLength(1);
    const blobRows = await server.database.db.selectFrom("blobs").select(["sha256", "kind"]).execute();
    expect(blobRows).toEqual([{ sha256: sha256(bytes), kind: "image" }]);

    // Deleting the first report removes its file rows while the second report's image stays readable.
    await server.reports.delete(first.id);
    expect(await server.files.get(first.id, "img_a")).toBeNull();
    const remaining = await server.files.get(second.id, "img_c");
    expect(remaining?.type).toBe("image/png");
    expect(new Uint8Array(await remaining!.arrayBuffer())).toEqual(bytes);
  });

  it("shares blobs when duplicating a report with images and keeps the copy working if the original is deleted", async () => {
    const server = await start();
    const report = createEmptyReport("Original");
    report.pages[0]!.widgets.push({ id: "w_1", kind: "image", layout: { x: 0, y: 0, w: 4, h: 3 }, image: { fileId: "img_logo", fit: "fit", alt: "Logo" } });
    const original = await server.reports.create(report);
    const bytes = makeBytes(512, 11);
    await server.files.put(original.id, "img_logo", new File([bytes], "img_logo.webp", { type: "image/webp" }));

    const copy = await server.reports.duplicate(original.id);
    expect(copy).not.toBeNull();
    expect(await server.blobs.list()).toHaveLength(1);

    await server.reports.delete(original.id);
    const copyImg = await server.files.get(copy!.id, "img_logo");
    expect(copyImg?.name).toBe("img_logo.webp");
    expect(copyImg?.type).toBe("image/webp");
    expect(new Uint8Array(await copyImg!.arrayBuffer())).toEqual(bytes);
  });

  it("round-trips import, migration, and export through the server's blob store with deduplication and preserved File.type", async () => {
    const server = await start();
    const pngBytes = makeBytes(1024, 3);
    const jpgBytes = makeBytes(768, 5);
    const pngUrl = await fileToDataUrl(new File([pngBytes], "a.png", { type: "image/png" }));
    const jpgUrl = await fileToDataUrl(new File([jpgBytes], "b.jpg", { type: "image/jpeg" }));

    const embedded = createEmptyReport("Portable server report");
    embedded.pages[0]!.widgets.push(
      { id: "w_1", kind: "image", layout: { x: 0, y: 0, w: 4, h: 3 }, image: { src: pngUrl, fit: "fit", alt: "Logo" } },
      { id: "w_2", kind: "image", layout: { x: 4, y: 0, w: 6, h: 4 }, image: { src: jpgUrl, fit: "fill", alt: "Hero" } },
    );

    // Import detaches images into the blob store so stored report JSON carries only fileIds.
    const imported = await importReportWithImages(embedded, { reports: server.reports, files: server.files });
    expect(hasEmbeddedImages(imported.report)).toBe(false);
    const storedRow = await server.database.db.selectFrom("reports").select("json").where("id", "=", imported.id).executeTakeFirst();
    expect(storedRow!.json).not.toContain("data:image/");
    expect(await server.blobs.list()).toHaveLength(2);

    // Export reads images back through signed URLs (preserving File.type) and inlines them byte-identically.
    const exportedJson = await serializeReportForExport(imported.report, (fileId) => server.files.get(imported.id, fileId));
    expect(exportedJson).not.toContain('"fileId"');
    const parsed = parseReport(exportedJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const exportedWidgets = imageWidgets(parsed.report);
    expect(exportedWidgets.map((w) => w.image?.src)).toEqual([pngUrl, jpgUrl]);

    // Importing the same exported report again creates a second report but stores no extra blobs.
    const secondImport = await importReportWithImages(parsed.report, { reports: server.reports, files: server.files });
    expect(secondImport.id).not.toBe(imported.id);
    expect(await server.blobs.list()).toHaveLength(2);

    // A legacy report saved with inline images migrates into the same deduped blobs on open.
    const legacy = await server.reports.create({ ...embedded, id: "rep_legacy" });
    const migrated = await migrateReportImages(legacy, { reports: server.reports, files: server.files });
    expect(hasEmbeddedImages(migrated.report)).toBe(false);
    expect(migrated.rev).toBe(2);
    expect(await server.blobs.list()).toHaveLength(2);
  });

  it("requires sign-in to ask for an image's signed download URL, while the signed URL itself works without a cookie", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const { cookie } = await server.signIn("ada@example.com");

    const bytes = makeBytes(128, 7);
    const hash = sha256(bytes);
    const created = await server.request("/api/reports", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify(createEmptyReport("Protected")),
    });
    expect(created.status).toBe(201);
    const report = (await created.json()) as { id: string };

    expect((await server.request(`/api/reports/${report.id}/files/img_1`)).status).toBe(401);

    const asked = await server.request("/api/blobs/uploads", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ sha256: hash, size: bytes.byteLength }),
    });
    expect(asked.status).toBe(200);
    const upload = (await asked.json()) as { exists: false; url: string };
    expect((await server.request(upload.url, { method: "PUT", body: bytes as BodyInit })).status).toBe(204);

    const reg = await server.request(`/api/reports/${report.id}/files/img_1`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ sha256: hash, name: "img_1.png", type: "image/png" }),
    });
    expect(reg.status).toBe(204);

    const meta = await server.request(`/api/reports/${report.id}/files/img_1`, { headers: { cookie } });
    expect(meta.status).toBe(200);
    const body = (await meta.json()) as { type: string; download: { url: string } };
    expect(body.type).toBe("image/png");
    // Downloading from the signed URL needs no cookie.
    const downloaded = await server.request(body.download.url);
    expect(downloaded.status).toBe(200);
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(bytes);
  });
});
