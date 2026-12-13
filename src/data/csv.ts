/**
 * Two tables per source: raw_<id> (every column VARCHAR, from read_csv) and ds_<id> (typed, one column per physical field,
 * named by field id). Changing a field's type only re-materialises the typed table from raw. A source opened from a typed
 * snapshot has no raw table until something needs it (rawTable.ts).
 */
import type { DataSource, Field } from "../document/types";
import { isCalculatedField } from "../query/formula";
import { typedTableFromSnapshotSql, typedTableSql } from "./cast";
import { dropBrowserFile, exec, query, registerBrowserFile } from "./duckdb";
import { fileFormatOf } from "./fileFormats";
import { loadRegionIndex } from "../geo/data";
import { inferFields, needsRegionIndex, NULL_TOKEN_LIST, type InferenceGeo } from "./infer";
import { quoteIdent, quoteLiteral, rawTableFor, tableFor } from "./tables";
import { encodeTypedMeta, parseTypedMeta, TYPED_META_KEY, TYPED_SNAPSHOT_FORMAT, typedSnapshotFileName } from "./typedSnapshot";

export { tableFor, rawTableFor } from "./tables";

export const SAMPLE_SIZE = 2000;

export type LoadPhase = "reading" | "inferring" | "building";

const rawLoaded = new Set<string>();
const rawColumns = new Map<string, string[]>();
const enumTypesBySource = new Map<string, Record<string, string>>();

export const hasRawTable = (dataSourceId: string): boolean => rawLoaded.has(dataSourceId);

/**
 * Bumped whenever raw_<id> is replaced or dropped, never by the lazy load: that passes the value it started from as
 * `unlessChangedSince` and stands down if the source changed meanwhile, instead of putting old rows back over new ones.
 */
const rawEpochs = new Map<string, number>();
let fileKeySeq = 0;
export const rawEpoch = (dataSourceId: string): number => rawEpochs.get(dataSourceId) ?? 0;
const bumpRawEpoch = (dataSourceId: string) => rawEpochs.set(dataSourceId, rawEpoch(dataSourceId) + 1);

export class RawTableSupersededError extends Error {
  constructor() {
    super("This source changed while its original columns were loading. Try again.");
    this.name = "RawTableSupersededError";
  }
}

/** From the typed snapshot the source was opened from: they stand in for `fieldParseStats` until the table is rebuilt. */
const snapshotParseStats = new Map<string, ParseStats>();
export const storedParseStats = (dataSourceId: string): ParseStats | undefined => snapshotParseStats.get(dataSourceId);

export function typedTableInfo(dataSourceId: string): { columns: string[]; enums: Record<string, string> } | undefined {
  const columns = rawColumns.get(dataSourceId);
  const enums = enumTypesBySource.get(dataSourceId);
  return columns && enums ? { columns, enums } : undefined;
}

/** Any file format reads into the same all-VARCHAR table; a data snapshot is a Parquet file already in that shape. */
export async function createRawTable(
  dataSourceId: string,
  file: File,
  opts: { unlessChangedSince?: number; sheet?: string } = {},
): Promise<{ columns: string[]; rowCount: number }> {
  const lazy = opts.unlessChangedSince !== undefined;
  const superseded = () => lazy && rawEpoch(dataSourceId) !== opts.unlessChangedSince;
  // Synchronously, before any await: a lazy load that has not queued its CREATE yet sees this and stands down.
  if (!lazy) bumpRawEpoch(dataSourceId);
  // Already replaced while the stored snapshot was downloading: do not copy it into the engine at all.
  if (superseded()) throw new RawTableSupersededError();
  const format = fileFormatOf(file);
  const readable = format.prepare ? await format.prepare(file, { sheet: opts.sheet }) : file;
  if (format.extension) await exec(`LOAD ${format.extension}`);
  if (superseded()) throw new RawTableSupersededError();
  // A name of its own per call: a lazy load and an attach of the same source can overlap, and must not swap or drop each
  // other's registered file.
  const fileKey = `${dataSourceId}.${++fileKeySeq}.${format.id}`;
  await registerBrowserFile(fileKey, readable);
  const raw = quoteIdent(rawTableFor(dataSourceId));
  try {
    // Checked with no await before the CREATE is queued: an attach or drop that starts after this queues behind it and wins.
    if (superseded()) throw new RawTableSupersededError();
    await exec(`CREATE OR REPLACE TABLE ${raw} AS ${format.select(fileKey)}`);
  } finally {
    await dropBrowserFile(fileKey);
  }
  // Replaced or dropped while the CREATE ran: whatever did that runs after it, so leave the table and its flag to that.
  if (superseded()) throw new RawTableSupersededError();
  let described: [{ columns: string[] }, { rows: unknown[][] }];
  try {
    described = await Promise.all([query(`SELECT * FROM ${raw} LIMIT 0`), query(`SELECT count(*) FROM ${raw}`)]);
  } catch (e) {
    throw superseded() ? new RawTableSupersededError() : e;
  }
  // And again with no await before the flag: a drop queued during those two reads runs after them, so the table is about to go.
  if (superseded()) throw new RawTableSupersededError();
  const [{ columns }, count] = described;
  rawLoaded.add(dataSourceId);
  return { columns, rowCount: Number(count.rows[0]?.[0] ?? 0) };
}

