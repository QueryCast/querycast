/**
 * Reads one sheet of an Excel workbook (.xlsx) into CSV text, so it loads through the same CSV reader, header rules and
 * type inference as any CSV. Cell values come through as text; date-formatted numbers become ISO dates.
 */
import { looksLikeZip, readZip, ZipTooLargeError } from "../persistence/zip";

export class WorkbookError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkbookError";
  }
}

export type WorkbookSheet = { name: string; hidden: boolean };

type SheetEntry = WorkbookSheet & { path: string };
type Workbook = { sheets: SheetEntry[]; date1904: boolean; sharedStrings?: string; styles?: string };

const decoder = new TextDecoder();

// Machine-written XML: elements are matched by local name, so an `x:` namespace prefix reads the same as none.
const element = (name: string, flags = "g") =>
  new RegExp(`<(?:[\\w.-]+:)?${name}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}>)`, flags);
const first = (name: string, xml: string) => element(name, "").exec(xml);
const ROW = element("row");
const CELL = element("c");
const VALUE = /<(?:[\w.-]+:)?v>([\s\S]*?)<\/(?:[\w.-]+:)?v>/;
const TEXT = element("t");
const PHONETIC = element("rPh");
const ATTRIBUTE = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITY = /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g;
const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function unescapeXml(text: string): string {
  return (
    text
      .replace(ENTITY, (_, dec?: string, hex?: string, name?: string) =>
        dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : NAMED_ENTITIES[name!]!,
      )
      // Excel's own escape for characters XML cannot hold, such as _x000D_ for a carriage return.
      .replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  );
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(ATTRIBUTE)) out[m[1]!.replace(/^[\w.-]+:/, "")] = unescapeXml(m[2] ?? m[3] ?? "");
  return out;
}

/** The text of every `<t>` inside, skipping phonetic guides. */
function textRuns(xml: string): string {
  let out = "";
  for (const m of xml.replace(PHONETIC, "").matchAll(TEXT)) out += unescapeXml(m[2] ?? "");
  return out;
}

function resolvePath(base: string, target: string): string {
  const parts = target.startsWith("/") ? [] : base.split("/").slice(0, -1);
  for (const part of target.replace(/^\//, "").split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  return parts.join("/");
}

/** Relationship targets by id and by type, resolved against the part that owns them. */
function relationships(xml: string | undefined, owner: string): { byId: Map<string, string>; byType: Map<string, string> } {
  const byId = new Map<string, string>();
  const byType = new Map<string, string>();
  for (const m of (xml ?? "").matchAll(element("Relationship"))) {
    const { Id, Type, Target, TargetMode } = attributes(m[1]!);
    if (!Id || !Target || TargetMode === "External") continue;
    const path = resolvePath(owner, Target);
    byId.set(Id, path);
    const type = Type?.split("/").pop();
    if (type && !byType.has(type)) byType.set(type, path);
  }
  return { byId, byType };
}

const relsPath = (part: string) => {
  const slash = part.lastIndexOf("/");
  return `${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`;
};

/** What a sheet, its shared text and its styles may unpack to: they are read whole. */
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
/** Excel's own last column, XFD. */
const MAX_COLUMNS = 16_384;
/** Counting the empty ones that make every row as wide as the widest: a few bytes of XML can ask for billions. */
const MAX_CELLS = 10_000_000;
/** Excel itself stops at about 65,000. */
const MAX_STYLES = 100_000;
/** Shared strings are kept in memory while the sheet is scanned. */
const MAX_SHARED_STRINGS = 1_000_000;
const MAX_SHARED_STRING_CHARS = 32 * 1024 * 1024;
/** Total CSV output characters (escaped cell text, commas and padding): cells can repeat one long shared string. */
const MAX_OUTPUT_CHARS = 64 * 1024 * 1024;
const tooLarge = () => new WorkbookError("This sheet is too large to read as Excel. Save it as CSV, then add that file instead.");

async function readBytes(file: File): Promise<Uint8Array> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (looksLikeZip(bytes)) return bytes;
  // Office's encrypted and legacy binary files are both OLE compound documents.
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new WorkbookError(`${file.name} is password-protected or an old .xls workbook. Save it as an .xlsx without a password, then add it again.`);
  }
  throw new WorkbookError(`${file.name} is not an Excel workbook (.xlsx).`);
}

