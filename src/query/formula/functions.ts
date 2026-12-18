import type { FieldType } from "../../document/types";
import { DialectError, duckdbDialect, type SqlDialect } from "../dialect";
import { FormulaError, type FormulaExpression } from "./parser";

/** Calculated fields are written out where they are used, so a few that use each other twice could grow without end. */
export const MAX_SQL_LENGTH = 50_000;

type ExpressionType = FieldType | "null";
export type CompiledExpression = {
  sql: string;
  type: ExpressionType;
  aggregate?: boolean;
  /** Position of the first row-level field reference outside any aggregate function. */
  row?: number;
};
type Call = Extract<FormulaExpression, { kind: "call" }>;
type CompileExpression = (node: FormulaExpression) => CompiledExpression;
type CompileCall = (node: Call, compile: CompileExpression, dialect: SqlDialect) => CompiledExpression;

export function requireType(actual: ExpressionType, expected: ExpressionType, position: number): void {
  if (actual !== "null" && expected !== "null" && actual !== expected) {
    throw new FormulaError(`Expected ${expected}, found ${actual}`, position);
  }
}

function conditional(node: Call, compile: CompileExpression): CompiledExpression {
  if (node.args.length < 2) {
    throw new FormulaError(`${node.name} requires a condition and result`, node.position);
  }

  const branches: string[] = [];
  let type: ExpressionType = "null";
  function result(expr: FormulaExpression): string {
    const value = compile(expr);
    requireType(value.type, type, expr.position);
    if (type === "null") type = value.type;
    return value.sql;
  }

  for (let i = 0; i < node.args.length; i += 2) {
    const condition = node.args[i];
    const branch = node.args[i + 1];
    if (!condition) break;
    if (!branch) {
      branches.push(`ELSE ${result(condition)}`);
      break;
    }
    const value = compile(condition);
    requireType(value.type, "boolean", condition.position);
    branches.push(`WHEN ${value.sql} THEN ${result(branch)}`);
  }
  return { sql: `(CASE ${branches.join(" ")} END)`, type };
}

type Parameter = FieldType | "any" | "integer";

function sqlType(type: FieldType, dialect: SqlDialect): string {
  switch (type) {
    case "boolean":
      return dialect.types.boolean;
    case "date":
      return dialect.types.timestamp;
    case "number":
      return dialect.types.double;
    case "text":
      return dialect.types.text;
  }
}

function checkArity(node: Call, min: number, max = min): void {
  if (node.args.length < min || node.args.length > max) {
    const count = min === max ? min : max === Infinity ? `at least ${min}` : `${min} to ${max}`;
    throw new FormulaError(`${node.name} expects ${count} argument(s)`, node.position);
  }
}

function scalar(
  type: FieldType,
  required: readonly Parameter[],
  sql: (args: string[], node: Call, dialect: SqlDialect) => string,
  optional: readonly Parameter[] = [],
): CompileCall {
  const params = [...required, ...optional];
  return (node, compile, dialect) => {
    checkArity(node, required.length, params.length);
    const args = params.flatMap((expected, i) => {
      const expression = node.args[i];
      if (!expression) return [];
      const value = compile(expression);
      if (expected === "any") return value.sql;
      if (expected === "integer") {
        requireType(value.type, "number", expression.position);
        return `CAST(TRUNC(CAST(${value.sql} AS ${dialect.types.double})) AS ${dialect.types.bigint})`;
      }
      requireType(value.type, expected, expression.position);
      return value.type === "null" ? `CAST(${value.sql} AS ${sqlType(expected, dialect)})` : value.sql;
    });
    return { sql: sql(args, node, dialect), type };
  };
}

function builtin(name: string, type: FieldType, required: readonly Parameter[], optional?: readonly Parameter[]): CompileCall {
  return scalar(type, required, (args) => `${name}(${args.join(", ")})`, optional);
}

function sameType(name: string, min: number, max = Infinity): CompileCall {
  return (node, compile) => {
    checkArity(node, min, max);
    let type: ExpressionType = "null";
    const args = node.args.map((expression) => {
      const value = compile(expression);
      requireType(value.type, type, expression.position);
      if (type === "null") type = value.type;
      return value.sql;
    });
    return { sql: `${name}(${args.join(", ")})`, type };
  };
}

const DATE_UNITS = new Set(["year", "quarter", "month", "week", "day", "hour", "minute", "second", "millisecond", "microsecond"]);