async function sampleRawColumns(dataSourceId: string, columns: string[], rowCount: number): Promise<(string | null)[][]> {
  const raw = quoteIdent(rawTableFor(dataSourceId));
  const k = Math.max(1, Math.ceil(rowCount / SAMPLE_SIZE));
  const select = columns.length ? columns.map(quoteIdent).join(", ") : "*";
  const res = await query(`SELECT ${select} FROM ${raw} WHERE rowid % ${k} = 0 LIMIT ${SAMPLE_SIZE}`);
  return columns.map((_, c) => res.rows.map((r) => (r[c] == null ? null : String(r[c]))));
}

export async function sampleRawColumn(
  dataSourceId: string,
  sourceName: string,
  rowCount: number,
): Promise<(string | null)[]> {
  const [col] = await sampleRawColumns(dataSourceId, [sourceName], rowCount);
  return col ?? [];
}

export const ENUM_MAX_DISTINCT = 4000;

type TableEngine = { query: typeof query; exec: typeof exec };
const browserEngine: TableEngine = { query, exec };

let enumSeq = 0;
const enumPrefix = (dataSourceId: string) => `e_${tableFor(dataSourceId).slice(3)}_`;

/**
 * Values sorted, so ENUM order = VARCHAR order. ENUMs make grouping and filtering 3-4x faster on 1M rows. Any failure just
 * means "no ENUMs": the table is still correct, only slower.
 */
async function createEnumTypes(
  ds: Pick<DataSource, "id" | "fields">,
  created: string[],
  { query, exec }: TableEngine,
): Promise<Record<string, string>> {
  const textFields = ds.fields.filter((f) => !isCalculatedField(f) && f.type === "text");
  const out: Record<string, string> = {};
  if (textFields.length === 0) return out;
  const raw = quoteIdent(rawTableFor(ds.id));
  const counts = await query(`SELECT ${textFields.map((f) => `approx_count_distinct(${quoteIdent(f.sourceName)})`).join(", ")} FROM ${raw}`);
  const seq = ++enumSeq;
  for (const [i, f] of textFields.entries()) {
    const n = Number(counts.rows[0]?.[i] ?? 0);
    if (n < 1 || n > ENUM_MAX_DISTINCT) continue;
    const name = `${enumPrefix(ds.id)}${seq}_${i}`;
    const col = quoteIdent(f.sourceName);
    await exec(`CREATE TYPE ${quoteIdent(name)} AS ENUM (SELECT ${col} FROM ${raw} WHERE ${col} IS NOT NULL GROUP BY ${col} ORDER BY ${col})`);
    created.push(name);
    out[f.id] = name;
  }
  return out;
}

async function dropEnumTypes(
  dataSourceId: string,
  { query, exec }: TableEngine = browserEngine,
  keep: ReadonlySet<string> = new Set(),
): Promise<void> {
  const prefix = enumPrefix(dataSourceId);
  const { rows } = await query(`SELECT type_name FROM duckdb_types() WHERE starts_with(type_name, ${quoteLiteral(prefix)})`);
  for (const [name] of rows) {
    if (typeof name === "string" && !keep.has(name)) await exec(`DROP TYPE IF EXISTS ${quoteIdent(name)}`).catch(() => {});
  }
}

