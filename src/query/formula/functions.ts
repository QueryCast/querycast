import type { FieldType } from "../../document/types";
import { duckdbDialect, type SqlDialect } from "../dialect";
import { DialectError } from "../dialectError";
import { builtin, checkArity, dateUnit, requireType, roundHalfAway, sameType, scalar, textOf, type Call, type CompileCall, type CompiledExpression, type CompileExpression, type ExpressionType } from "./calls";
import { FormulaError, type FormulaExpression } from "./parser";

function conditional(node: Call, compile: CompileExpression, dialect: SqlDialect): CompiledExpression {
  if (node.args.length < 2) {
    throw new FormulaError(`${node.name} requires a condition and result`, node.position);
  }

  const branches: string[] = [];
  let type: ExpressionType = "null";
  function result(expr: FormulaExpression): string {
    const value = compile(expr);
    requireType(value.type, type, expr.position);
    if (type === "null") type = value.type;
    return dialect.formula.commonType?.(value.sql, value.type) ?? value.sql;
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

const scalarFunctions: Record<string, CompileCall> = {
  if: conditional,
  case: conditional,
  isNull: scalar("boolean", ["any"], ([value]) => `(${value} IS NULL)`),
  isEmpty: scalar("boolean", ["text"], ([value]) => `(COALESCE(${value}, '') = '')`),
  nullIf: sameType("NULLIF", 2, 2),
  coalesce: sameType("COALESCE", 1),
  abs: builtin("abs", "number", ["number"]),
  round: roundHalfAway((value, places) => `round(${value}${places === undefined ? "" : `, ${places}`})`),
  floor: builtin("floor", "number", ["number"]),
  ceil: builtin("ceil", "number", ["number"]),
  // Nested NULLIFs would write the argument once, but DuckDB evaluates each input twice, so execution time grows exponentially.
  power: scalar("number", ["number", "number"], ([base, exponent]) =>
    `list_filter([power(${base}, ${exponent})], lambda x: isfinite(x))[1]`),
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
  // Nothing extracted gives an empty value, as in Data Studio. DuckDB's regexp_extract gives "" for no match, an empty
  // match and a group that takes no part; Postgres's regexp_substr gives NULL for the first and last.
  regexExtract: scalar("text", ["text", "text"], ([value, pattern, group], _node, dialect) =>
    `NULLIF(regexp_extract(${[value, pattern, group && `CAST(${group} AS ${dialect.types.integer})`].filter(Boolean).join(", ")}), '')`, ["integer"]),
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
  dateDiff: scalar("number", ["date", "date", "text"], ([start, end], node) => {
    const unit = dateUnit(node, 2);
    // DuckDB counts whole weeks elapsed, but unit boundaries crossed for every other unit, as PostgreSQL and BigQuery do.
    if (unit === "week") return `(date_diff('day', date_trunc('week', ${start}), date_trunc('week', ${end})) // 7)`;
    return `date_diff('${unit}', ${start}, ${end})`;
  }),
  today: scalar("date", [], () => "CAST(CURRENT_DATE AS TIMESTAMP)"),
  now: scalar("date", [], () => "LOCALTIMESTAMP"),
  number: scalar("number", ["any"], ([value], _node, dialect) => `TRY_CAST(${value} AS ${dialect.types.double})`),
  // DuckDB writes a whole DOUBLE as "300.0"; PostgreSQL and BigQuery write "300". Adding 0 turns negative zero into
  // zero, as results show it. A number that isn't finite has no text, as it has no value in results.
  text: textOf({ number: (value) => `NULLIF(regexp_replace(CAST(${value} + 0 AS VARCHAR), '\\.0$|^-?(inf|nan)$', ''), '')` }),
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
/** As DuckDB runs them, by lower-cased name. */
export const defaultFunctions: ReadonlyMap<string, CompileCall> = new Map(Object.entries(allFunctions).map(([name, compile]) => [name.toLowerCase(), compile]));
export const formulaFunctionNames: readonly string[] = Object.keys(allFunctions);

export function isAggregateFunctionName(name: string): boolean {
  return aggregateFunctionNames.has(name.toLowerCase());
}

export function compileScalarCall(node: Call, compile: CompileExpression, dialect: SqlDialect = duckdbDialect): CompiledExpression {
  const handler = defaultFunctions.get(node.name);
  if (!handler) throw new FormulaError(`Unknown function ${node.name}`, node.position);
  const override = dialect.formula.functions.get(node.name);
  try {
    if (typeof override === "string") throw new DialectError(`${node.name}() isn't available on ${dialect.label} sources yet: ${override}`);
    return (override ?? handler)(node, compile, dialect);
  } catch (error) {
    // A dialect gap reads like any other formula error, at the function call.
    if (error instanceof DialectError) throw new FormulaError(error.message, node.position);
    throw error;
  }
}
