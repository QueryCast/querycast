import type { DataSource, Field } from "../document/types";
import { semanticOf } from "../document/fieldSemantics";
import { isCalculatedField } from "../query/formula";
import { quoteIdent, quoteLiteral, rawTableFor, tableFor } from "./tables";

/** `col` is already quoted. */
export function castExpression(field: Field, col: string): string {
  switch (field.type) {
    case "text":
      return col;
    case "number": {
      const n = numberExpression(col, field.decimalSeparator ?? ".");
      // A percent field holds ratios: "12.5%" (how Sheets exports a percent cell) is 0.125. Plain values are already ratios.
      return semanticOf(field) === "percent" ? `(${n} / CASE WHEN strpos(${col}, '%') > 0 THEN 100 ELSE 1 END)` : n;
    }
    case "date":
      return dateExpression(col, field.dateFormat);
    case "boolean":
      return booleanExpression(col);
  }
}

/** `(5)` is negative. Unparseable values become NULL; "NaN" stays NaN until `typedTableSql` clears it. */
function numberExpression(col: string, sep: "." | ","): string {
  const cleaned =
    sep === ","
      ? `TRY_CAST(replace(regexp_replace(${col}, '[^0-9,+\\-]', '', 'g'), ',', '.') AS DOUBLE)`
      : // plain cast first: handles scientific notation ("1e5") and is the fast path for clean columns
        `COALESCE(TRY_CAST(trim(${col}) AS DOUBLE), TRY_CAST(regexp_replace(${col}, '[^0-9.+\\-]', '', 'g') AS DOUBLE))`;
  return `(${cleaned} * CASE WHEN trim(${col}) LIKE '(%)' THEN -1 ELSE 1 END)`;
}

function dateExpression(col: string, format: string | undefined): string {
  if (!format) return `TRY_CAST(trim(${col}) AS TIMESTAMP)`;
  return `try_strptime(trim(${col}), ${quoteLiteral(format)})`;
}

function booleanExpression(col: string): string {
  const t = `lower(trim(${col}))`;
  return (
    `CASE WHEN ${t} IN ('true','yes','y','t','1') THEN TRUE ` +
    `WHEN ${t} IN ('false','no','n','f','0') THEN FALSE ELSE NULL END`
  );
}

export function typedTableSql(ds: Pick<DataSource, "id" | "fields">): string {
  const table = quoteIdent(tableFor(ds.id));
  const raw = quoteIdent(rawTableFor(ds.id));
  const fields = ds.fields.filter((field) => !isCalculatedField(field));
  if (fields.length === 0) return `CREATE OR REPLACE TABLE ${table} AS\nSELECT 1 AS _empty FROM ${raw}`;
  const cast = fields.map((f) => `${castExpression(f, quoteIdent(f.sourceName))} AS ${quoteIdent(f.id)}`).join(",\n    ");
  // NaN becomes NULL outside the subquery: DuckDB evaluates NULLIF's argument twice, and inline that is the whole cast,
  // which doubles the build time of a column that needs the regexp fallback (such as "12%").
  const select = fields.map((f) => (f.type === "number" ? `NULLIF(${quoteIdent(f.id)}, 'NaN'::DOUBLE) AS ${quoteIdent(f.id)}` : quoteIdent(f.id)));
  // Rows stored in date order give each row group a narrow date range, so a date range filter (most widgets have one)
  // skips the row groups outside it instead of scanning every row: about 3x faster per query on 1M rows. Only the
  // physical order changes; every query result has its own ORDER BY. The position avoids a source/field name clash.
  const dateColumn = fields.findIndex((f) => f.type === "date");
  const order = dateColumn >= 0 ? `\nORDER BY ${dateColumn + 1} ASC NULLS LAST` : "";
  return `CREATE OR REPLACE TABLE ${table} AS\nSELECT\n  ${select.join(",\n  ")}\nFROM (\n  SELECT\n    ${cast}\n  FROM ${raw}\n)${order}`;
}