/** New ENUM types are created first and the table is replaced atomically; the previous build's types are dropped after. */
export async function rebuildTypedTable(
  ds: Pick<DataSource, "id" | "fields">,
  engine: TableEngine = browserEngine,
): Promise<void> {
  const created: string[] = [];
  let enumTypes: Record<string, string> = {};
  try {
    enumTypes = await createEnumTypes(ds, created, engine);
  } catch (e) {
    console.warn("[querycast] ENUM encoding skipped:", e);
    enumTypes = {};
    await dropEnumTypes(ds.id, engine).catch(() => {}); // partially created types are unused
  }
  try {
    await engine.exec(typedTableSql(ds, enumTypes));
  } catch (e) {
    for (const name of created) await engine.exec(`DROP TYPE IF EXISTS ${quoteIdent(name)}`).catch(() => {});
    throw e;
  }
  await dropEnumTypes(ds.id, engine, new Set(created));
  enumTypesBySource.set(ds.id, enumTypes);
  snapshotParseStats.delete(ds.id); // the stored counts describe the typed snapshot's table, not this one
  rawColumns.set(ds.id, (await engine.query(`SELECT * FROM ${quoteIdent(rawTableFor(ds.id))} LIMIT 0`)).columns);
}

async function createEnumTypesFromLabels(
  ds: Pick<DataSource, "id" | "fields">,
  labels: Record<string, string[]>,
  created: string[],
  { exec }: TableEngine,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const seq = ++enumSeq;
  const textIds = new Set(ds.fields.filter((f) => !isCalculatedField(f) && f.type === "text").map((f) => f.id));
  for (const [i, [fieldId, list]] of Object.entries(labels).entries()) {
    if (!textIds.has(fieldId)) throw new Error(`The typed snapshot has labels for ${fieldId}, which is not a text field here.`);
    const name = `${enumPrefix(ds.id)}${seq}_${i}`;
    await exec(`CREATE TYPE ${quoteIdent(name)} AS ENUM (${list.map(quoteLiteral).join(", ")})`);
    created.push(name);
    out[fieldId] = name;
  }
  return out;
}

/**
 * Throws, leaving the previous table and no stray types behind, when the file is not the typed snapshot the report refers
 * to (`expected`), so the caller can fall back to the data snapshot.
 */
export async function buildTypedTableFromSnapshot(
  ds: Pick<DataSource, "id" | "fields">,
  fileKey: string,
  expected: { signature: string; rawHash: string },
  engine: TableEngine = browserEngine,
): Promise<{ rowCount: number; columns: string[] }> {
  const found = await engine.query(
    `SELECT decode(value) FROM parquet_kv_metadata(${quoteLiteral(fileKey)}) WHERE decode(key) = ${quoteLiteral(TYPED_META_KEY)}`,
  );
  const text = found.rows[0]?.[0];
  if (typeof text !== "string") throw new Error("The typed snapshot has no metadata.");
  const meta = parseTypedMeta(text);
  if (meta.signature !== expected.signature || meta.rawHash !== expected.rawHash) {
    throw new Error("The typed snapshot is not the one the report refers to.");
  }
  const created: string[] = [];
  try {
    const enumTypes = await createEnumTypesFromLabels(ds, meta.enums, created, engine);
    await engine.exec(typedTableFromSnapshotSql(ds, enumTypes, fileKey));
    await dropEnumTypes(ds.id, engine, new Set(created));
    enumTypesBySource.set(ds.id, enumTypes);
  } catch (e) {
    for (const name of created) await engine.exec(`DROP TYPE IF EXISTS ${quoteIdent(name)}`).catch(() => {});
    throw e;
  }
  if (meta.parseStats) snapshotParseStats.set(ds.id, meta.parseStats);
  else snapshotParseStats.delete(ds.id);
  rawColumns.set(ds.id, meta.columns);
  await forgetRawTable(ds.id, engine);
  const count = await engine.query(`SELECT count(*) FROM ${quoteIdent(tableFor(ds.id))}`);
  return { rowCount: Number(count.rows[0]?.[0] ?? 0), columns: meta.columns };
}

