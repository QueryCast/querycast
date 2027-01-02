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
const TRIM_SPACE = quoteLiteral("^[[:space:]\\p{Z}]+|[[:space:]\\p{Z}]+$");
const URL_PATTERN = quoteLiteral("^https?://[^[:space:]\\p{Z}]+$");
const URL_PATH = quoteLiteral("^[^?#]*");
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

/** `distinct` is a number when it was counted, and "about N" when it is DuckDB's estimate. `values`: all of them, when few. */
export type FieldFacts = { filled: number; distinct: number | string; values?: string[]; min?: unknown; max?: unknown };

/** Counting distinct values exactly costs memory with the size of the data. */
const COUNTED_ROWS = 200_000;
const LISTED_VALUES = 20;
const LISTED_LENGTH = 80;
const SEPARATOR = "\u001f";
const cutShort = (value: string) => (value.length > LISTED_LENGTH ? `${value.slice(0, LISTED_LENGTH)}…` : value);

/** What an AI tool needs to pick charts and filters by: how full and how varied each column is, and what it spans. */
export async function fieldFactsOf(engine: SnapshotEngine, snapshot: Snapshot, fields: readonly Field[]): Promise<Record<string, FieldFacts>> {
  const physical = fields.filter((field) => !isCalculatedField(field));
  if (physical.length === 0) return {};
  const table = typedTableOf(snapshot, fields);
  const spans = (field: Field) => field.type === "number" || field.type === "date";
  const facts = physical.flatMap((field) => {
    const column = quoteIdent(field.id);
    return [`count(${column})`, `approx_count_distinct(${column})`, ...(spans(field) ? [`min(${column})`, `max(${column})`] : [])];
  });
  const { rows } = await engine.query(table, `SELECT count(*), ${facts.join(", ")} FROM ${TYPED}`).result;
  const [total, ...values] = [...(rows[0] ?? [])];
  const found = physical.map((field) => {
    const [filled, estimate] = values.splice(0, 2).map((value) => Number(value ?? 0)) as [number, number];
    const [min, max] = spans(field) ? values.splice(0, 2) : [];
    return { field, filled, estimate, span: spans(field) ? { min, max } : {} };
  });

  const few = ({ estimate }: (typeof found)[number]) => estimate <= LISTED_VALUES * 2;
  const counted = found.filter((fact) => Number(total) <= COUNTED_ROWS || few(fact));
  const listed = counted.filter((fact) => fact.field.type === "text" && few(fact));
  const exact = [
    ...counted.map(({ field }) => `count(DISTINCT ${quoteIdent(field.id)})`),
    ...listed.map(({ field }) => `string_agg(DISTINCT left(${quoteIdent(field.id)}, ${LISTED_LENGTH + 1}), chr(${SEPARATOR.charCodeAt(0)}))`),
  ];
  const second = exact.length > 0 ? ((await engine.query(table, `SELECT ${exact.join(", ")} FROM ${TYPED}`).result).rows[0] ?? []) : [];
  return Object.fromEntries(
    found.map((fact) => {
      const at = counted.indexOf(fact);
      const distinct = at >= 0 ? Number(second[at] ?? 0) : `about ${Math.min(fact.estimate, fact.filled)}`;
      const list = second[counted.length + listed.indexOf(fact)];
      const names = listed.includes(fact) && typeof list === "string" && Number(distinct) <= LISTED_VALUES ? list.split(SEPARATOR).map(cutShort).sort() : null;
      return [fact.field.id, { filled: fact.filled, distinct, ...(names && { values: names }), ...fact.span }];
    }),
  );
}

/** Evenly spread over the whole file, so a format that first differs late in it still shows. */
async function sampleColumns(query: RawQuery, columns: readonly string[], rowCount: number): Promise<(string | null)[][]> {
  if (columns.length === 0) return [];
  const step = Math.max(1, Math.ceil(rowCount / SAMPLE_SIZE));
  const names = columns.map(quoteIdent).join(", ");
  const trimmed = columns.map((column) => `regexp_replace(${quoteIdent(column)}, ${TRIM_SPACE}, '', 'g') AS ${quoteIdent(column)}`).join(", ");
  // Trim before bounding so padded numbers survive; long values become a short marker (never a number/date) or a short URL keeping its path suffix for image detection.
  const bounded = columns
    .map((column) => {
      const col = quoteIdent(column);
      return (
        `CASE WHEN ${col} IS NULL OR strlen(${col}) <= ${SAMPLE_TEXT} THEN ${col} ` +
        `WHEN regexp_matches(${col}, ${URL_PATTERN}, 'i') THEN 'https://x' || right(regexp_extract(${col}, ${URL_PATH}), 5) ` +
        `ELSE '[...' || left(md5(${col}), 8) || ']' END AS ${col}`
      );
    })
    .join(", ");
  let row = "_qc_row";
  while (columns.some((column) => column.toLowerCase() === row)) row += "_";
  const { rows } = await query(
    (from) => `SELECT ${bounded} FROM (SELECT ${trimmed} FROM (SELECT ${names}, row_number() OVER () AS ${row} FROM ${from}) WHERE (${row} - 1) % ${step} = 0 LIMIT ${SAMPLE_SIZE})`,
  );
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
