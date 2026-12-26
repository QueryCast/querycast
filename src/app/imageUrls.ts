// Object-URL cache keyed by <reportId>/<fileId>; kept alive while the report is open so undo/redo avoids IDB flashes.
import { readCachedFile, reportSession } from "./library";

const urls = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();
let activeScope: string | null = null;
const SAFE_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function scopeFor(reportId: string): string {
  return reportSession.activeId() ?? reportId;
}

export function imageUrlKey(reportId: string, fileId: string): string {
  return `${scopeFor(reportId)}/${fileId}`;
}

export function getCachedImageUrl(reportId: string, fileId: string): string | undefined {
  return urls.get(imageUrlKey(reportId, fileId));
}

export function primeImageUrl(reportId: string, fileId: string, file: Blob): string {
  const scope = scopeFor(reportId);
  activeScope = scope;
  const key = `${scope}/${fileId}`;
  const existing = urls.get(key);
  if (existing) return existing;
  const url = URL.createObjectURL(file);
  urls.set(key, url);
  return url;
}

export function loadImageUrl(reportId: string, fileId: string): Promise<string | null> {
  const scope = scopeFor(reportId);
  activeScope = scope;
  const key = `${scope}/${fileId}`;
  const existing = urls.get(key);
  if (existing) return Promise.resolve(existing);
  const pending = inflight.get(key);
  if (pending) return pending;

  const task = readCachedFile({ id: reportId }, fileId)
    .then((file) => {
      if (!file || !SAFE_IMAGE_TYPES.has(file.type.toLowerCase())) return null;
      const already = urls.get(key);
      if (already) return already;
      const url = URL.createObjectURL(file);
      if (activeScope !== null && activeScope !== scope) {
        URL.revokeObjectURL(url);
        return null;
      }
      urls.set(key, url);
      return url;
    })
    .finally(() => {
      inflight.delete(key);
    });

  inflight.set(key, task);
  return task;
}

export function releaseImageUrlsExcept(keepReportId: string | null): void {
  activeScope = keepReportId;
  const keepPrefix = keepReportId ? `${keepReportId}/` : null;
  for (const [key, url] of urls) {
    if (!keepPrefix || !key.startsWith(keepPrefix)) {
      URL.revokeObjectURL(url);
      urls.delete(key);
    }
  }
}
