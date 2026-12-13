/**
 * Tabs are read by sheet id, never by title, so renaming a tab in Google never breaks a source. The server imports this
 * as is: injected `fetch`, no DOM or Vite globals.
 */
import type { SheetRef } from "../document/types";
import {
  BAD_TAB_OR_RANGE_MESSAGE,
  GRANT_REQUIRED_MESSAGE,
  GoogleAuthError,
  OFFLINE_MESSAGE,
  SIGN_IN_EXPIRED_MESSAGE,
  SheetError,
} from "./sheetErrors";
import { parseA1Range, sheetValuesToTable, type GridIndices, type SheetCell, type TextTable } from "./sheetValues";

const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";

export type AccessToken = { accessToken: string; expiresIn: number };

/** `sheetId` is the `gid` in its URL and never changes; the title is for display only. */
export type SheetTab = { sheetId: number; title: string; hidden?: true };

export type GridRange = GridIndices & { sheetId: number };

/** Anything else never reaches a Google URL (the server checks with this too). */
export const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const FILE_ID = DRIVE_FILE_ID;

function checkFileId(fileId: string): void {
  if (!FILE_ID.test(fileId)) throw new SheetError("That is not a Google Sheets file id.");
}

/** Bun's `typeof fetch` has extra members a fake need not have. */
export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

async function googleErrorReason(res: Response): Promise<string> {
  // Kept only to choose a message: Google's error text is never shown or logged.
  return res.text().catch(() => "");
}

async function sheetsRequest<T>(url: string, accessToken: string, fetchImpl: FetchLike, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store",
    });
  } catch {
    const offline = typeof navigator !== "undefined" && navigator.onLine === false;
    throw new SheetError(offline ? OFFLINE_MESSAGE : "Could not reach Google to fetch this sheet.");
  }
  if (res.ok) return (await res.json()) as T;

  if (res.status === 401) throw new GoogleAuthError("sign-in-required", SIGN_IN_EXPIRED_MESSAGE);
  if (res.status === 400) throw new SheetError(BAD_TAB_OR_RANGE_MESSAGE);
  if (res.status === 403 || res.status === 404) {
    const reason = await googleErrorReason(res);
    if (/SERVICE_DISABLED|accessNotConfigured/.test(reason)) {
      throw new SheetError("The Google Sheets API is not enabled for this server's Google Cloud project.");
    }
    if (/RATE_LIMIT|rateLimitExceeded|RESOURCE_EXHAUSTED/.test(reason)) {
      throw new SheetError("Google is limiting requests right now. Try again in a minute.");
    }
    // Under `drive.file` Google answers both "this app was not granted the file yet" and "this account cannot see it" with
    // 403 or 404, so both go through the single-file grant; when that fails too the user sees NO_ACCESS_MESSAGE.
    throw new GoogleAuthError("grant-required", GRANT_REQUIRED_MESSAGE);
  }
  if (res.status === 429) throw new SheetError("Google is limiting requests right now. Try again in a minute.");
  throw new SheetError(`Google Sheets returned an error (${res.status}) while fetching this sheet.`);
}

type SpreadsheetMeta = {
  sheets?: { properties?: { sheetId?: number; title?: string; sheetType?: string; hidden?: boolean } }[];
};

export async function listSheetTabs(fileId: string, accessToken: string, fetchImpl: FetchLike = defaultFetch): Promise<SheetTab[]> {
  checkFileId(fileId);
  const fields = encodeURIComponent("sheets.properties(sheetId,title,sheetType,hidden)");
  const meta = await sheetsRequest<SpreadsheetMeta>(`${SHEETS_API}/${fileId}?fields=${fields}`, accessToken, fetchImpl);
  return (meta.sheets ?? []).flatMap(({ properties: p }) => {
    if (!p || typeof p.sheetId !== "number" || (p.sheetType ?? "GRID") !== "GRID") return [];
    return [{ sheetId: p.sheetId, title: p.title ?? "", ...(p.hidden ? { hidden: true as const } : {}) }];
  });
}

type BatchGetByDataFilterResponse = {
  valueRanges?: { valueRange?: { values?: SheetCell[][] } }[];
};

export async function fetchSheetValues(
  fileId: string,
  grid: GridRange,
  accessToken: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<SheetCell[][]> {
  checkFileId(fileId);
  const res = await sheetsRequest<BatchGetByDataFilterResponse>(
    `${SHEETS_API}/${fileId}/values:batchGetByDataFilter`,
    accessToken,
    fetchImpl,
    {
      dataFilters: [{ gridRange: grid }],
      majorDimension: "ROWS",
      valueRenderOption: "FORMATTED_VALUE",
    },
  );
  return res.valueRanges?.[0]?.valueRange?.values ?? [];
}

/** No `gid` reads the first tab, as for sources saved before tabs could be picked. */
export async function fetchSheetTable(
  ref: Pick<SheetRef, "id" | "gid" | "range">,
  accessToken: string,
  fetchImpl: FetchLike = defaultFetch,
): Promise<{ tab: SheetTab; table: TextTable }> {
  const indices = parseA1Range(ref.range ?? "");
  if (ref.gid !== undefined && !/^\d+$/.test(ref.gid)) throw new SheetError(BAD_TAB_OR_RANGE_MESSAGE);
  const tabs = await listSheetTabs(ref.id, accessToken, fetchImpl);
  const tab = ref.gid === undefined ? tabs[0] : tabs.find((t) => t.sheetId === Number(ref.gid));
  if (!tab) throw new SheetError(BAD_TAB_OR_RANGE_MESSAGE);
  const values = await fetchSheetValues(ref.id, { sheetId: tab.sheetId, ...indices }, accessToken, fetchImpl);
  return { tab, table: sheetValuesToTable(values) };
}
