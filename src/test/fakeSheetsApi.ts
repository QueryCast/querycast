import type { FetchLike } from "../data/sheetsApi";

// In-memory Google Sheets API v4 (environment-neutral so Vitest and Bun tests share it).
export type FakeTab = { sheetId: number; title: string; values: (string | number | boolean)[][]; hidden?: boolean; kind?: "GRID" | "OBJECT" };
export type FakeFile = { tabs: FakeTab[] };

export type FakeSheetsCall = {
  method: string;
  url: URL;
  auth: string | null;
  body?: unknown;
};

export type FakeSheetsApi = {
  fetch: FetchLike;
  files: Record<string, FakeFile>;
  calls: FakeSheetsCall[];
  fail: { status: number; reason?: string } | "network" | null;
  validTokens: Set<string>;
};

type Grid = { sheetId?: number; startRowIndex?: number; endRowIndex?: number; startColumnIndex?: number; endColumnIndex?: number };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

const googleError = (status: number, statusText: string, message: string, reason?: string) =>
  json(status, { error: { code: status, message, status: statusText, ...(reason ? { details: [{ reason }] } : {}) } });

const STATUS_TEXT: Record<number, string> = { 400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 429: "RESOURCE_EXHAUSTED" };

function a1Column(index: number): string {
  let s = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function sliceValues(tab: FakeTab, grid: Grid): (string | number | boolean)[][] {
  const r0 = grid.startRowIndex ?? 0;
  const c0 = grid.startColumnIndex ?? 0;
  const rows = tab.values.slice(r0, grid.endRowIndex ?? undefined).map((row) => {
    const cells = row.slice(c0, grid.endColumnIndex ?? undefined);
    while (cells.length && (cells[cells.length - 1] === "" || cells[cells.length - 1] === undefined)) cells.pop();
    return cells;
  });
  while (rows.length && rows[rows.length - 1]!.length === 0) rows.pop();
  return rows;
}

export function createFakeSheetsApi(files: Record<string, FakeFile> = {}): FakeSheetsApi {
  const api: FakeSheetsApi = {
    files,
    calls: [],
    fail: null,
    validTokens: new Set(),
    fetch: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      api.calls.push({ method, url, auth, ...(body !== undefined ? { body } : {}) });

      if (api.fail === "network") throw new TypeError("Failed to fetch");
      if (api.fail) return googleError(api.fail.status, STATUS_TEXT[api.fail.status] ?? "INTERNAL", "Forced failure", api.fail.reason);
      if (url.origin !== "https://sheets.googleapis.com") return googleError(404, "NOT_FOUND", "Unknown host");
      const token = auth?.replace(/^Bearer /, "") ?? "";
      if (!token || (api.validTokens.size > 0 && !api.validTokens.has(token))) {
        return googleError(401, "UNAUTHENTICATED", "Request had invalid authentication credentials.");
      }

      const match = /^\/v4\/spreadsheets\/([^/:]+)(:?.*)$/.exec(url.pathname);
      const file = match ? api.files[decodeURIComponent(match[1]!)] : undefined;
      if (!match || !file) return googleError(404, "NOT_FOUND", "Requested entity was not found.");

      if (method === "GET" && match[2] === "") {
        return json(200, {
          sheets: file.tabs.map((tab, index) => ({
            properties: {
              sheetId: tab.sheetId,
              title: tab.title,
              index,
              sheetType: tab.kind ?? "GRID",
              ...(tab.hidden ? { hidden: true } : {}),
            },
          })),
        });
      }
      if (method === "POST" && match[2] === "/values:batchGetByDataFilter") {
        const request = body as { dataFilters?: { gridRange?: Grid; a1Range?: string }[]; majorDimension?: string };
        const valueRanges = [];
        for (const filter of request.dataFilters ?? []) {
          const grid = filter.gridRange;
          const tab = grid ? file.tabs.find((t) => t.sheetId === grid.sheetId && (t.kind ?? "GRID") === "GRID") : undefined;
          if (!grid || !tab) return googleError(400, "INVALID_ARGUMENT", `Invalid dataFilter: no grid with id ${grid?.sheetId}`);
          const values = sliceValues(tab, grid);
          const range = `'${tab.title}'!${a1Column(grid.startColumnIndex ?? 0)}${(grid.startRowIndex ?? 0) + 1}`;
          valueRanges.push({ valueRange: { range, majorDimension: "ROWS", ...(values.length ? { values } : {}) }, dataFilters: [filter] });
        }
        return json(200, { spreadsheetId: match[1], valueRanges });
      }
      return googleError(404, "NOT_FOUND", "Unknown method");
    },
  };
  return api;
}
