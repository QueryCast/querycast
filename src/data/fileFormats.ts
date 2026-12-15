/**
 * The file formats a local source can be added from. Each one reads into the same all-VARCHAR raw table, so type
 * inference, data snapshots, export with data and re-attaching work the same for all of them. A file is matched by its
 * extension, then its MIME type, and read as CSV when neither is listed.
 */
import { quoteLiteral } from "./tables";

export type FileFormat = {
  id: "csv" | "tsv" | "excel" | "parquet" | "json";
  label: string;
  extensions: readonly string[];
  mimeTypes: readonly string[];
  /** A bundled DuckDB-WASM extension `select` needs, loaded the first time a file of this format is read. */
  extension?: "json";
  /**
   * A DuckDB query over the file that returns every column as VARCHAR. `oneThread` reads CSV in a single pass, the only
   * way DuckDB pads short rows in a file that also has line breaks inside quotes. `skip` leaves out that many lines of it.
   */
  select(fileKey: string, opts?: ReadOptions): string;
  /** Turns the file into one `select` can read, for formats DuckDB has no reader for. */
  prepare?(file: File, opts: { sheet?: string }): Promise<File>;
};

type ReadOptions = { oneThread?: boolean; skip?: number };

const readCsv = (fileKey: string, { oneThread = false, skip = 0 }: ReadOptions = {}, dialect = "") =>
  `SELECT * FROM read_csv(${quoteLiteral(fileKey)}, header = true, all_varchar = true, null_padding = true${oneThread ? ", parallel = false" : ""}${skip > 0 ? `, skip = ${skip}` : ""}${dialect})`;

const CSV: FileFormat = {
  id: "csv",
  label: "CSV",
  extensions: [".csv", ".txt"],
  mimeTypes: ["text/csv", "text/plain"],
  select: (fileKey, opts) => readCsv(fileKey, opts),
};

export const FILE_FORMATS: readonly FileFormat[] = [
  CSV,
  {
    id: "tsv",
    label: "TSV",
    extensions: [".tsv", ".tab"],
    mimeTypes: ["text/tab-separated-values"],
    select: (fileKey, opts) => readCsv(fileKey, opts, ", delim = '\\t'"),
  },
  {
    id: "excel",
    label: "Excel",
    extensions: [".xlsx", ".xlsm", ".xls"],
    mimeTypes: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    // The converted sheet is CSV this module wrote, so its dialect is known rather than sniffed.
    select: (fileKey, opts) => readCsv(fileKey, opts, `, delim = ',', quote = '"', escape = '"'`),
    async prepare(file, { sheet }) {
      const { workbookSheetToCsv } = await import("./xlsx");
      const { csv } = await workbookSheetToCsv(file, sheet);
      return new File(csv, `${file.name}.csv`, { type: "text/csv" });
    },
  },
  {
    id: "parquet",
    label: "Parquet",
    extensions: [".parquet"],
    mimeTypes: ["application/vnd.apache.parquet"],
    select: (fileKey) => `SELECT COLUMNS(*)::VARCHAR FROM read_parquet(${quoteLiteral(fileKey)})`,
  },
  {
    id: "json",
    label: "JSON",
    extensions: [".json", ".ndjson", ".jsonl"],
    mimeTypes: ["application/json", "application/x-ndjson"],
    extension: "json",
    // Every row is scanned for the schema, so a key or type that first appears late in the file is not an error. Going
    // through JSON text keeps strings in a mixed-type column unquoted and writes nested values as JSON.
    select: (fileKey) => `SELECT json_extract_string(to_json(COLUMNS(*)), '$') FROM read_json_auto(${quoteLiteral(fileKey)}, sample_size = -1)`,
  },
];

/**
 * Lines of notes above the header, as Google Analytics exports have. DuckDB takes them for the header, since they differ
 * in width from the rows and short rows are padded. A first line with a delimiter in it is a header such as "#,name".
 */
export function noteLines(start: string): number {
  const lines = start.split(/\r\n|\n|\r/);
  if (!lines[0]!.replace(/^\uFEFF/, "").startsWith("#") || /[,;|\t]/.test(lines[0]!)) return 0;
  const header = lines.findIndex((line) => line.trim() !== "" && !line.replace(/^\uFEFF/, "").startsWith("#"));
  return Math.max(0, header);
}

export function fileFormatOf(file: Pick<File, "name" | "type">): FileFormat {
  const name = file.name.toLowerCase();
  return (
    FILE_FORMATS.find((format) => format.extensions.some((ext) => name.endsWith(ext))) ??
    FILE_FORMATS.find((format) => format.mimeTypes.includes(file.type)) ??
    CSV
  );
}

/** For a file input's `accept`. */
export const FILE_ACCEPT = FILE_FORMATS.flatMap((format) => [...format.extensions, ...format.mimeTypes]).join(",");
