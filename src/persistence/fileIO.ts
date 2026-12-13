import { parseReport, serializeReport, type ParseReportResult } from "../document/serialize";
import type { Report } from "../document/types";
import { inlineReportImages } from "./reportImages";

export const REPORT_FILE_EXTENSION = ".querycast.json";
const FALLBACK_SLUG = "untitled-report";

export function slugifyReportName(name: string): string {
  const normalized = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : FALLBACK_SLUG;
}

export function reportFileName(name: string): string {
  return `${slugifyReportName(name)}${REPORT_FILE_EXTENSION}`;
}

export async function serializeReportForExport(
  report: Report,
  readFile?: (fileId: string) => Promise<File | null>,
): Promise<string> {
  const exported = readFile ? await inlineReportImages(report, readFile) : report;
  return serializeReport(exported);
}

export function downloadBlob(blob: Blob, filename: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Revoke asynchronously so browsers that read the blob URL after click() don't abort the download.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

export async function downloadReport(
  report: Report,
  readFile?: (fileId: string) => Promise<File | null>,
): Promise<void> {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const json = await serializeReportForExport(report, readFile);
  downloadBlob(new Blob([json], { type: "application/json;charset=utf-8" }), reportFileName(report.name));
}

export async function readReportFile(file: File): Promise<ParseReportResult> {
  let text: string;
  try {
    text = await file.text();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Failed to read file: ${message}` };
  }
  return parseReport(text);
}