function dateUnit(node: Call, index: number): string {
  const argument = node.args[index];
  if (argument?.kind === "literal" && typeof argument.value === "string") {
    const unit = argument.value.toLowerCase();
    if (DATE_UNITS.has(unit)) return unit;
  }
  throw new FormulaError(`Expected a quoted date unit (${[...DATE_UNITS].join(", ")})`, argument?.position ?? node.position);
}

const scalarFunctions: Record<string, CompileCall> = {
  if: conditional,
  case: conditional,
  isNull: scalar("boolean", ["any"], ([value]) => `(${value} IS NULL)`),
  isEmpty: scalar("boolean", ["text"], ([value]) => `(COALESCE(${value}, '') = '')`),
  nullIf: sameType("NULLIF", 2, 2),
  coalesce: sameType("COALESCE", 1),
  abs: builtin("abs", "number", ["number"]),
  round: scalar("number", ["number"], ([value, precision], _node, dialect) =>
    precision === undefined ? `round(${value})` : `round(${value}, CAST(${precision} AS ${dialect.types.integer}))`, ["integer"]),
  floor: builtin("floor", "number", ["number"]),
  ceil: builtin("ceil", "number", ["number"]),
  power: builtin("power", "number", ["number", "number"]),
  sqrt: builtin("sqrt", "number", ["number"]),
  ln: builtin("ln", "number", ["number"]),
  log10: builtin("log10", "number", ["number"]),
  safeDivide: scalar("number", ["number", "number"], ([left, right]) => `(${left} / NULLIF(${right}, 0))`),
  greatest: sameType("greatest", 1),
  least: sameType("least", 1),
  lower: builtin("lower", "text", ["text"]),
  upper: builtin("upper", "text", ["text"]),
  trim: builtin("trim", "text", ["text"]),
  length: builtin("length", "number", ["text"]),
  concat: (node, compile) => {
    checkArity(node, 1, Infinity);
    const args = node.args.map((expression) => {
      const value = compile(expression);
      requireType(value.type, "text", expression.position);
      return value.sql;
    });
    return { sql: `concat(${args.join(", ")})`, type: "text" };
  },
  substring: builtin("substring", "text", ["text", "integer"], ["integer"]),
  left: builtin('"left"', "text", ["text", "integer"]),
  right: builtin('"right"', "text", ["text", "integer"]),
  replace: builtin("replace", "text", ["text", "text", "text"]),
  contains: builtin("contains", "boolean", ["text", "text"]),
  startsWith: builtin("starts_with", "boolean", ["text", "text"]),
  endsWith: builtin("ends_with", "boolean", ["text", "text"]),
  regexMatch: builtin("regexp_matches", "boolean", ["text", "text"]),
  regexExtract: scalar("text", ["text", "text"], ([value, pattern, group], _node, dialect) =>
    group === undefined
      ? `regexp_extract(${value}, ${pattern})`
      : `regexp_extract(${value}, ${pattern}, CAST(${group} AS ${dialect.types.integer}))`, ["integer"]),
  year: builtin("year", "number", ["date"]),
  quarter: builtin("quarter", "number", ["date"]),
  month: builtin("month", "number", ["date"]),
  week: builtin("week", "number", ["date"]),
  day: builtin("day", "number", ["date"]),
  dayOfWeek: builtin("dayofweek", "number", ["date"]),
  dateTrunc: scalar("date", ["date", "text"], ([value], node) =>
    `CAST(date_trunc('${dateUnit(node, 1)}', ${value}) AS TIMESTAMP)`),
  dateAdd: scalar("date", ["date", "integer", "text"], ([value, amount], node) =>
    `date_add(${value}, ${amount} * INTERVAL '1 ${dateUnit(node, 2)}')`),
  dateDiff: scalar("number", ["date", "date", "text"], ([start, end], node) =>
    `date_diff('${dateUnit(node, 2)}', ${start}, ${end})`),
  today: scalar("date", [], () => "CAST(CURRENT_DATE AS TIMESTAMP)"),
  now: scalar("date", [], () => "LOCALTIMESTAMP"),
  number: scalar("number", ["any"], ([value], _node, dialect) => `TRY_CAST(${value} AS ${dialect.types.double})`),
  text: scalar("text", ["any"], ([value], _node, dialect) => dialect.castText(value!)),
  date: scalar("date", ["any"], ([value]) => `TRY_CAST(${value} AS TIMESTAMP)`),
};

