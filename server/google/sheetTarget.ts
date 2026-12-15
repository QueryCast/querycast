/**
 * The one validator for a sheet a request names: nothing a request sends reaches a Google URL unchecked. `range` is an
 * A1 range (bindings, as the source saves it) or zero-based, end-exclusive grid indices (fetch); blank means the whole
 * tab.
 */

import { DRIVE_FILE_ID as FILE_ID } from "../../src/data/sheetsApi";
import { parseA1Range } from "../../src/data/sheetValues";
import type { GridRange } from "./google";
import { FIRST_TAB } from "./publicSheet";

const MAX_INDEX = 2 ** 31 - 1;
const GRID_KEYS = ["startRowIndex", "endRowIndex", "startColumnIndex", "endColumnIndex"] as const;
const isIndex = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_INDEX;

export type SheetTarget = { fileId: string; range: GridRange };

/** A public sheet's link may name no tab. */
export function readPublicSheetTarget(body: { sheetId?: unknown }): SheetTarget | string {
  if (body.sheetId !== undefined) return readSheetTarget(body, "a1");
  const target = readSheetTarget({ ...body, sheetId: 0 }, "a1");
  return typeof target === "string" ? target : { ...target, range: { ...target.range, sheetId: FIRST_TAB } };
}

/** A string is why it is refused, a sentence for the 400. */
export function readSheetTarget(body: unknown, rangeAs: "a1" | "grid"): SheetTarget | string {
  if (!body || typeof body !== "object") return "Send a file id, sheet id and, optionally, a range";
  const { fileId, sheetId, range } = body as { fileId?: unknown; sheetId?: unknown; range?: unknown };
  if (typeof fileId !== "string" || !FILE_ID.test(fileId)) return "fileId must be a Google file id";
  if (!isIndex(sheetId)) return "sheetId must be a whole number";
  const grid: GridRange = { sheetId };
  if (range === undefined || range === null || (typeof range === "string" && !range.trim())) return { fileId, range: grid };
  if (rangeAs === "a1") {
    if (typeof range !== "string") return "range must be an A1 range";
    try {
      return { fileId, range: { ...grid, ...parseA1Range(range) } };
    } catch (error) {
      return error instanceof Error ? error.message : "range must be an A1 range";
    }
  }
  if (typeof range !== "object" || Array.isArray(range)) return "range must be grid indices";
  const given = range as Record<string, unknown>;
  if (Object.keys(given).some((key) => !(GRID_KEYS as readonly string[]).includes(key))) return "range has unknown keys";
  for (const key of GRID_KEYS) {
    if (given[key] === undefined) continue;
    if (!isIndex(given[key])) return `${key} must be a whole number`;
    grid[key] = given[key];
  }
  for (const [start, end] of [["startRowIndex", "endRowIndex"], ["startColumnIndex", "endColumnIndex"]] as const) {
    if (grid[end] !== undefined && grid[end]! <= (grid[start] ?? 0)) return `${end} must be after ${start}`;
  }
  return { fileId, range: grid };
}
