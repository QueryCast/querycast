import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import { fileToDataUrl, IMAGE_MAX_BYTES } from "../document/images";
import { isDecoration } from "../document/selectors";
import { parseReport, serializeReport } from "../document/serialize";
import type { DataSource, DecorationWidget, Report } from "../document/types";
import { serializeReportForExport } from "./fileIO";
import { createMemoryRepositories } from "../test/memoryRepositories";
import {
  detachEmbeddedImages,
  hasEmbeddedImages,
  importReportWithImages,
  inlineReportImages,
  migrateReportImages,
} from "./reportImages";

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

describe("images in the file store", () => {
  it("keeps the saved report document under 50 KB with five 500 KB images", async () => {
    const { reportStore, files, reports } = createMemoryRepositories();
    const report = createEmptyReport("Five large images");
    const originals: Uint8Array[] = [];

    for (let i = 0; i < 5; i++) {
      const bytes = makeBytes(IMAGE_MAX_BYTES, i + 1);
      originals.push(bytes);
      const src = await fileToDataUrl(new File([bytes], `img-${i}.png`, { type: "image/png" }));
      report.pages[0]!.widgets.push({
        id: `w_img_${i}`,
        kind: "image",
        layout: { x: i * 4, y: 0, w: 4, h: 4 },
        image: { src, fit: "fit", alt: `Image ${i}` },
      });
    }

    const stored = await importReportWithImages(report, { reports, files });
    const record = await reportStore.get(stored.id);
    expect(record).toBeTruthy();
    expect(record!.json.length).toBeLessThan(50 * 1024);
    expect(hasEmbeddedImages(stored.report)).toBe(false);

    const widgets = imageWidgets(stored.report);
    expect(widgets).toHaveLength(5);
    for (let i = 0; i < 5; i++) {
      const fileId = widgets[i]!.image?.fileId;
      expect(fileId).toBeTruthy();
      const storedFile = await files.get(stored.id, fileId!);
      expect(storedFile?.type).toBe("image/png");
      expect(Buffer.compare(new Uint8Array(await storedFile!.arrayBuffer()), originals[i]!)).toBe(0);
    }
  });

  it("migrates embedded images into the file store when opened, and is idempotent on re-open", async () => {
    const { reportStore, files, reports } = createMemoryRepositories();
    const pngBytes = makeBytes(4096, 7);
    const webpBytes = makeBytes(2048, 19);
    const pngUrl = await fileToDataUrl(new File([pngBytes], "a.png", { type: "image/png" }));
    const webpUrl = await fileToDataUrl(new File([webpBytes], "b.webp", { type: "image/webp" }));

    const legacyReport = createEmptyReport("Legacy embedded report");
    legacyReport.pages[0]!.widgets.push(
      { id: "w1", kind: "image", layout: { x: 0, y: 0, w: 4, h: 3 }, image: { src: pngUrl, fit: "fit", alt: "Logo" } },
      { id: "w2", kind: "image", layout: { x: 4, y: 0, w: 6, h: 4 }, image: { src: webpUrl, fit: "fill", alt: "Hero" } },
      { id: "w3", kind: "image", layout: { x: 10, y: 0, w: 4, h: 3 } },
    );

    const created = await reports.create(legacyReport);
    expect(hasEmbeddedImages(created.report)).toBe(true);

    const migrated = await migrateReportImages(created, { reports, files });
    expect(hasEmbeddedImages(migrated.report)).toBe(false);
    expect(migrated.rev).toBe(2);

    const widgets = imageWidgets(migrated.report);
    expect(widgets).toHaveLength(3);
    expect(widgets[0]!.image).toMatchObject({ fit: "fit", alt: "Logo" });
    expect(widgets[0]!.image!.fileId).toBeTruthy();
    expect(widgets[0]!.image!.src).toBeUndefined();
    expect(widgets[1]!.image).toMatchObject({ fit: "fill", alt: "Hero" });
    expect(widgets[1]!.image!.fileId).toBeTruthy();
    expect(widgets[2]!.image).toBeUndefined();

    const storedRecord = await reportStore.get(created.id);
    expect(storedRecord!.json).not.toContain("data:image/");
    expect(new Uint8Array(await (await files.get(created.id, widgets[0]!.image!.fileId!))!.arrayBuffer())).toStrictEqual(pngBytes);
    expect(new Uint8Array(await (await files.get(created.id, widgets[1]!.image!.fileId!))!.arrayBuffer())).toStrictEqual(webpBytes);

    const reopened = await migrateReportImages(migrated, { reports, files });
    expect(reopened).toStrictEqual(migrated);
    expect((await reports.get(created.id))?.rev).toBe(2);
  });

  it("inlines images on export and round-trips export -> import byte-identically", async () => {
    const { files, reports } = createMemoryRepositories();
    const payloads = [
      { bytes: makeBytes(1024, 1), type: "image/png" as const, fit: "fit" as const, alt: "First" },
      { bytes: makeBytes(1025, 2), type: "image/jpeg" as const, fit: "fill" as const, alt: "Second" },
      { bytes: makeBytes(1026, 3), type: "image/webp" as const, fit: "stretch" as const, alt: "Third" },
      { bytes: makeBytes(512, 4), type: "image/gif" as const, fit: "fit" as const, alt: "" },
    ];

    const report = createEmptyReport("Portable");
    const stored = await reports.create(report);
    for (let i = 0; i < payloads.length; i++) {
      const p = payloads[i]!;
      const fileId = `img_orig_${i}`;
      await files.put(stored.id, fileId, new File([p.bytes], `${fileId}.bin`, { type: p.type }));
      stored.report.pages[0]!.widgets.push({
        id: `w_${i}`,
        kind: "image",
        layout: { x: i * 4, y: 0, w: 4, h: 3 },
        image: { fileId, fit: p.fit, alt: p.alt },
      });
    }
    stored.report.pages[0]!.widgets.push({
      id: "w_dup",
      kind: "image",
      layout: { x: 0, y: 4, w: 4, h: 3 },
      image: { fileId: "img_orig_0", fit: "fill", alt: "Duplicate" },
    });

    const exportedJson = await serializeReportForExport(stored.report, (fileId) => files.get(stored.id, fileId));
    expect(exportedJson).not.toContain('"fileId"');
    expect(exportedJson).toContain("data:image/png;base64,");
    expect(exportedJson).toContain("data:image/jpeg;base64,");
    expect(exportedJson).toContain("data:image/webp;base64,");
    expect(exportedJson).toContain("data:image/gif;base64,");

    const dest = createMemoryRepositories();
    const parsed = parseReport(exportedJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const imported = await importReportWithImages(parsed.report, { reports: dest.reports, files: dest.files });
    expect(hasEmbeddedImages(imported.report)).toBe(false);
    expect(await dest.files.list(imported.id)).toHaveLength(payloads.length);

    const importedWidgets = imageWidgets(imported.report);
    for (let i = 0; i < payloads.length; i++) {
      const file = await dest.files.get(imported.id, importedWidgets[i]!.image!.fileId!);
      expect(file?.type).toBe(payloads[i]!.type);
      expect(new Uint8Array(await file!.arrayBuffer())).toStrictEqual(payloads[i]!.bytes);
    }

    const reExportedJson = await serializeReportForExport(imported.report, (fileId) => dest.files.get(imported.id, fileId));
    expect(reExportedJson).toBe(exportedJson);
  });

  it("drops a snapshot the server lacks from an imported report, so the source asks for its file", async () => {
    const { files, reports } = createMemoryRepositories();
    const report = createEmptyReport("From elsewhere");
    const source = (id: string, hash: string): DataSource => ({ id, name: id, kind: "csv", fileName: `${id}.csv`, fields: [], snapshot: { hash, rowCount: 1, createdAt: "2026-01-01T00:00:00Z" } });
    report.dataSources.push(source("here", "a".repeat(64)), source("elsewhere", "b".repeat(64)));
    const imported = await importReportWithImages(report, { reports, files: { ...files, has: async (hash) => hash.startsWith("a") } });
    expect(imported.report.dataSources.map((ds) => ds.snapshot?.hash)).toEqual(["a".repeat(64), undefined]);
  });

  it("keeps images independent when importing a report whose id is already in the library", async () => {
    const { files, reports } = createMemoryRepositories();
    const bytesA = makeBytes(64, 10);
    const bytesB = makeBytes(64, 20);
    const urlA = await fileToDataUrl(new File([bytesA], "a.png", { type: "image/png" }));
    const urlB = await fileToDataUrl(new File([bytesB], "b.png", { type: "image/png" }));

    const base = createEmptyReport("Shared ID");
    base.dataSources.push({ id: "ds_1", name: "Sales", kind: "csv", fileName: "sales.csv", fields: [] });
    base.pages[0]!.widgets.push({
      id: "w1",
      kind: "image",
      layout: { x: 0, y: 0, w: 4, h: 3 },
      image: { src: urlA, fit: "fit", alt: "A" },
    });

    const first = await importReportWithImages(base, { reports, files });

    const secondSource: Report = {
      ...base,
      pages: [
        {
          ...base.pages[0]!,
          widgets: [
            { id: "w1", kind: "image", layout: { x: 0, y: 0, w: 4, h: 3 }, image: { src: urlB, fit: "fit", alt: "B" } },
          ],
        },
      ],
    };
    const second = await importReportWithImages(secondSource, { reports, files });

    expect(second.id).not.toBe(first.id);
    const firstFileId = imageWidgets(first.report)[0]!.image!.fileId!;
    const secondFileId = imageWidgets(second.report)[0]!.image!.fileId!;
    expect(new Uint8Array(await (await files.get(first.id, firstFileId))!.arrayBuffer())).toStrictEqual(bytesA);
    expect(new Uint8Array(await (await files.get(second.id, secondFileId))!.arrayBuffer())).toStrictEqual(bytesB);
  });

  it("leaves reports with no embedded images untouched in detachEmbeddedImages and missing files intact in inlineReportImages", async () => {
    const clean = createEmptyReport("No images");
    clean.pages[0]!.widgets.push({
      id: "w1",
      kind: "image",
      layout: { x: 0, y: 0, w: 4, h: 3 },
      image: { fileId: "img_missing", fit: "fit", alt: "Missing" },
    });

    const detached = detachEmbeddedImages(clean);
    expect(detached.images).toEqual([]);
    expect(detached.report).toBe(clean);

    const inlined = await inlineReportImages(clean, async () => null);
    expect(serializeReport(inlined)).toBe(serializeReport(clean));
  });
});
