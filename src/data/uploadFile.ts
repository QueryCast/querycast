/** Sends a file to the server, which reads it into a data snapshot (`server/routes/sources.ts`). */
import { serverConfig } from "../app/library";
import { fileFormatOf } from "./fileFormats";
import { UNPACKED_PER_SNAPSHOT, type UploadedFile, type UploadLine } from "./sourceProfile";
import type { SourceStatus } from "./status";

const MB = 1024 * 1024;
/** Compressed side by side, since one stream uses one core. Together they are still one valid gzip file. */
const PART_BYTES = 16 * MB;

export class UploadError extends Error {
  override name = "UploadError";
}

async function gzipped(file: File): Promise<Blob> {
  const starts = Array.from({ length: Math.max(1, Math.ceil(file.size / PART_BYTES)) }, (_, i) => i * PART_BYTES);
  const parts = new Array<Blob>(starts.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < starts.length; i = next++) {
      const part = file.slice(starts[i], starts[i]! + PART_BYTES);
      parts[i] = await new Response(part.stream().pipeThrough(new CompressionStream("gzip"))).blob();
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, navigator.hardwareConcurrency || 2) }, worker));
  return new Blob(parts);
}

export async function uploadFile(
  target: { reportId: string; dataSourceId: string },
  file: File,
  opts: { sheet?: string | undefined; replaces?: boolean | undefined; onPhase: (phase: Pick<SourceStatus, "phase" | "progress">) => void },
): Promise<UploadedFile> {
  const limitMb = (serverConfig()?.maxSnapshotMb ?? Infinity) * UNPACKED_PER_SNAPSHOT;
  if (file.size > limitMb * MB) throw new UploadError(`This file is ${Math.ceil(file.size / MB)} MB, over the ${limitMb} MB this server can read.`);
  opts.onPhase({ phase: "uploading", progress: 0 });
  // Excel and Parquet files are compressed already.
  const compress = !["excel", "parquet"].includes(fileFormatOf(file).id);
  let body: Blob;
  try {
    body = compress ? await gzipped(file) : file;
  } catch {
    throw new UploadError("This file could not be read from your device. Add it again.");
  }
  const query = new URLSearchParams({ name: file.name, type: file.type, ...(opts.sheet !== undefined && { sheet: opts.sheet }), ...(opts.replaces && { replaces: "1" }), ...(compress && { gzip: "1" }) });
  const url = `/api/reports/${encodeURIComponent(target.reportId)}/sources/${encodeURIComponent(target.dataSourceId)}/upload?${query}`;
  return new Promise((resolve, reject) => {
    // `fetch` can't say how much of a request it has sent.
    const request = new XMLHttpRequest();
    let seen = 0;
    const readLines = (): UploadLine | undefined => {
      const end = request.responseText.lastIndexOf("\n");
      if (end < seen) return undefined;
      const lines = request.responseText.slice(seen, end).split("\n").filter(Boolean);
      seen = end + 1;
      return lines.length > 0 ? (JSON.parse(lines.at(-1)!) as UploadLine) : undefined;
    };
    let last: UploadLine | undefined;
    const advance = () => {
      if (request.status !== 200) return;
      last = readLines() ?? last;
      if (last && "phase" in last) opts.onPhase({ phase: last.phase, progress: undefined });
    };
    request.upload.onprogress = (event) => opts.onPhase(event.loaded < event.total ? { phase: "uploading", progress: event.loaded / event.total } : { phase: "waiting", progress: undefined });
    request.onprogress = advance;
    request.onerror = () => reject(new UploadError("The upload was interrupted. Check your connection and try again."));
    request.onload = () => {
      try {
        if (request.status !== 200) {
          const { error } = JSON.parse(request.responseText) as { error?: unknown };
          reject(new UploadError(typeof error === "string" ? error : `The server answered ${request.status}. Try again.`));
          return;
        }
        advance();
        if (last && "done" in last) resolve({ fields: last.fields, columns: last.columns, snapshot: last.snapshot });
        else reject(new UploadError(last && "error" in last ? last.error : "The server stopped before the file was read. Try again."));
      } catch {
        reject(new UploadError(`The server answered ${request.status}. Try again.`));
      }
    };
    request.open("POST", url);
    request.setRequestHeader("x-requested-with", "QueryCast");
    request.send(body);
  });
}
