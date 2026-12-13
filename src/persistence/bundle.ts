import { isImageFileId } from "../document/images";
import { isDecoration } from "../document/selectors";
import { sheetDataCredentials } from "../document/sheets";
import { importedReportId } from "../document/uuid";
import { parseReport, serializeReport } from "../document/serialize";
import type { DataSource, Report } from "../document/types";
import { slugifyReportName } from "./fileIO";
import { SNAPSHOT_TYPE } from "./httpRepositories";
import { detachEmbeddedImages } from "./reportImages";
import type { FileRepository, ReportRepository, StoredReport } from "./repositories";
import { sha256Hex } from "./sha256";
import { looksLikeZip, readZip, writeZip, type ZipEntry } from "./zip";

export const BUNDLE_EXTENSION = ".querycast.zip";
export const BUNDLE_FORMAT = "querycast-bundle";
const BUNDLE_VERSION = 1;

export const bundleFileName = (reportName: string) => `${slugifyReportName(reportName)}${BUNDLE_EXTENSION}`;

export const isBundleFile = (file: Pick<File, "name" | "type">): boolean =>
  /\.zip$/i.test(file.name) || file.type === "application/zip" || file.type === "application/x-zip-compressed";

type Role = "snapshot" | "image";
type ManifestFile = { fileId: string; role: Role; path: string; name: string; type: string; size: number; sha256: string };
type Manifest = { format: typeof BUNDLE_FORMAT; version: number; files: ManifestFile[] };

export type BundleFile = { fileId: string; file: File };
export type ReadBundleResult = { ok: true; report: Report; files: BundleFile[] } | { ok: false; error: string };

export type BuildBundleDeps = {
  readFile(fileId: string): Promise<File | null>;
  exportParquet(source: DataSource, cached: File | null): Promise<Uint8Array | null>;
  now?(): Date;
};

// Only CSVs and owner-credentialed private sheets travel in a bundle; viewer-credentialed private sheet rows never do.
const isBundledSource = (source: DataSource) => source.kind === "csv" || Boolean(source.sheet?.private && sheetDataCredentials(source.sheet) === "owner");

const isSnapshot = (file: File) => file.type === SNAPSHOT_TYPE;

const IMAGE_EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

function imageFileIds(report: Report): string[] {
  const ids = new Set<string>();
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (isDecoration(widget) && widget.kind === "image" && widget.image?.fileId) ids.add(widget.image.fileId);
    }
  }
  return [...ids];
}

const bytesOf = async (file: Blob) => new Uint8Array(await file.arrayBuffer());

export async function buildBundle(report: Report, deps: BuildBundleDeps): Promise<{ bytes: Uint8Array; missing: string[] }> {
  const now = deps.now ?? (() => new Date());
  const missing: string[] = [];
  const manifest: ManifestFile[] = [];
  const entries: ZipEntry[] = [];

  const dataSources: DataSource[] = [];
  for (const source of report.dataSources) {
    if (!isBundledSource(source)) {
      dataSources.push(source);
      continue;
    }
    const cached = await deps.readFile(source.id);
    const bytes = cached && isSnapshot(cached) ? await bytesOf(cached) : await deps.exportParquet(source, cached);
    if (!bytes) {
      missing.push(source.name);
      const { snapshot: _stale, ...bare } = source;
      dataSources.push(bare);
      continue;
    }
    const hash = await sha256Hex(bytes);
    // The typed snapshot is derived and stays behind: the bundle carries the data snapshot only, so no reference in it can name
    // bytes the importing server lacks (it makes its own typed snapshot on the first save).
    const snapshot =
      source.snapshot?.hash === hash
        ? { hash: source.snapshot.hash, rowCount: source.snapshot.rowCount, createdAt: source.snapshot.createdAt }
        : { hash, rowCount: source.rowCount ?? source.snapshot?.rowCount ?? 0, createdAt: now().toISOString() };
    dataSources.push({ ...source, snapshot });
    const path = `data/${source.id}.parquet`;
    manifest.push({ fileId: source.id, role: "snapshot", path, name: `${source.id}.parquet`, type: SNAPSHOT_TYPE, size: bytes.length, sha256: hash });
    entries.push({ name: path, data: bytes });
  }

  for (const fileId of imageFileIds(report)) {
    const file = await deps.readFile(fileId);
    if (!file) {
      missing.push("an image");
      continue;
    }
    const bytes = await bytesOf(file);
    const ext = IMAGE_EXTENSIONS[file.type] ?? "bin";
    const path = `images/${fileId}.${ext}`;
    manifest.push({ fileId, role: "image", path, name: file.name || `${fileId}.${ext}`, type: file.type, size: bytes.length, sha256: await sha256Hex(bytes) });
    entries.push({ name: path, data: bytes });
  }

  const encoder = new TextEncoder();
  const header: ZipEntry[] = [
    { name: "manifest.json", data: encoder.encode(JSON.stringify({ format: BUNDLE_FORMAT, version: BUNDLE_VERSION, files: manifest } satisfies Manifest, null, 2)) },
    { name: "report.json", data: encoder.encode(serializeReport({ ...report, dataSources })) },
  ];
  return { bytes: writeZip([...header, ...entries]), missing };
}