/** An aggregate cannot feed another aggregate. Counts return DOUBLE so that ratios divide as numbers. */
function aggregate(
  required: readonly (FieldType | "any")[],
  sql: (args: string[], node: Call, dialect: SqlDialect) => string,
  optional: readonly (FieldType | "any")[] = [],
): CompileCall {
  const params = [...required, ...optional];
  return (node, compile, dialect) => {
    checkArity(node, required.length, params.length);
    const args = node.args.map((expression, i) => {
      const value = compile(expression);
      if (value.aggregate) throw new FormulaError("Aggregate functions cannot be nested", expression.position);
      const expected = params[i] ?? "any";
      if (expected !== "any") requireType(value.type, expected, expression.position);
      return value.sql;
    });
    return { sql: sql(args, node, dialect), type: "number", aggregate: true };
  };
}

function percentileFraction(node: Call): number {
  const argument = node.args[1];
  if (argument?.kind === "literal" && typeof argument.value === "number" && argument.value >= 0 && argument.value <= 1) {
    return argument.value;
  }
  throw new FormulaError("Expected a percentile between 0 and 1", argument?.position ?? node.position);
}

const aggregateFunctions: Record<string, CompileCall> = {
  sum: aggregate(["number"], ([value]) => `SUM(${value})`),
  avg: aggregate(["number"], ([value]) => `AVG(${value})`),
  min: aggregate(["number"], ([value]) => `MIN(${value})`),
  max: aggregate(["number"], ([value]) => `MAX(${value})`),
  count: aggregate([], ([value], _node, d) => `CAST(COUNT(${value ?? "*"}) AS ${d.types.double})`, ["any"]),
  countDistinct: aggregate(["any"], ([value], _node, d) => `CAST(COUNT(DISTINCT ${value}) AS ${d.types.double})`),
  countIf: aggregate(["boolean"], ([condition], _node, d) => `CAST(${d.aggregates.countIf(condition!)} AS ${d.types.double})`),
  sumIf: aggregate(["number", "boolean"], ([value, condition], _node, d) => d.aggregates.sumIf(value!, condition!)),
  avgIf: aggregate(["number", "boolean"], ([value, condition], _node, d) => d.aggregates.avgIf(value!, condition!)),
  median: aggregate(["number"], ([value], _node, d) => d.aggregates.median(value!)),
  percentile: aggregate(["number", "number"], ([value], node, d) => d.aggregates.percentile(value!, percentileFraction(node))),
};

const allFunctions = { ...scalarFunctions, ...aggregateFunctions };
const aggregateFunctionNames = new Set(Object.keys(aggregateFunctions).map((name) => name.toLowerCase()));
const byName = new Map(Object.entries(allFunctions).map(([name, compile]) => [name.toLowerCase(), compile]));
export const formulaFunctionNames: readonly string[] = Object.keys(allFunctions);

export function isAggregateFunctionName(name: string): boolean {
  return aggregateFunctionNames.has(name.toLowerCase());
}

export function compileScalarCall(node: Call, compile: CompileExpression, dialect: SqlDialect = duckdbDialect): CompiledExpression {
  const handler = byName.get(node.name);
  if (!handler) throw new FormulaError(`Unknown function ${node.name}`, node.position);
  const override = (dialect.id === "bigquery" ? bigqueryOverrides : dialect.id === "postgres" ? postgresOverrides : undefined)?.get(node.name);
  try {
    if (typeof override === "string") throw new DialectError(`${node.name}() isn't available on ${dialect.label} sources yet: ${override}`);
    return (override ?? handler)(node, compile, dialect);
  } catch (error) {
    // A dialect gap reads like any other formula error, at the function call.
    if (error instanceof DialectError) throw new FormulaError(error.message, node.position);
    throw error;
  }
}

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

function extract(part: string): CompileCall {
  return scalar("number", ["date"], ([value]) => `EXTRACT(${part} FROM ${value})`);
}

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

/**
 * A string is a function BigQuery sources can't use yet, with the reason. Formula dates are TIMESTAMPs in both dialects
 * (the compiler turns DATE and DATETIME columns into TIMESTAMPs).
 */
const bigqueryOverrides = new Map<string, CompileCall | string>(
  Object.entries<CompileCall | string>({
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
    number: scalar("number", ["any"], ([value]) => `SAFE_CAST(${value} AS FLOAT64)`),
    date: scalar("date", ["any"], ([value]) => `SAFE_CAST(${value} AS TIMESTAMP)`),
  }).map(([name, compile]) => [name.toLowerCase(), compile]),
);

