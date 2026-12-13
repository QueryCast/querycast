/**
 * Requests are plain GETs (no credentials, no custom headers) so there is no CORS preflight. A private or unpublished
 * sheet redirects to a sign-in page, which a browser reports as an opaque TypeError.
 */
import type { SheetRef } from "../document/types";
import { fetchPrivateSheetCsv } from "./googleDrive";
import { BAD_TAB_OR_RANGE_MESSAGE, GoogleAuthError, OFFLINE_MESSAGE, SheetError } from "./sheetErrors";

export type { SheetRef };
export { SheetError };

const SHEETS_ORIGIN = "https://docs.google.com";

const NOT_SHARED_HINT =
  'Google did not let QueryCast read this sheet. In Google Sheets choose Share > "Anyone with the link" (Viewer), or File > Share > Publish to the web, then paste the URL again.';

export function parseSheetUrl(input: string): SheetRef {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new SheetError("That is not a URL. Paste the link to a Google Sheet.");
  }
  const match =
    url.hostname === "docs.google.com"
      ? /^\/spreadsheets\/(?:u\/\d+\/)?d\/(?:e\/(2PACX-[\w-]+)|([\w-]+))(?:\/|$)/.exec(url.pathname)
      : null;
  if (!match) throw new SheetError("That is not a Google Sheets link (docs.google.com/spreadsheets/d/...).");

  // The tab you are looking at is in the fragment; query parameters are the fallback (pub links).
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
  const gid = (hash.get("gid") ?? url.searchParams.get("gid") ?? "").trim();
  const range = (hash.get("range") ?? url.searchParams.get("range") ?? "").trim();
  const ref: SheetRef = match[1] ? { id: match[1], published: true } : { id: match[2]!, published: false };
  if (/^\d+$/.test(gid)) ref.gid = gid;
  if (range) ref.range = range;
  return ref;
}

type Candidate = { url: string; gviz?: boolean };

function endpoint(path: string, params: [string, string | undefined][]): string {
  const query = params
    .filter((p): p is [string, string] => p[1] !== undefined)
    .map(([k, v]) => `${k}=${k === "tqx" ? v : encodeURIComponent(v)}`)
    .join("&");
  return `${SHEETS_ORIGIN}/spreadsheets/${path}?${query}`;
}

function candidates(ref: SheetRef): Candidate[] {
  const pub = (path: string): Candidate => ({
    url: endpoint(path, [
      ["output", "csv"],
      ["gid", ref.gid],
      ["single", ref.gid ? "true" : undefined], // do not invent a gid: it breaks sheets that published a single other tab
      ["range", ref.range],
    ]),
  });
  const id = encodeURIComponent(ref.id);
  if (ref.published) return [pub(`d/e/${id}/pub`)];
  return [
    {
      url: endpoint(`d/${id}/export`, [
        ["format", "csv"],
        ["gid", ref.gid],
        ["range", ref.range],
      ]),
    },
    {
      gviz: true,
      url: endpoint(`d/${id}/gviz/tq`, [
        ["tqx", "out:csv"],
        ["headers", "1"],
        ["gid", ref.gid],
        ["range", ref.range],
      ]),
    },
    pub(`d/${id}/pub`),
  ];
}

export type FetchSheetOptions = {
  fetchImpl?: typeof fetch;
  /** For private sheets. */
  accessToken?: string;
};

const defaultFetch: typeof fetch = (...args) => fetch(...args);

export async function fetchSheetCsv(
  ref: SheetRef,
  opts?: typeof fetch | FetchSheetOptions,
): Promise<string> {
  const { fetchImpl = defaultFetch, accessToken } =
    typeof opts === "function" ? { fetchImpl: opts } : (opts ?? {});

  if (ref.private) {
    if (!accessToken) {
      throw new GoogleAuthError("sign-in-required", "Sign in with Google to refresh this sheet.");
    }
    return fetchPrivateSheetCsv(ref, accessToken, fetchImpl);
  }

  for (const candidate of candidates(ref)) {
    let res: Response;
    try {
      res = await fetchImpl(candidate.url, { credentials: "omit", cache: "no-store" });
    } catch {
      continue; // blocked (sign-in redirect, CORS) or offline: try the next endpoint
    }
    if (res.status === 404 || res.status === 410) throw new SheetError("Sheet not found. It may have been deleted, or the link is wrong.");
    if (res.status === 400) throw new SheetError(BAD_TAB_OR_RANGE_MESSAGE);
    if (!res.ok) continue;
    if (!(res.headers.get("content-type") ?? "").includes("text/csv")) continue;
    const text = await res.text();
    if (!candidate.gviz) return text;
    if (/^\s*(\)\]\}'|\{\s*"version")/.test(text)) throw new SheetError(BAD_TAB_OR_RANGE_MESSAGE);
    return dropEmptyTrailingColumns(text);
  }
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  throw new SheetError(offline ? OFFLINE_MESSAGE : NOT_SHARED_HINT);
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) rows.push([...row, cell]);
  return rows;
}

const csvCell = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/** The visualization endpoint pads every row out to the grid width with empty cells; drop columns empty in every row. */
function dropEmptyTrailingColumns(text: string): string {
  const rows = parseCsv(text);
  const trailing = Math.min(
    ...rows.map((row) => {
      let n = 0;
      while (n < row.length && row[row.length - 1 - n] === "") n++;
      return n;
    }),
  );
  const keep = Math.max(1, Math.max(0, ...rows.map((row) => row.length)) - trailing);
  return rows.map((row) => `${row.slice(0, keep).map(csvCell).join(",")}\n`).join("");
}
