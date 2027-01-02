import { DialectError } from "../dialectError";
import { snowflakeCivil, snowflakeString, snowflakeWeek } from "../snowflakeSql";
import { builtin, checkArity, concatSkippingNulls, dateUnit, extract, functionsByName, requireType, roundHalfAway, sameType, scalar, textOf, truncate, type Call, type CompileCall, type ExpressionType, type FormulaDialect } from "./calls";
import { aggregate } from "./functions";

const double = (value: string) => `CAST(${value} AS DOUBLE)`;

/** No Snowflake text is longer, and its text functions take no larger number. */
const MAX_TEXT = 134_217_728;
const clamp = (n: number) => Math.min(n, MAX_TEXT);

/**
 * A pattern written for RE2, as Snowflake's POSIX functions take it: leading flags such as `(?i)` become their parameters.
 * Snowflake would read other `(?…)` groups and lazy repeats as something else, so they are refused.
 */
export function snowflakePattern(pattern: string): { pattern: string; parameters: string } {
  const flags = /^\(\?([ims]+)\)/.exec(pattern);
  const body = flags ? pattern.slice(flags[0].length) : pattern;
  const parts = body.replace(/\\[\s\S]/g, "").replace(/\[\^?\]?[^\]]*\]/g, "");
  if (parts.includes("(?")) throw new DialectError("Snowflake patterns can't use (?…) groups. Use plain ( ) groups, or (?i) at the start to ignore case.");
  if (/[*+?}]\?/.test(parts)) throw new DialectError("Snowflake patterns can't use lazy repeats such as *? or +?.");
  return { pattern: body, parameters: flags ? `${flags[1]!.includes("i") ? "" : "c"}${flags[1]}` : "c" };
}

/** A pattern written in the formula is translated; one from a field reaches Snowflake as it is. */
function patternArgument(node: Call, sql: string): { sql: string; parameters: string } {
  const argument = node.args[1];
  if (argument?.kind !== "literal" || typeof argument.value !== "string") return { sql, parameters: "c" };
  const { pattern, parameters } = snowflakePattern(argument.value);
  return { sql: snowflakeString(pattern), parameters };
}

/** Counts from the end. Reversing keeps text shorter than `skip` empty, where SUBSTR would start over at its beginning. */
const fromEnd = (value: string, skip: number, count?: number) =>
  `REVERSE(SUBSTR(REVERSE(${value}), ${clamp(skip) + 1}${count === undefined ? "" : `, ${clamp(count)}`}))`;

/** DuckDB's `substring`: a negative start counts from the end, 0 is one before the first character, a negative length goes backwards. What comes from a field keeps Snowflake's own rules where DuckDB's would need it twice. */
function substring(value: string, start: string, length: string | undefined, first: number | undefined, count: number | undefined): string {
  if (first === undefined) return `SUBSTR(${value}, ${start}${length === undefined ? "" : `, ${length}`})`;
  if (length === undefined) return first < 0 ? `RIGHT(${value}, ${clamp(-first)})` : `SUBSTR(${value}, ${clamp(Math.max(first, 1))})`;
  if (count === undefined) {
    if (first < 0) {
      const k = clamp(-first);
      // The text's last k characters, without those after the slice. A negative length leaves nothing.
      return `REVERSE(SUBSTR(LEFT(REVERSE(${value}), ${k}), GREATEST(${k + 1} - ${length}, 1)))`;
    }
    return first === 0 ? `SUBSTR(${value}, 1, ${length} - 1)` : `SUBSTR(${value}, ${clamp(first)}, ${length})`;
  }
  if (first < 0) {
    const k = -first;
    if (count < 0) return fromEnd(value, k, -count);
    return count >= k ? `RIGHT(${value}, ${clamp(k)})` : fromEnd(value, k - count, count);
  }
  const from = Math.max(count < 0 ? first + count : first, 1);
  const end = count < 0 ? first : first + count;
  return `SUBSTR(${value}, ${clamp(from)}, ${clamp(Math.max(end - from, 0))})`;
}

function extremum(name: "GREATEST" | "LEAST"): CompileCall {
  return (node, compile) => {
    checkArity(node, 1, Infinity);
    let type: ExpressionType = "null";
    const args = node.args.map((expression) => {
      const value = compile(expression);
      requireType(value.type, type, expression.position);
      if (type === "null") type = value.type;
      // Mixed number types would otherwise share one scale.
      return value.type === "number" ? double(value.sql) : value.sql;
    });
    return { sql: `${name}_IGNORE_NULLS(${args.join(", ")})`, type };
  };
}

