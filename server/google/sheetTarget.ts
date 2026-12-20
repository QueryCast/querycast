/**
 * The one validator for a sheet a request names: nothing a request sends reaches a Google URL unchecked. `range` is an
 * A1 range as the source saves it; blank means the whole tab.
 */

import { DRIVE_FILE_ID as FILE_ID } from "../../src/data/sheetsApi";
import { parseA1Range } from "../../src/data/sheetValues";
import type { GridRange } from "./google";
import { FIRST_TAB } from "./publicSheet";

const MAX_INDEX = 2 ** 31 - 1;
const isIndex = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_INDEX;

export type SheetTarget = { fileId: string; range: GridRange };

/** A public sheet's link may name no tab. */
export function readPublicSheetTarget(body: { sheetId?: unknown }): SheetTarget | string {
  if (body.sheetId !== undefined) return readSheetTarget(body);
  const target = readSheetTarget({ ...body, sheetId: 0 });
  return typeof target === "string" ? target : { ...target, range: { ...target.range, sheetId: FIRST_TAB } };
}

/** A string is why it is refused, a sentence for the 400. */
export function readSheetTarget(body: unknown): SheetTarget | string {
  if (!body || typeof body !== "object") return "Send a file id, sheet id and, optionally, a range";
  const { fileId, sheetId, range } = body as { fileId?: unknown; sheetId?: unknown; range?: unknown };
  if (typeof fileId !== "string" || !FILE_ID.test(fileId)) return "fileId must be a Google file id";
  if (!isIndex(sheetId)) return "sheetId must be a whole number";
  const grid: GridRange = { sheetId };
  if (range === undefined || range === null || (typeof range === "string" && !range.trim())) return { fileId, range: grid };
  if (typeof range !== "string") return "range must be an A1 range";
  try {
    return { fileId, range: { ...grid, ...parseA1Range(range) } };
  } catch (error) {
    return error instanceof Error ? error.message : "range must be an A1 range";
  }
}
