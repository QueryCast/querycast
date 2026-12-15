/**
 * The browser and the server both use this conversion, so a sheet becomes the same table wherever it is fetched. The
 * server imports this file as is: no DOM, no DuckDB, no Vite globals.
 */
import { SheetError } from "./sheetErrors";

export type SheetCell = string | number | boolean | null | undefined;

export type TextTable = { columns: string[]; rows: (string | null)[][] };

const cellText = (cell: SheetCell): string | null => {
  if (cell === null || cell === undefined) return null;
  if (typeof cell === "boolean") return cell ? "TRUE" : "FALSE";
  const text = String(cell);
  return text === "" ? null : text;
};

/**
 * Exactly as DuckDB's CSV reader names a CSV header (how sheet columns were named before the Sheets API), so saved fields
 * keep matching.
 */
function columnNames(header: readonly SheetCell[], width: number): string[] {
  const digits = String(Math.max(0, width - 1)).length;
  const seen = new Map<string, number>(); // lower-cased name -> repeats so far
  return Array.from({ length: width }, (_, i) => {
    let name = (cellText(header[i]) ?? "").replace(/^ +| +$/g, "") || `column${String(i).padStart(digits, "0")}`;
    while (seen.has(name.toLowerCase())) {
      const key = name.toLowerCase();
      const n = seen.get(key)! + 1;
      seen.set(key, n);
      name = `${name}_${n}`;
    }
    seen.set(name.toLowerCase(), 0);
    return name;
  });
}

export function sheetValuesToTable(values: readonly (readonly SheetCell[])[] | undefined): TextTable {
  const grid = values ?? [];
  let width = 0; // a loop, not Math.max(...rows): spreading a large sheet's rows overflows the call stack
  for (const row of grid) if (row.length > width) width = row.length;
  const [header = [], ...body] = grid;
  const columns = columnNames(header, width);
  const rows = body.map((row) => Array.from({ length: width }, (_, i) => cellText(row[i])));
  return { columns, rows };
}

/** Zero-based, end-exclusive, like the Sheets API `GridRange`. An absent index leaves that side open. */
export type GridIndices = {
  startRowIndex?: number;
  endRowIndex?: number;
  startColumnIndex?: number;
  endColumnIndex?: number;
};

export const BAD_RANGE_MESSAGE = "Enter a range like A1:F500, B2:H, A:F or 2:500, without the tab name.";

/** Sheets allows at most 18,278 columns (ZZZ) and 10 million cells, so these bound any real tab. */
const MAX_COLUMN = 18_278;
const MAX_ROW = 10_000_000;

type Corner = { col?: number; row?: number };

function parseCorner(text: string): Corner | null {
  const match = /^([A-Z]{0,3})(\d*)$/.exec(text);
  if (!match || (!match[1] && !match[2])) return null;
  const corner: Corner = {};
  if (match[1]) {
    corner.col = [...match[1]].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
    if (corner.col >= MAX_COLUMN) return null;
  }
  if (match[2]) {
    corner.row = Number(match[2]) - 1;
    if (corner.row < 0 || corner.row >= MAX_ROW) return null;
  }
  return corner;
}

/**
 * A range naming its tab ("Sheet1!A1:B2") is refused: a tab is always addressed by its id, so renaming it in Google never
 * breaks a source.
 */
export function parseA1Range(range: string): GridIndices {
  const text = range.trim().toUpperCase();
  if (text === "") return {};
  const parts = text.split(":");
  const corners = parts.map(parseCorner);
  if (parts.length > 2 || corners.some((corner) => corner === null)) throw new SheetError(BAD_RANGE_MESSAGE);
  const start = corners[0]!;
  const end = corners[1] ?? start;
  const valid =
    // A single cell names both its column and its row.
    (parts.length === 2 || (start.col !== undefined && start.row !== undefined)) &&
    // Columns on both corners or neither ("2:500" is whole rows).
    (start.col === undefined) === (end.col === undefined) &&
    // Rows on both corners or neither ("A:F" is whole columns), or only on the start ("B2:H" runs to the last row).
    (start.row !== undefined || end.row === undefined) &&
    (start.col !== undefined || end.row !== undefined);
  if (!valid) throw new SheetError(BAD_RANGE_MESSAGE);

  const grid: GridIndices = {};
  if (start.row !== undefined && end.row !== undefined) {
    grid.startRowIndex = Math.min(start.row, end.row);
    grid.endRowIndex = Math.max(start.row, end.row) + 1;
  } else if (start.row !== undefined) {
    grid.startRowIndex = start.row;
  }
  if (start.col !== undefined && end.col !== undefined) {
    grid.startColumnIndex = Math.min(start.col, end.col);
    grid.endColumnIndex = Math.max(start.col, end.col) + 1;
  }
  return grid;
}

export function columnLetters(index: number): string {
  let letters = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  return letters;
}

export function normalizeA1Range(range: string): string | undefined {
  parseA1Range(range);
  return range.trim().toUpperCase() || undefined;
}

const csvCell = (value: string | null): string =>
  value === null ? "" : /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

/** Read back with `header = true, all_varchar = true` it gives exactly `table`. */
export function textTableToCsv(table: TextTable): string {
  if (table.columns.length === 0) return "";
  return [table.columns, ...table.rows].map((row) => `${row.map(csvCell).join(",")}\n`).join("");
}
