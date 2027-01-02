import type { LiveTableRef } from "../document/types";
import { duckdbDialect, type SqlDialect } from "./dialect";
import { DialectError } from "./dialectError";
import { motherduckFormula } from "./formula/motherduck";
import { LIVE_RESULT_ROWS } from "./result";
import { quoteIdent } from "./sqlValues";

/** Quoted once, by `motherduckTablePath`: names may hold dots, so a dotted path can't be split again. */
const TABLE_PATH_RE = /^"(?:[^"\0]|"")+"\."(?:[^"\0]|"")+"\."(?:[^"\0]|"")+"$/;

export function motherduckTablePath({ catalog, schema, table }: LiveTableRef): string {
  if (catalog === undefined) throw new DialectError("A MotherDuck table needs its database's name");
  return `${quoteIdent(catalog)}.${quoteIdent(schema)}.${quoteIdent(table)}`;
}

const READ_AS_TEXT = /^(?:UUID|JSON|BIT|INTERVAL|TIME(?:_NS| WITH TIME ZONE)?|ENUM)$/;

const double = (value: string) => `CAST(${value} AS DOUBLE)`;

/**
 * DuckDB's SQL over columns of MotherDuck's own types. DATE, TIMESTAMP and TIMESTAMPTZ need no cases of their own, as
 * DuckDB compares and truncates them alike in the UTC sessions `server/motherduck/client.ts` insists on.
 */
export const motherduckDialect: SqlDialect = {
  ...duckdbDialect,
  id: "motherduck",
  label: "MotherDuck",
  canonicalInLists: true,
  resultRowLimit: LIVE_RESULT_ROWS,
  tableRef(table) {
    if (!TABLE_PATH_RE.test(table)) throw new DialectError(`${table} is not a quoted MotherDuck table path ("database"."schema"."table")`);
    return table;
  },
  // A filter's text may not be a UUID or a TIME, which would stop the query, and an ENUM sorts as it was declared.
  dimensionColumn: (column, nativeType) =>
    READ_AS_TEXT.test(nativeType) ? `CAST(${column} AS VARCHAR)`
    : nativeType === "FLOAT" ? motherduckFormula.numberColumn(column, nativeType)
    : column,
  // Formula dates are TIMESTAMPs, whatever the column's own type.
  asTimestamp: (column) => `CAST(${column} AS TIMESTAMP)`,
  // Over a DECIMAL, DuckDB's percentiles are DECIMALs, rounded to the column's own digits.
  aggregates: {
    ...duckdbDialect.aggregates,
    median: (value) => duckdbDialect.aggregates.median(double(value)),
    percentile: (value, fraction) => duckdbDialect.aggregates.percentile(double(value), fraction),
  },
  formula: motherduckFormula,
};
