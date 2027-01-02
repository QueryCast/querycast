import { functionsByName, textOf, truncate, type FormulaDialect } from "./calls";

/** The types whose products and negations don't fit their own type: DuckDB stops the query instead of widening them. */
const NARROW_INTEGER = /^U?(?:TINYINT|SMALLINT|INTEGER|BIGINT)$/;

/** DuckDB's own functions, over columns that keep the types they have in MotherDuck instead of being read as DOUBLE. */
export const motherduckFormula: FormulaDialect = {
  functions: functionsByName({
    // As DuckDB's, and without a DECIMAL's trailing zeros ("2.50"), which a local source's DOUBLE doesn't have.
    text: textOf({
      number: (value) => `NULLIF(regexp_replace(CAST(${value} + 0 AS VARCHAR), '(\\.[0-9]*[1-9])0+$|\\.0+$|^-?(inf|nan)$', '\\1'), '')`,
    }),
  }),
  // A FLOAT is read through its text, as a local source reads the same value: widening it turns 0.1 into 0.10000000149.
  numberColumn: (column, nativeType = "") =>
    NARROW_INTEGER.test(nativeType) ? `CAST(${column} AS HUGEINT)`
    : nativeType === "FLOAT" ? `CAST(CAST(${column} AS VARCHAR) AS DOUBLE)`
    : column,
  negatable: (value) => value,
  leftOperand: (value) => `CAST(${value} AS DOUBLE)`,
  truncate,
  remainder: (left, right) => `(${left} % NULLIF(${right}, 0))`,
};