const notBundle = "This file is not a QueryCast export bundle.";

export async function readBundle(bytes: Uint8Array): Promise<ReadBundleResult> {
  if (!looksLikeZip(bytes)) return { ok: false, error: notBundle };
  let entries: ZipEntry[];
  try {
    entries = await readZip(bytes);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
  const decoder = new TextDecoder();
  const manifestBytes = byName.get("manifest.json");
  const reportBytes = byName.get("report.json");
  if (!manifestBytes || !reportBytes) return { ok: false, error: notBundle };

  let manifest: Manifest;
  try {
    manifest = JSON.parse(decoder.decode(manifestBytes)) as Manifest;
  } catch {
    return { ok: false, error: notBundle };
  }
  if (manifest?.format !== BUNDLE_FORMAT || !Array.isArray(manifest.files)) return { ok: false, error: notBundle };
  if (typeof manifest.version !== "number" || manifest.version > BUNDLE_VERSION) {
    return { ok: false, error: "This bundle was made by a newer version of QueryCast. Update the app to open it." };
  }

  const parsed = parseReport(decoder.decode(reportBytes));
  if (!parsed.ok) return { ok: false, error: parsed.error };

  const files: BundleFile[] = [];
  for (const entry of manifest.files) {
    const valid =
      entry && typeof entry.fileId === "string" && isImageFileId(entry.fileId) && typeof entry.path === "string" && typeof entry.sha256 === "string" && typeof entry.type === "string";
    if (!valid) return { ok: false, error: notBundle };
    const data = byName.get(entry.path);
    if (!data) return { ok: false, error: `The bundle is missing ${entry.path}.` };
    if ((await sha256Hex(data)) !== entry.sha256) return { ok: false, error: `${entry.path} does not match its checksum in the bundle: the file was changed or damaged.` };
    files.push({ fileId: entry.fileId, file: new File([data as BlobPart], entry.name, { type: entry.type }) });
  }
  return { ok: true, report: parsed.report, files };
}

export async function importBundle(
  bundle: { report: Report; files: BundleFile[] },
  deps: { reports: ReportRepository; files: FileRepository },
): Promise<StoredReport> {
  // A hand-edited bundle may still carry data: URL images in report.json; they become files like any imported report's.
  const { report, images } = detachEmbeddedImages(bundle.report);
  const stored = await deps.reports.create({ ...report, id: importedReportId(report.id) });
  const all = [...bundle.files, ...images];
  await Promise.all(all.map(({ fileId, file }) => deps.files.put(stored.id, fileId, file)));
  return stored;
}
