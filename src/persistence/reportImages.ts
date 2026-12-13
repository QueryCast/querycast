import { newId } from "../document/ids";
import { importedReportId } from "../document/uuid";
import { dataUrlToFile, fileToDataUrl, referencedFileIds } from "../document/images";
import { isDecoration } from "../document/selectors";
import type { DecorationWidget, Report } from "../document/types";
import type { FileRepository, ReportRepository, StoredReport } from "./repositories";

export type ExtractedImage = { fileId: string; file: File };

export function hasEmbeddedImages(report: Report): boolean {
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (isDecoration(widget) && widget.kind === "image" && widget.image?.src !== undefined) {
        return true;
      }
    }
  }
  return false;
}

export function detachEmbeddedImages(report: Report): { report: Report; images: ExtractedImage[] } {
  if (!hasEmbeddedImages(report)) return { report, images: [] };
  const bySrc = new Map<string, string>();
  const images: ExtractedImage[] = [];

  const pages = report.pages.map((page) => {
    let changed = false;
    const widgets = page.widgets.map((widget) => {
      if (!isDecoration(widget) || widget.kind !== "image" || !widget.image?.src) return widget;
      changed = true;
      const { src, fit, alt } = widget.image;
      let fileId = bySrc.get(src);
      if (!fileId) {
        fileId = newId("img");
        bySrc.set(src, fileId);
        images.push({ fileId, file: dataUrlToFile(src, fileId) });
      }
      const next: DecorationWidget = { ...widget, image: { fileId, fit, alt } };
      return next;
    });
    return changed ? { ...page, widgets } : page;
  });

  return { report: { ...report, pages }, images };
}

export async function inlineReportImages(
  report: Report,
  readFile: (fileId: string) => Promise<File | null>,
): Promise<Report> {
  const fileIds = new Set<string>();
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (isDecoration(widget) && widget.kind === "image" && widget.image?.fileId) {
        fileIds.add(widget.image.fileId);
      }
    }
  }
  if (fileIds.size === 0) return report;

  const dataUrls = new Map<string, string>();
  await Promise.all(
    [...fileIds].map(async (fileId) => {
      const file = await readFile(fileId);
      if (file) dataUrls.set(fileId, await fileToDataUrl(file));
    }),
  );
  if (dataUrls.size === 0) return report;

  const pages = report.pages.map((page) => {
    let changed = false;
    const widgets = page.widgets.map((widget) => {
      if (!isDecoration(widget) || widget.kind !== "image" || !widget.image?.fileId) return widget;
      const src = dataUrls.get(widget.image.fileId);
      if (!src) return widget;
      changed = true;
      const next: DecorationWidget = {
        ...widget,
        image: { src, fit: widget.image.fit, alt: widget.image.alt },
      };
      return next;
    });
    return changed ? { ...page, widgets } : page;
  });

  return { ...report, pages };
}

export async function migrateReportImages(
  stored: StoredReport,
  deps: { reports: ReportRepository; files: FileRepository },
): Promise<StoredReport> {
  if (!hasEmbeddedImages(stored.report)) return stored;
  const { report: detached, images } = detachEmbeddedImages(stored.report);
  // Write the files before replacing the report JSON so an interruption never loses image bytes.
  await Promise.all(images.map(({ fileId, file }) => deps.files.put(stored.id, fileId, file)));
  const saved = await deps.reports.save(stored.id, detached, stored.rev);
  if (saved.ok) return { ...saved.summary, report: detached };
  if (saved.reason === "conflict") {
    const latest = await deps.reports.get(stored.id);
    if (latest) return latest;
  }
  return { ...stored, report: detached };
}

export async function importReportWithImages(
  report: Report,
  deps: { reports: ReportRepository; files: FileRepository },
): Promise<StoredReport> {
  const { report: detached, images } = detachEmbeddedImages(report);
  const stored = await deps.reports.create({ ...detached, id: importedReportId(detached.id) });
  const extractedIds = new Set(images.map((img) => img.fileId));

  if (stored.id !== report.id) {
    const referenced = referencedFileIds(detached);
    try {
      for (const fileId of await deps.files.list(report.id)) {
        if (!referenced.has(fileId) || extractedIds.has(fileId)) continue;
        const existing = await deps.files.get(report.id, fileId);
        if (existing) await deps.files.put(stored.id, fileId, existing);
      }
    } catch {
      // Copying cached CSVs is best effort: missing files just fall back to the re-attach prompt.
    }
  }

  await Promise.all(images.map(({ fileId, file }) => deps.files.put(stored.id, fileId, file)));
  return stored;
}