/** Must not run while the typed table is rebuilding. */
export async function writeTypedSnapshot(
  dataSourceId: string,
  /** `columns`: the raw header to record, when not the raw table's as of the last build (it has placeholder columns). */
  built: { signature: string; rawHash: string; columns?: string[] },
  fileName: string,
  engine: TableEngine,
  readFile: (name: string) => Promise<Uint8Array>,
  /** Given only when the raw table is loaded and they match `built.signature`: parse-failure counts are then stored too. */
  statsFields?: DataSource["fields"],
): Promise<Uint8Array> {
  const info = typedTableInfo(dataSourceId);
  if (!info) throw new Error("The typed table was not built in this session.");
  const enums: Record<string, string[]> = {};
  for (const [fieldId, type] of Object.entries(info.enums)) {
    const labels = await engine.query(`SELECT unnest(enum_range(NULL::${quoteIdent(type)}))`);
    enums[fieldId] = labels.rows.map((row) => String(row[0]));
  }
  const parseStats = statsFields ? await fieldParseStats({ id: dataSourceId, fields: statsFields }, engine) : undefined;
  const meta = encodeTypedMeta({
    version: TYPED_SNAPSHOT_FORMAT,
    signature: built.signature,
    rawHash: built.rawHash,
    columns: built.columns ?? info.columns,
    enums,
    ...(parseStats ? { parseStats } : {}),
  });
  await engine.exec(
    `COPY (SELECT * FROM ${quoteIdent(tableFor(dataSourceId))}) TO ${quoteLiteral(fileName)} ` +
      `(FORMAT PARQUET, COMPRESSION ZSTD, KV_METADATA {${TYPED_META_KEY}: ${quoteLiteral(meta)}})`,
  );
  return readFile(fileName);
}

export async function attachTypedSnapshot(
  ds: Pick<DataSource, "id" | "fields">,
  file: File,
  expected: { signature: string; rawHash: string },
): Promise<{ rowCount: number; columns: string[] }> {
  const fileKey = typedSnapshotFileName(ds.id);
  await registerBrowserFile(fileKey, file);
  try {
    return await buildTypedTableFromSnapshot(ds, fileKey, expected);
  } finally {
    await dropBrowserFile(fileKey);
  }
}

function stripExtension(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, "") || fileName;
}

export async function loadCsv(
  dataSourceId: string,
  file: File,
  onPhase?: (phase: LoadPhase) => void,
  identity: Partial<Pick<DataSource, "name" | "kind" | "fileName" | "sheet" | "workbookSheet">> = {},
): Promise<DataSource> {
  const t0 = performance.now();
  onPhase?.("reading");
  const { columns, rowCount } = await createRawTable(dataSourceId, file, { sheet: identity.workbookSheet });
  const tRaw = performance.now();
  if (columns.length === 0) throw new Error("The file has no columns.");

  onPhase?.("inferring");
  const sample = await sampleRawColumns(dataSourceId, columns, rowCount);
  const fields = inferFields(columns, sample, undefined, await inferenceGeo(columns));

  const ds: DataSource = {
    id: dataSourceId,
    name: stripExtension(file.name),
    kind: "csv",
    fileName: file.name,
    rowCount,
    fields,
    ...identity,
  };
  const tInfer = performance.now();
  onPhase?.("building");
  await rebuildTypedTable(ds);
  if (import.meta.env.DEV) {
    const t = performance.now();
    console.debug(
      `[querycast] loaded ${rowCount} rows: raw ${Math.round(tRaw - t0)} ms, infer ${Math.round(tInfer - tRaw)} ms, typed ${Math.round(t - tInfer)} ms`,
    );
  }
  return ds;
}

export async function attachCsv(ds: DataSource, file: File, onPhase?: (phase: LoadPhase) => void): Promise<number> {
  onPhase?.("reading");
  const { rowCount } = await createRawTable(ds.id, file, { sheet: ds.workbookSheet });
  onPhase?.("building");
  await rebuildTypedTable(ds);
  return rowCount;
}