/** Formula dates are TIMESTAMP_NTZ in UTC. */
const functions = functionsByName({
  coalesce: (node, compile, dialect) => {
    if (node.args.length !== 1) return sameType("COALESCE", 1)(node, compile, dialect);
    const { sql, type } = compile(node.args[0]!);
    return { sql: `(${sql})`, type };
  },
  // Snowflake takes at most 38 places either way.
  round: roundHalfAway((value, places) => `ROUND(${value}${places === undefined ? "" : `, GREATEST(-38, LEAST(38, ${places}))`})`),
  power: builtin("POWER", "number", ["number", "number"]),
  log10: scalar("number", ["number"], ([value]) => `LOG(10, ${value})`),
  safeDivide: scalar("number", ["number", "number"], ([left, right]) => `(${double(left!)} / NULLIF(${right}, 0))`),
  greatest: extremum("GREATEST"),
  least: extremum("LEAST"),
  concat: concatSkippingNulls,
  substring: scalar("text", ["text", "integer"], ([value, start, length], _node, _dialect, [, first, count]) =>
    substring(value!, start!, length, first, count), ["integer"]),
  left: scalar("text", ["text", "integer"], ([value, n], _node, _dialect, [, count]) =>
    count !== undefined && count < 0 ? fromEnd(value!, -count) : `LEFT(${value}, ${count === undefined ? n : clamp(count)})`),
  right: scalar("text", ["text", "integer"], ([value, n], _node, _dialect, [, count]) =>
    count !== undefined && count < 0 ? `SUBSTR(${value}, ${clamp(-count) + 1})` : `RIGHT(${value}, ${count === undefined ? n : clamp(count)})`),
  startsWith: builtin("STARTSWITH", "boolean", ["text", "text"]),
  endsWith: builtin("ENDSWITH", "boolean", ["text", "text"]),
  // REGEXP_LIKE matches only the whole text.
  regexMatch: scalar("boolean", ["text", "text"], ([value, sql], node) => {
    const pattern = patternArgument(node, sql!);
    return `(REGEXP_INSTR(${value}, ${pattern.sql}, 1, 1, 0, '${pattern.parameters}') > 0)`;
  }),
  regexExtract: scalar("text", ["text", "text"], ([value, sql, group], node, _dialect, [, , number]) => {
    const pattern = patternArgument(node, sql!);
    const extracted = group === undefined || number === 0 ? `'${pattern.parameters}'` : `'${pattern.parameters}e', ${group}`;
    return `NULLIF(REGEXP_SUBSTR(${value}, ${pattern.sql}, 1, 1, ${extracted}), '')`;
  }, ["integer"]),
  // The average of a NUMBER keeps only a few decimals.
  avg: aggregate(["number"], ([value]) => `AVG(${double(value!)})`),
  // WEEK and DAYOFWEEK follow the account's settings; the ISO parts don't. ISO's Sunday is 7, DuckDB's 0.
  week: extract("WEEKISO"),
  dayOfWeek: scalar("number", ["date"], ([value]) => `MOD(EXTRACT(DAYOFWEEKISO FROM ${value}), 7)`),
  dateTrunc: scalar("date", ["date", "text"], ([value], node) => {
    const unit = dateUnit(node, 1);
    return unit === "week" ? `CAST(${snowflakeWeek(value!)} AS TIMESTAMP_NTZ)` : `DATE_TRUNC('${unit}', ${value})`;
  }),
  dateAdd: scalar("date", ["date", "integer", "text"], ([value, amount], node) => `DATEADD(${dateUnit(node, 2)}, ${amount}, ${value})`),
  dateDiff: scalar("number", ["date", "date", "text"], ([start, end], node) => {
    const unit = dateUnit(node, 2);
    return unit === "week" ? `(DATEDIFF(day, ${snowflakeWeek(start!)}, ${snowflakeWeek(end!)}) / 7)` : `DATEDIFF(${unit}, ${start}, ${end})`;
  }),
  today: scalar("date", [], () => "CAST(CAST(SYSDATE() AS DATE) AS TIMESTAMP_NTZ)"),
  now: scalar("date", [], () => "SYSDATE()"),
  // TRY_TO_DOUBLE takes text only.
  number: (node, compile) => {
    checkArity(node, 1);
    const { sql, type } = compile(node.args[0]!);
    if (type === "number" || type === "null") return { sql: double(sql), type: "number" };
    if (type === "boolean") return { sql: double(`CAST(${sql} AS INTEGER)`), type: "number" };
    return { sql: `TRY_TO_DOUBLE(TRIM(CAST(${sql} AS VARCHAR)))`, type: "number" };
  },
  text: textOf({
    // Without a NUMBER's trailing zeros ("2.50"). Adding 0 turns negative zero into zero.
    number: (value) => `NULLIF(REGEXP_REPLACE(CAST(${value} + 0 AS VARCHAR), '([.][0-9]*[1-9])0+$|[.]0+$|^-?([iI]nf|[iI]nfinity|[nN]a[nN])$', '\\\\1'), '')`,
    // Six digits are always written, so only the fraction loses zeros.
    date: (value) => `RTRIM(RTRIM(TO_CHAR(${value}, 'YYYY-MM-DD HH24:MI:SS.FF6'), '0'), '.')`,
  }),
  // Snowflake reads text holding a whole number as seconds since 1970, so only text that starts like an ISO date is read.
  date: (node, compile) => {
    checkArity(node, 1);
    const { sql, type } = compile(node.args[0]!);
    if (type === "date") return { sql, type };
    const text = `REGEXP_SUBSTR(CAST(${sql} AS VARCHAR), '^ *[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}.*$')`;
    return { sql: snowflakeCivil(`TRY_TO_TIMESTAMP_TZ(${text}, 'AUTO')`, "TIMESTAMP"), type: "date" };
  },
});

export const snowflakeFormula: FormulaDialect = {
  functions,
  numberColumn: (column) => column,
  negatable: (value) => value,
  // A NUMBER division keeps few decimals, and a product can pass 38 digits.
  leftOperand: double,
  truncate,
  remainder: (left, right) => `MOD(${double(left)}, NULLIF(${double(right)}, 0))`,
};
