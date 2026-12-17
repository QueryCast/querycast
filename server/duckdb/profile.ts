/** Everything an editor sees of a local source besides charts: its preview, type detection and parse failures. */
import { NULL_TOKEN_LIST, inferFields, needsRegionIndex, type InferenceGeo } from "../../src/data/infer";
import { PREVIEW_ROWS, SAMPLE_SIZE, type ParseStats, type SourceProfile } from "../../src/data/sourceProfile";
import { quoteIdent, quoteLiteral } from "../../src/data/tables";
import type { Field } from "../../src/document/types";
import type { RegionRecord } from "../../src/geo/types";
import { isCalculatedField } from "../../src/query/formula";
import type { QueryResult } from "../../src/query/result";
import type { Snapshot, SnapshotEngine } from "./engine";
import { SNAPSHOT_TABLE, typedTableOf } from "./service";

/** Runs one statement over the data's text columns; `sql` gets what to select from. */
export type RawQuery = (sql: (from: string) => string) => Promise<QueryResult>;

const SAMPLE_TEXT = 100;
const TYPED = quoteIdent(SNAPSHOT_TABLE);

export async function profileOf(engine: SnapshotEngine, snapshot: Snapshot, fields: readonly Field[]): Promise<SourceProfile> {
  const table = typedTableOf(snapshot, fields);
  const typed = (sql: string) => engine.query(table, sql).result;
  const physical = fields.filter((field) => !isCalculatedField(field));
  const { columns } = await engine.queryRaw(snapshot, (from) => `SELECT * FROM ${from} LIMIT 0`).result;
  const stored = new Set(columns.map((name) => name.toLowerCase()));
  // A text field keeps every value, so it has no failures to count, and scanning its raw values is most of the cost.
  const parsed = physical.filter((field) => field.type !== "text" && stored.has(field.sourceName.toLowerCase()));
  // Blank-ish tokens ("N/A", "-") are legitimately NULL after casting, so they are not counted as failures.
  const tokens = NULL_TOKEN_LIST.map(quoteLiteral).join(", ");
  const rawCount = ({ sourceName }: Field) => `count(${quoteIdent(sourceName)}) FILTER (WHERE lower(trim(${quoteIdent(sourceName)})) NOT IN (${tokens}))`;
  const [preview, typedCounts, rawCounts] = await Promise.all([
    typed(`SELECT * FROM ${TYPED} LIMIT ${PREVIEW_ROWS}`),
    physical.length > 0 ? typed(`SELECT ${physical.map((field) => `count(${quoteIdent(field.id)})`).join(", ")} FROM ${TYPED}`) : null,
    parsed.length > 0 ? engine.queryRaw(snapshot, (from) => `SELECT ${parsed.map(rawCount).join(", ")} FROM ${from}`).result : null,
  ]);
  const parseStats: ParseStats = {};
  physical.forEach((field, i) => {
    const nonNullTyped = Number(typedCounts?.rows[0]?.[i] ?? 0);
    const at = parsed.indexOf(field);
    parseStats[field.id] = { nonNullRaw: at >= 0 ? Number(rawCounts?.rows[0]?.[at] ?? 0) : nonNullTyped, nonNullTyped };
  });
  return { preview, parseStats, columns };
}

export async function cardinalitiesOf(engine: SnapshotEngine, snapshot: Snapshot, fields: readonly Field[], ids: readonly string[]): Promise<Record<string, number>> {
  const counted = fields.filter((field) => !isCalculatedField(field) && ids.includes(field.id));
  if (counted.length === 0) return {};
  const sql = `SELECT ${counted.map((field) => `approx_count_distinct(${quoteIdent(field.id)})`).join(", ")} FROM ${TYPED}`;
  const { rows } = await engine.query(typedTableOf(snapshot, fields), sql).result;
  return Object.fromEntries(counted.map((field, i) => [field.id, Number(rows[0]?.[i] ?? 0)]));
}

/** Evenly spread over the whole file, so a format that first differs late in it still shows. */
async function sampleColumns(query: RawQuery, columns: readonly string[], rowCount: number): Promise<(string | null)[][]> {
  const step = Math.max(1, Math.ceil(rowCount / SAMPLE_SIZE));
  const names = columns.map(quoteIdent).join(", ");
  // Nothing longer is a number, a date or a place name, and whole documents would make the sample too large to read.
  const starts = columns.map((column) => `left(${quoteIdent(column)}, ${SAMPLE_TEXT}) AS ${quoteIdent(column)}`).join(", ");
  let row = "_qc_row";
  while (columns.some((column) => column.toLowerCase() === row)) row += "_";
  const { rows } = await query((from) => `SELECT ${starts} FROM (SELECT ${names}, row_number() OVER () AS ${row} FROM ${from}) WHERE (${row} - 1) % ${step} = 0 LIMIT ${SAMPLE_SIZE}`);
  return columns.map((_, c) => rows.map((row) => (row[c] === null || row[c] === undefined ? null : String(row[c]))));
}

const countRows = async (query: RawQuery) => Number((await query((from) => `SELECT count(*) FROM ${from}`)).rows[0]?.[0] ?? 0);

/** `null` when the data has no such column. */
export async function sampleColumn(query: RawQuery, name: string): Promise<(string | null)[] | null> {
  const { columns } = await query((from) => `SELECT * FROM ${from} LIMIT 0`);
  if (!columns.some((column) => column.toLowerCase() === name.toLowerCase())) return null;
  return (await sampleColumns(query, [name], await countRows(query)))[0]!;
}

export async function detectFields(query: RawQuery): Promise<{ fields: Field[]; rowCount: number }> {
  const { columns } = await query((from) => `SELECT * FROM ${from} LIMIT 0`);
  const rowCount = await countRows(query);
  const samples = await sampleColumns(query, columns, rowCount);
  return { fields: inferFields(columns, samples, undefined, await geoFor(columns)), rowCount };
}

async function geoFor(columns: readonly string[]): Promise<InferenceGeo | undefined> {
  if (!needsRegionIndex(columns)) return undefined;
  const { default: regions } = await import("../../public/assets/maps/ne-5.1.2-1/regions-index.json");
  return { regions: regions as RegionRecord[] };
}
