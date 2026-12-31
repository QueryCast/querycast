import { DialectError } from "../dialectError";
import { FormulaError } from "./parser";
import { builtin, checkArity, dateUnit, extract, functionsByName, MAX_SQL_LENGTH, numberFrom, requireType, scalar, textOf, type CompileCall, type ExpressionType, type FormulaDialect } from "./calls";

/** DuckDB weeks start on Monday, hence ISOWEEK. */
const BIGQUERY_DATE_UNITS: Readonly<Record<string, string>> = {
  year: "YEAR",
  quarter: "QUARTER",
  month: "MONTH",
  week: "ISOWEEK",
  day: "DAY",
  hour: "HOUR",
  minute: "MINUTE",
  second: "SECOND",
  millisecond: "MILLISECOND",
  microsecond: "MICROSECOND",
};
/** Units TIMESTAMP_ADD and TIMESTAMP_DIFF accept; larger units go through DATETIME. */
const TIMESTAMP_UNITS = new Set(["day", "hour", "minute", "second", "millisecond", "microsecond"]);

/**
 * GoogleSQL's GREATEST / LEAST return NULL when any argument is NULL; DuckDB's skip NULLs. Each argument falls back to
 * the first non-NULL of the others, which never beats the extreme of the non-NULL values, so the result matches DuckDB's.
 * Each argument appears once per argument, so a non-deterministic one like RAND() would be drawn several times.
 */
function bigqueryExtremum(name: "GREATEST" | "LEAST"): CompileCall {
  return (node, compile) => {
    checkArity(node, 1, Infinity);
    let type: ExpressionType = "null";
    const args = node.args.map((expression) => {
      const value = compile(expression);
      requireType(value.type, type, expression.position);
      if (type === "null") type = value.type;
      return value.sql;
    });
    if (args.length === 1) return { sql: `(${args[0]})`, type };
    // Checked before building it: the written-out SQL grows with the square of the arguments.
    if (args.reduce((length, arg) => length + arg.length + 2, 0) * args.length > MAX_SQL_LENGTH) {
      throw new FormulaError("This formula is too long once it is written out for BigQuery", node.position);
    }
    const fallbacks = args.map((arg, i) => `COALESCE(${[arg, ...args.filter((_, j) => j !== i)].join(", ")})`);
    return { sql: `${name}(${fallbacks.join(", ")})`, type };
  };
}

/** Formula dates are TIMESTAMPs: the compiler turns DATE and DATETIME columns into them. */
const functions = functionsByName({
  power: builtin("SAFE.POWER", "number", ["number", "number"]),
  greatest: bigqueryExtremum("GREATEST"),
  least: bigqueryExtremum("LEAST"),
  concat: (node, compile) => {
    checkArity(node, 1, Infinity);
    const args = node.args.map((expression) => {
      const value = compile(expression);
      requireType(value.type, "text", expression.position);
      return `COALESCE(${value.sql}, '')`;
    });
    return { sql: `CONCAT(${args.join(", ")})`, type: "text" };
  },
  // BigQuery's TRIM also removes tabs, line breaks and other whitespace; DuckDB's and PostgreSQL's, spaces only.
  trim: scalar("text", ["text"], ([value]) => `TRIM(${value}, ' ')`),
  left: builtin("LEFT", "text", ["text", "integer"]),
  right: builtin("RIGHT", "text", ["text", "integer"]),
  substring: builtin("SUBSTR", "text", ["text", "integer"], ["integer"]),
  contains: scalar("boolean", ["text", "text"], ([value, part]) => `(STRPOS(${value}, ${part}) > 0)`),
  startsWith: builtin("STARTS_WITH", "boolean", ["text", "text"]),
  endsWith: builtin("ENDS_WITH", "boolean", ["text", "text"]),
  regexMatch: builtin("REGEXP_CONTAINS", "boolean", ["text", "text"]),
  regexExtract: "BigQuery's REGEXP_EXTRACT returns the first capture group, not the whole match.",
  year: extract("YEAR"),
  quarter: extract("QUARTER"),
  month: extract("MONTH"),
  week: extract("ISOWEEK"),
  day: extract("DAY"),
  // DuckDB numbers Sunday 0 to Saturday 6; BigQuery 1 to 7.
  dayOfWeek: scalar("number", ["date"], ([value]) => `(EXTRACT(DAYOFWEEK FROM ${value}) - 1)`),
  dateTrunc: scalar("date", ["date", "text"], ([value], node) => `TIMESTAMP_TRUNC(${value}, ${BIGQUERY_DATE_UNITS[dateUnit(node, 1)]})`),
  dateAdd: scalar("date", ["date", "integer", "text"], ([value, amount], node) => {
    const unit = dateUnit(node, 2);
    if (TIMESTAMP_UNITS.has(unit)) return `TIMESTAMP_ADD(${value}, INTERVAL ${amount} ${BIGQUERY_DATE_UNITS[unit]})`;
    if (unit === "week") return `TIMESTAMP_ADD(${value}, INTERVAL ((${amount}) * 7) DAY)`;
    return `TIMESTAMP(DATETIME_ADD(DATETIME(${value}), INTERVAL ${amount} ${BIGQUERY_DATE_UNITS[unit]}))`;
  }),
  dateDiff: scalar("number", ["date", "date", "text"], ([start, end], node) =>
    `DATETIME_DIFF(DATETIME(${end}), DATETIME(${start}), ${BIGQUERY_DATE_UNITS[dateUnit(node, 2)]})`),
  today: "the date would change the query text every day; resolving it to a fixed date is not built yet.",
  now: "the time would change the query text on every run, so BigQuery's result cache could never serve it.",
  number: numberFrom((value) => `SAFE_CAST(${value} AS FLOAT64)`),
  // A TIMESTAMP's text ends in "+00"; a DATETIME's doesn't, as in DuckDB and PostgreSQL. A whole FLOAT64 loses any
  // trailing ".0", as on DuckDB.
  text: textOf({
    number: (value) => `NULLIF(REGEXP_REPLACE(CAST(${value} + 0 AS STRING), r'\\.0$|^[-+]?(?i:inf|nan)$', ''), '')`,
    date: (value) => `CAST(DATETIME(${value}) AS STRING)`,
  }),
  date: scalar("date", ["any"], ([value]) => `SAFE_CAST(${value} AS TIMESTAMP)`),
});

export const bigqueryFormula: FormulaDialect = {
  functions,
  numberColumn: (column) => column,
  negatable: (value) => value,
  leftOperand: (value) => value,
  remainder: () => {
    throw new DialectError("% isn't available on BigQuery sources yet: BigQuery's MOD takes whole numbers only.");
  },
};