async function readParts(bytes: Uint8Array, names: ReadonlySet<string>): Promise<Map<string, string>> {
  try {
    const entries = await readZip(bytes, (name) => names.has(name), MAX_UNPACKED_BYTES);
    const out = new Map<string, string>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      out.set(entry.name, decoder.decode(entry.data));
      entries[i] = undefined as unknown as (typeof entries)[number];
    }
    return out;
  } catch (e) {
    if (e instanceof ZipTooLargeError) throw tooLarge();
    throw new WorkbookError(`This workbook could not be opened: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function openWorkbook(bytes: Uint8Array): Promise<Workbook> {
  const root = await readParts(bytes, new Set(["_rels/.rels"]));
  const workbookPath = relationships(root.get("_rels/.rels"), "").byType.get("officeDocument") ?? "xl/workbook.xml";
  const parts = await readParts(bytes, new Set([workbookPath, relsPath(workbookPath)]));
  const xml = parts.get(workbookPath);
  if (!xml) throw new WorkbookError("This file is not an Excel workbook (.xlsx).");
  const rels = relationships(parts.get(relsPath(workbookPath)), workbookPath);
  const sheets: SheetEntry[] = [];
  for (const m of xml.matchAll(element("sheet"))) {
    const { name, id, state } = attributes(m[1]!);
    const path = id ? rels.byId.get(id) : undefined;
    // Chart sheets have no cells.
    if (name === undefined || !path || !/\/worksheets\//.test(path)) continue;
    sheets.push({ name, hidden: state === "hidden" || state === "veryHidden", path });
  }
  const props = first("workbookPr", xml);
  const date1904 = props ? /^(1|true)$/.test(attributes(props[1]!).date1904 ?? "") : false;
  return { sheets, date1904, sharedStrings: rels.byType.get("sharedStrings"), styles: rels.byType.get("styles") };
}

/** Worksheets in workbook order. */
export async function listWorkbookSheets(file: File): Promise<WorkbookSheet[]> {
  const { sheets } = await openWorkbook(await readBytes(file));
  return sheets.map(({ name, hidden }) => ({ name, hidden }));
}

const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

export function isDateFormat(code: string): boolean {
  // Drop literal text, escaped characters, padding and fill characters, and [colour], [$-locale] and [h] elapsed-time
  // sections, so only real date and time tokens are left.
  const tokens = code.replace(/"[^"]*"|\\.|[_*].|\[[^\]]*\]/g, "");
  return /[dmyhs]/i.test(tokens) && !/^general$/i.test(tokens.trim());
}

/** Whether each cell style (`s` index) shows a date or time. */
function dateStyles(xml: string | undefined): boolean[] {
  if (!xml) return [];
  const custom = new Map<number, string>();
  for (const m of xml.matchAll(element("numFmt"))) {
    const { numFmtId, formatCode } = attributes(m[1]!);
    if (numFmtId !== undefined && formatCode !== undefined) custom.set(Number(numFmtId), formatCode);
    if (custom.size > MAX_STYLES) throw tooLarge();
  }
  const cellXfs = first("cellXfs", xml)?.[2] ?? "";
  const styles: boolean[] = [];
  for (const m of cellXfs.matchAll(element("xf"))) {
    if (styles.length >= MAX_STYLES) throw tooLarge();
    const id = Number(attributes(m[1]!).numFmtId ?? 0);
    const code = custom.get(id);
    styles.push(code !== undefined ? isDateFormat(code) : BUILTIN_DATE_FORMATS.has(id));
  }
  return styles;
}

const DAY_MS = 86_400_000;
// 1899-12-30, so serial 25569 is 1970-01-01. Serials below 60 sit before Excel's phantom 1900-02-29, one day off.
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

export function serialToText(serial: number, date1904: boolean): string {
  const time = (ms: number) => new Date(ms).toISOString().slice(11, 19);
  if (serial >= 0 && serial < 1) return time(Math.round(serial * 86_400) * 1000);
  const days = date1904 ? serial + 1462 : serial;
  const ms = EXCEL_EPOCH_MS + Math.round((days < 60 ? days + 1 : days) * 86_400) * 1000;
  const iso = new Date(ms).toISOString();
  return ms % DAY_MS === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

/** `t="d"` cells hold ISO 8601 text: written the way serial dates are, so both read alike. */
function isoDateText(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z?)?$/.exec(iso);
  if (!m) return iso;
  return !m[2] || m[2] === "00:00:00" ? m[1]! : `${m[1]} ${m[2]}`;
}

function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.toUpperCase()) {
    const code = ch.charCodeAt(0);
    if (code < 65 || code > 90) break;
    n = n * 26 + (code - 64);
  }
  return n - 1;
}

const csvField = (value: string | null) => (value === null ? "" : /[",\r\n]/.test(value) || value === "" ? `"${value.replaceAll('"', '""')}"` : value);

function readSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const shared: string[] = [];
  let chars = 0;
  for (const m of xml.matchAll(element("si"))) {
    if (shared.length >= MAX_SHARED_STRINGS) throw tooLarge();
    const text = textRuns(m[2] ?? "");
    chars += text.length;
    if (chars > MAX_SHARED_STRING_CHARS) throw tooLarge();
    shared.push(text);
  }
  return shared;
}

function buildRowCsv(entries: [number, string][], inOrder: boolean): { line: string; width: number; fieldChars: number } {
  let ordered = entries;
  if (!inOrder) {
    const byCol = new Map<number, string>();
    for (const [col, field] of entries) byCol.set(col, field);
    ordered = [...byCol.entries()].sort((a, b) => a[0] - b[0]);
  }
  const parts: string[] = [];
  let prev = -1;
  let fieldChars = 0;
  for (const [col, field] of ordered) {
    const gap = prev < 0 ? col : col - prev;
    if (gap > 0) parts.push(",".repeat(gap));
    parts.push(field);
    fieldChars += field.length;
    prev = col;
  }
  return { line: parts.join(""), width: prev + 1, fieldChars };
}

async function parseSheetRows(file: File, sheetName?: string): Promise<{ lines: string[]; widths: number[]; width: number; sheet: string }> {
  const bytes = await readBytes(file);
  const book = await openWorkbook(bytes);
  const sheet =
    sheetName === undefined ? (book.sheets.find((s) => !s.hidden) ?? book.sheets[0]) : book.sheets.find((s) => s.name === sheetName);
  if (!sheet) {
    throw new WorkbookError(sheetName === undefined ? `${file.name} has no worksheets.` : `${file.name} has no sheet named "${sheetName}".`);
  }
  const parts = await readParts(bytes, new Set([sheet.path, book.sharedStrings, book.styles].filter((p): p is string => p !== undefined)));
  const shared = readSharedStrings(book.sharedStrings ? parts.get(book.sharedStrings) : undefined);
  if (book.sharedStrings) parts.delete(book.sharedStrings);
  const dates = dateStyles(book.styles ? parts.get(book.styles) : undefined);
  if (book.styles) parts.delete(book.styles);
  const xml = parts.get(sheet.path);
  parts.clear();
  if (xml === undefined) throw new WorkbookError(`The sheet "${sheet.name}" is missing from ${file.name}.`);

  const value = (attrs: Record<string, string>, inner: string): string | null => {
    const v = VALUE.exec(inner)?.[1];
    switch (attrs.t) {
      case "s":
        return v === undefined ? null : (shared[Number(v)] ?? null);
      case "inlineStr":
        return textRuns(first("is", inner)?.[2] ?? "");
      case "b":
        return v === undefined ? null : v.trim() === "1" ? "true" : "false";
      case "e":
        return null;
      case "str":
        return v === undefined ? null : unescapeXml(v);
      case "d":
        return v === undefined ? null : isoDateText(v.trim());
      default: {
        if (v === undefined || v.trim() === "") return null;
        const n = Number(v);
        return dates[Number(attrs.s ?? 0)] && Number.isFinite(n) ? serialToText(n, book.date1904) : v.trim();
      }
    }
  };

  const lines: string[] = [];
  const widths: number[] = [];
  let width = 0;
  let fieldCharsTotal = 0;
  for (const row of xml.matchAll(ROW)) {
    const entries: [number, string][] = [];
    let col = -1;
    let prevCol = -1;
    let maxCol = -1;
    let inOrder = true;
    let rowFieldChars = 0;
    const nextRows = lines.length + 1;
    for (const cell of (row[2] ?? "").matchAll(CELL)) {
      const attrs = attributes(cell[1]!);
      col = attrs.r ? columnIndex(attrs.r) : col + 1;
      if (col < 0) continue;
      if (col >= MAX_COLUMNS) throw tooLarge();
      const text = value(attrs, cell[2] ?? "");
      if (text === null) continue;
      const field = csvField(text);
      if (col <= prevCol) inOrder = false;
      prevCol = col;
      if (col > maxCol) maxCol = col;
      rowFieldChars += field.length;
      const nextWidth = Math.max(width, maxCol + 1);
      if (nextWidth * nextRows > MAX_CELLS || fieldCharsTotal + rowFieldChars + nextWidth * nextRows > MAX_OUTPUT_CHARS) {
        throw tooLarge();
      }
      // More cells than columns means the row names some twice, which no real workbook does.
      if (entries.length >= MAX_COLUMNS) throw tooLarge();
      entries.push([col, field]);
    }
    if (entries.length === 0) continue;
    const built = buildRowCsv(entries, inOrder);
    width = Math.max(width, built.width);
    fieldCharsTotal += built.fieldChars;
    if (width * nextRows > MAX_CELLS || fieldCharsTotal + width * nextRows > MAX_OUTPUT_CHARS) throw tooLarge();
    lines.push(built.line);
    widths.push(built.width);
  }

  return { lines, widths, width, sheet: sheet.name };
}

/**
 * Reads `sheetName` (the first visible worksheet when omitted) as CSV text with a header row, padded so every row is as
 * wide as the widest.
 */
export async function workbookSheetToCsv(file: File, sheetName?: string): Promise<{ csv: string[]; sheet: string }> {
  const { lines, widths, width, sheet } = await parseSheetRows(file, sheetName);
  for (let i = 0; i < lines.length; i++) {
    lines[i] = `${lines[i]}${",".repeat(width - widths[i]!)}\n`;
  }
  return { csv: lines, sheet };
}

/** Streams padded CSV lines to `write`, avoiding a second full copy in memory. */
export async function writeWorkbookSheetToCsv(
  file: File,
  write: (line: string) => Promise<void> | void,
  sheetName?: string,
): Promise<{ sheet: string }> {
  const { lines, widths, width, sheet } = await parseSheetRows(file, sheetName);
  for (let i = 0; i < lines.length; i++) {
    const line = `${lines[i]}${",".repeat(width - widths[i]!)}\n`;
    lines[i] = "";
    await write(line);
  }
  return { sheet };
}