/** Postgres resolves `substring`, `left` and `right` on `integer` only: a `bigint` argument finds no function. */
const int4 = (sql: string | undefined) => (sql === undefined ? undefined : `CAST(${sql} AS INTEGER)`);

/** Seconds in one unit, for differences between two values truncated to that unit. */
const UNIT_SECONDS: Readonly<Record<string, number>> = {
  week: 604_800,
  day: 86_400,
  hour: 3_600,
  minute: 60,
  second: 1,
  millisecond: 0.001,
  microsecond: 0.000_001,
};

/** DuckDB's `date_diff` counts unit boundaries crossed, not whole units elapsed. */
function postgresDateDiff(unit: string, start: string, end: string): string {
  const part = (p: string, v: string) => `EXTRACT(${p} FROM ${v})`;
  const years = `(${part("YEAR", end)} - ${part("YEAR", start)})`;
  if (unit === "year") return years;
  if (unit === "quarter") return `(${years} * 4 + ${part("QUARTER", end)} - ${part("QUARTER", start)})`;
  if (unit === "month") return `(${years} * 12 + ${part("MONTH", end)} - ${part("MONTH", start)})`;
  return `ROUND(EXTRACT(EPOCH FROM date_trunc('${unit}', ${end}) - date_trunc('${unit}', ${start})) / ${UNIT_SECONDS[unit]})`;
}

/** A cast that gives NULL for a value the type can't read, like DuckDB's TRY_CAST. */
function postgresTryCast(value: string, type: "DOUBLE PRECISION" | "TIMESTAMP"): string {
  const text = `CAST(${value} AS TEXT)`;
  return `(CASE WHEN pg_input_is_valid(${text}, '${type.toLowerCase()}') THEN CAST(${text} AS ${type}) END)`;
}

/** Formula dates are `timestamp` (UTC civil time: every Postgres query runs with the UTC time zone). */
const postgresOverrides = new Map<string, CompileCall | string>(
  Object.entries<CompileCall | string>({
    round: scalar("number", ["number"], ([value, precision]) =>
      precision === undefined ? `round(${value})` : `round(CAST(${value} AS NUMERIC), ${int4(precision)})`, ["integer"]),
    safeDivide: scalar("number", ["number", "number"], ([left, right]) => `(CAST(${left} AS DOUBLE PRECISION) / NULLIF(${right}, 0))`),
    substring: scalar("text", ["text", "integer"], ([value, start, length]) =>
      `substring(${[value, int4(start), int4(length)].filter((a) => a !== undefined).join(", ")})`, ["integer"]),
    left: scalar("text", ["text", "integer"], ([value, n]) => `"left"(${value}, ${int4(n)})`),
    right: scalar("text", ["text", "integer"], ([value, n]) => `"right"(${value}, ${int4(n)})`),
    contains: scalar("boolean", ["text", "text"], ([value, part]) => `(strpos(${value}, ${part}) > 0)`),
    endsWith: scalar("boolean", ["text", "text"], ([value, suffix]) => `("right"(${value}, length(${suffix})) = ${suffix})`),
    regexMatch: scalar("boolean", ["text", "text"], ([value, pattern]) => `(${value} ~ ${pattern})`),
    regexExtract: scalar("text", ["text", "text"], ([value, pattern, group]) =>
      group === undefined ? `regexp_substr(${value}, ${pattern})` : `regexp_substr(${value}, ${pattern}, 1, 1, '', ${int4(group)})`, ["integer"]),
    year: extract("YEAR"),
    quarter: extract("QUARTER"),
    month: extract("MONTH"),
    week: extract("WEEK"),
    day: extract("DAY"),
    dayOfWeek: extract("DOW"),
    dateAdd: scalar("date", ["date", "integer", "text"], ([value, amount], node) => {
      const unit = dateUnit(node, 2);
      const [n, step] = unit === "quarter" ? [`(${amount}) * 3`, "month"] : [amount, unit];
      return `(${value} + ${n} * INTERVAL '1 ${step}')`;
    }),
    dateDiff: scalar("number", ["date", "date", "text"], ([start, end], node) => postgresDateDiff(dateUnit(node, 2), start!, end!)),
    number: scalar("number", ["any"], ([value]) => postgresTryCast(value!, "DOUBLE PRECISION")),
    date: scalar("date", ["any"], ([value]) => postgresTryCast(value!, "TIMESTAMP")),
  }).map(([name, compile]) => [name.toLowerCase(), compile]),
);