export async function inferRawFields(dsId: string): Promise<Field[]> {
  const raw = quoteIdent(rawTableFor(dsId));
  const { columns } = await query(`SELECT * FROM ${raw} LIMIT 0`);
  const count = await query(`SELECT count(*) FROM ${raw}`);
  const rowCount = Number(count.rows[0]?.[0] ?? 0);
  const sample = await sampleRawColumns(dsId, columns, rowCount);
  return inferFields(columns, sample, undefined, await inferenceGeo(columns));
}

/** Fetched only when a column is headed "Region"; if the fetch fails, a Region column stays text. */
async function inferenceGeo(columns: readonly string[]): Promise<InferenceGeo | undefined> {
  if (!needsRegionIndex(columns)) return undefined;
  try {
    return { regions: await loadRegionIndex() };
  } catch {
    return undefined;
  }
}

export async function previewRows(ds: Pick<DataSource, "id">, limit = 20) {
  return query(`SELECT * FROM ${quoteIdent(tableFor(ds.id))} LIMIT ${Math.floor(limit)}`);
}

export type ParseStats = Record<string, { nonNullRaw: number; nonNullTyped: number }>;

/** `nonNullRaw - nonNullTyped` = values that failed to parse; text fields never fail, so theirs are equal. */
export async function fieldParseStats(ds: Pick<DataSource, "id" | "fields">, engine: TableEngine = browserEngine): Promise<ParseStats> {
  const fields = ds.fields.filter((field) => !isCalculatedField(field));
  if (fields.length === 0) return {};
  // Blank-ish tokens ("N/A", "-") are legitimately NULL after casting, so they are not counted as failures.
  const tokens = NULL_TOKEN_LIST.map(quoteLiteral).join(", ");
  const rawCount = (name: string) => {
    const c = quoteIdent(name);
    return `count(${c}) FILTER (WHERE lower(trim(${c})) NOT IN (${tokens}))`;
  };
  // A text field keeps every value, so it has no failures to count, and scanning its raw values is most of the cost.
  const parsed = fields.filter((f) => f.type !== "text");
  const rawSql = `SELECT ${parsed.map((f) => rawCount(f.sourceName)).join(", ")} FROM ${quoteIdent(rawTableFor(ds.id))}`;
  const typedSql = `SELECT ${fields.map((f) => `count(${quoteIdent(f.id)})`).join(", ")} FROM ${quoteIdent(tableFor(ds.id))}`;
  const [raw, typed] = await Promise.all([parsed.length > 0 ? engine.query(rawSql) : undefined, engine.query(typedSql)]);
  const out: ParseStats = {};
  fields.forEach((f, i) => {
    const nonNullTyped = Number(typed.rows[0]?.[i] ?? 0);
    const p = parsed.indexOf(f);
    out[f.id] = { nonNullRaw: p >= 0 ? Number(raw?.rows[0]?.[p] ?? 0) : nonNullTyped, nonNullTyped };
  });
  return out;
}

/**
 * A source just opened from a typed snapshot has no raw table of its own. One left in the engine under the same id belongs to
 * whatever was open before (another report with the same source ids: a duplicate, an import), so it is dropped and forgotten,
 * and a lazy load still running for that one stands down. Otherwise the first field edit would rebuild from those rows.
 */
async function forgetRawTable(dataSourceId: string, engine: TableEngine): Promise<void> {
  bumpRawEpoch(dataSourceId);
  rawLoaded.delete(dataSourceId);
  await engine.exec(`DROP TABLE IF EXISTS ${quoteIdent(rawTableFor(dataSourceId))}`);
}

export async function dropDataSourceTables(dataSourceId: string, engine: TableEngine = browserEngine): Promise<void> {
  bumpRawEpoch(dataSourceId);
  snapshotParseStats.delete(dataSourceId);
  rawLoaded.delete(dataSourceId);
  rawColumns.delete(dataSourceId);
  enumTypesBySource.delete(dataSourceId);
  await engine.exec(`DROP TABLE IF EXISTS ${quoteIdent(tableFor(dataSourceId))}`);
  await engine.exec(`DROP TABLE IF EXISTS ${quoteIdent(rawTableFor(dataSourceId))}`);
  await dropEnumTypes(dataSourceId, engine).catch(() => {});
}
