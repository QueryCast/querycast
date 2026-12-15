/**
 * Reads a sheet anyone with its link can open, with no credential. Every part of the address is a checked id or a number,
 * and a redirect is followed only to Google's download hosts, so this can't be made to fetch anything else.
 */

import { columnLetters, type GridIndices } from "../../src/data/sheetValues";
import type { RefreshReason } from "../../src/data/refreshRules";
import type { GridRange } from "./google";

/** A binding's `sheet_id` when its link names no tab: the first one, or the only one published. */
export const FIRST_TAB = -1;
/** Google gives a sheet published to the web an id of its own. */
const PUBLISHED_ID = /^2PACX-/;

export class PublicSheetError extends Error {
  constructor(
    readonly reason: RefreshReason,
    readonly retryAfterSeconds?: number,
  ) {
    super(reason);
    this.name = "PublicSheetError";
  }
}

export type SheetFetch = (url: string, init: RequestInit) => Promise<Response>;
export type PublicSheetReader = (sheet: { fileId: string; range: GridRange }, options: { maxBytes: number; signal: AbortSignal }) => Promise<ReadableStream<Uint8Array>>;

const ORIGIN = "https://docs.google.com";
const MAX_REDIRECTS = 5;
/** For every sheet on this server together. One read takes up to three requests, besides redirects. */
const REQUESTS_PER_MINUTE = 120;
const MINUTE_MS = 60_000;

export function a1Of(range: GridIndices): string | undefined {
  const { startRowIndex: top, endRowIndex: bottom, startColumnIndex: left, endColumnIndex: right } = range;
  if (top === undefined && left === undefined) return undefined;
  const corner = (column: number | undefined, row: number | undefined) => `${column === undefined ? "" : columnLetters(column)}${row === undefined ? "" : row + 1}`;
  const before = (end: number | undefined) => (end === undefined ? undefined : end - 1);
  return `${corner(left, top)}:${corner(before(right), before(bottom))}`;
}

type Candidate = { url: string; gviz?: boolean };

function candidates({ fileId, range }: { fileId: string; range: GridRange }): Candidate[] {
  const gid = range.sheetId === FIRST_TAB ? undefined : String(range.sheetId);
  const a1 = a1Of(range);
  const address = (path: string, params: Record<string, string | undefined>) => {
    const url = new URL(`/spreadsheets/${path}`, ORIGIN);
    for (const [key, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(key, value);
    return url.href;
  };
  // No made-up tab: that breaks a sheet which published one other than the first.
  const pub = (path: string) => ({ url: address(path, { output: "csv", gid, single: gid && "true", range: a1 }) });
  if (PUBLISHED_ID.test(fileId)) return [pub(`d/e/${fileId}/pub`)];
  return [
    { url: address(`d/${fileId}/export`, { format: "csv", gid, range: a1 }) },
    // Still answers when the owner turned off downloading.
    { gviz: true, url: address(`d/${fileId}/gviz/tq`, { tqx: "out:csv", headers: "1", gid, range: a1 }) },
    pub(`d/${fileId}/pub`),
  ];
}

const isGoogleDownload = (url: URL) =>
  url.protocol === "https:" && url.port === "" && !url.username && !url.password && (url.hostname === "docs.google.com" || url.hostname.endsWith(".googleusercontent.com"));

export function createPublicSheetReader(fetchImpl: SheetFetch, now: () => Date): PublicSheetReader {
  let started: number[] = [];

  async function get(address: string, signal: AbortSignal): Promise<Response | null> {
    const at = now().getTime();
    started = started.filter((time) => time > at - MINUTE_MS);
    if (started.length >= REQUESTS_PER_MINUTE) throw new PublicSheetError("rate_limited", Math.ceil((started[0]! + MINUTE_MS - at) / 1000));
    started.push(at);
    let url = address;
    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      let res: Response;
      try {
        res = await fetchImpl(url, { redirect: "manual", credentials: "omit", signal });
      } catch {
        throw new PublicSheetError("unavailable");
      }
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (!location) return res;
      await res.body?.cancel().catch(() => undefined);
      const next = URL.parse(location, url);
      if (!next || !isGoogleDownload(next)) return null; // a sign-in page: the sheet isn't shared
      url = next.href;
    }
    return null;
  }

  return async (sheet, { maxBytes, signal }) => {
    let unavailable = false;
    for (const candidate of candidates(sheet)) {
      const res = await get(candidate.url, signal);
      if (!res) continue;
      const usable = res.ok && res.body && (res.headers.get("content-type") ?? "").includes("text/csv");
      if (usable && !candidate.gviz) return res.body!;
      if (usable) return new Blob([withoutEmptyColumns(await textWithin(res.body!, maxBytes))]).stream();
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 404 || res.status === 410) throw new PublicSheetError("sheet_gone");
      if (res.status === 400) throw new PublicSheetError("bad_tab");
      if (res.status === 429) throw new PublicSheetError("rate_limited", Number(res.headers.get("retry-after")) || undefined);
      if (res.status >= 500) unavailable = true;
    }
    throw new PublicSheetError(unavailable ? "unavailable" : "not_shared");
  };
}

async function textWithin(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new PublicSheetError("sheet_too_large");
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof PublicSheetError ? error : new PublicSheetError("unavailable");
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks));
  // This endpoint answers 200 for a bad tab, with its error as JSON.
  if (/^\s*(\)\]\}'|\{\s*"version")/.test(text)) throw new PublicSheetError("bad_tab");
  return text;
}

/** The records of CSV whose every cell is quoted, without their line ends. A quoted cell may hold line breaks. */
function quotedRecords(text: string): string[] {
  const records: string[] = [];
  let quoted = false;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // An escaped quote is two of them, so it leaves this as it was.
    if (code === 34) quoted = !quoted;
    else if (code === 10 && !quoted) {
      records.push(text.slice(from, text[i - 1] === "\r" ? i - 1 : i));
      from = i + 1;
    }
  }
  if (from < text.length) records.push(text.slice(from));
  return records;
}

/** The visualization endpoint pads every row out to the grid's width with empty quoted cells. */
export function withoutEmptyColumns(text: string): string {
  const empty = ',""';
  const records = quotedRecords(text);
  let shared = Infinity;
  for (const record of records) {
    let end = record.length;
    while (record.length - end < shared && record.endsWith(empty, end)) end -= empty.length;
    shared = Math.min(shared, record.length - end);
    if (shared === 0) return text;
  }
  return records.map((record) => `${record.slice(0, record.length - shared)}\n`).join("");
}
