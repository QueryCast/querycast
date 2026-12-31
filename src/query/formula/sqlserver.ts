import { DialectError } from "../dialectError";
import { conditionOf, dateUnit, functionsByName, roundHalfAway, scalar, textOf, valueOf, type CompileCall, type CompiledExpression, type CompileExpression, type FormulaDialect } from "./calls";
import { defaultFunctions } from "./functions";

/** SQL Server has no boolean type: a comparison can't be selected or compared, and a `bit` is no condition. */
export const sqlserverAsBoolean = (condition: string) => `(CASE WHEN ${condition} THEN 1 WHEN NOT ${condition} THEN 0 END)`;

export const sqlserverBooleans = {
  condition: (value: string) => `(${value} = 1)`,
  notTrue: (condition: string) => `(CASE WHEN ${condition} THEN 1 ELSE 0 END = 0)`,
  never: "(1 = 0)",
};

/**
 * The first day of the period a value falls in, for periods of `size` months or days that start at `anchor`. Counting
 * from there keeps 0001-01-01 and 9999-12-31, which many tables hold for "no date", inside the range of a DATE.
 */
export const sqlserverPeriod = (unit: "month" | "day", size: number, anchor: string, value: string) =>
  `DATEADD(${unit}, DATEDIFF(${unit}, '${anchor}', ${value}) / ${size} * ${size}, CAST('${anchor}' AS DATE))`;

/** `iso_week` starts on Monday whatever the session's settings. */
const datePart = (unit: string) => (unit === "week" ? "iso_week" : unit);
const truncated = (unit: string, value: string) => `DATETRUNC(${datePart(unit)}, ${value})`;

/** For a function that looks at an argument again: compiling it each time would double the work at every level of nesting. */
function compiledOnce(compile: CompileExpression): CompileExpression {
  const done = new Map<Parameters<CompileExpression>[0], CompiledExpression>();
  return (node) => {
    const value = done.get(node) ?? compile(node);
    done.set(node, value);
    return value;
  };
}

const float = (value: string) => `CAST(${value} AS FLOAT)`;
/** LEN leaves out trailing spaces. */
const lengthPlusOne = (value: string) => `LEN(${value} + N'|')`;

/** Formula booleans are conditions, except where a function returns or compares them. */
const onValues = (name: string, returns: "condition" | "same" = "same"): CompileCall => (node, compile, dialect) => {
  const result = defaultFunctions.get(name)!(
    node,
    (argument) => {
      const value = compile(argument);
      return { ...value, sql: valueOf(value, dialect) };
    },
    dialect,
  );
  return returns === "same" && result.type === "boolean" ? { ...result, sql: sqlserverBooleans.condition(result.sql) } : result;
};

const conditional: CompileCall = (node, compile, dialect) => {
  const result = defaultFunctions.get("if")!(
    node,
    (argument) => {
      const value = compile(argument);
      const i = node.args.indexOf(argument);
      return { ...value, sql: i % 2 === 0 && i + 1 < node.args.length ? conditionOf(value, dialect) : valueOf(value, dialect) };
    },
    dialect,
  );
  return result.type === "boolean" ? { ...result, sql: sqlserverBooleans.condition(result.sql) } : result;
};

/** SQL Server's own functions take two arguments or more. */
const oneArgument = (name: string): CompileCall => (node, compile, dialect) => {
  if (node.args.length === 1) {
    const value: CompiledExpression = compile(node.args[0]!);
    return value;
  }
  return onValues(name)(node, compile, dialect);
};

const extract = (part: string) => scalar("number", ["date"], ([value]) => float(`DATEPART(${part}, ${value})`));

/** Without an exponent a number is a DECIMAL. */
const sqlFloat = (value: number) => (String(value).includes("e") ? String(value) : `${value}e0`);

/** A value between two others, and NULL otherwise, without writing it twice. GREATEST passes over NULL. */
const within = (value: string, low: number, high: number) =>
  `NULLIF(NULLIF(LEAST(GREATEST(${value}, ${sqlFloat(low)}), ${sqlFloat(high)}), ${sqlFloat(low)}), ${sqlFloat(high)})`;

/** The largest power of ten a FLOAT holds, and just below 0. */
const LARGEST = 308.2547155599167;
const BELOW_ZERO = -2.3e-308;

/** A power past the range of a FLOAT, and one with no real result, fail the query here; DuckDB's give no value. An exponent from a field keeps that, as telling would take both arguments twice. */
const power: CompileCall = (node, compileArgument, dialect) => {
  const compile = compiledOnce(compileArgument);
  const { sql, type } = scalar("number", ["number", "number"], ([base, exponent]) => `POWER(${base}, ${exponent})`)(node, compile, dialect);
  const n = compile(node.args[1]!).constant;
  if (n === undefined) return { sql, type };
  const base = compile(node.args[0]!).sql;
  if (n === 0) return { sql: `POWER(${base}, 0)`, type };
  const size = Math.abs(n);
  const largest = 10 ** (LARGEST / Math.max(size, 1));
  return { sql: `POWER(${within(n < 0 ? `(1e0 / NULLIF(${base}, 0))` : base, Number.isInteger(n) ? -largest : BELOW_ZERO, largest)}, ${sqlFloat(size)})`, type };
};

/** More characters than a text can have. */
const REST = 1_073_741_823;
/** From the end, where the last character is the first. */
const fromEnd = (value: string, start: string, length: string) => `REVERSE(SUBSTRING(REVERSE(${value}), ${start}, ${length}))`;

/** SQL Server refuses a negative length. One from a field gives no value, which takes writing it once. */
const lengthOf = (n: string) => `NULLIF(LEAST(GREATEST(${n}, -1), ${REST}), -1)`;

/** SUBSTRING reads positions before the first as empty and needs a length. Only a start written in the formula counts from the end. */
const substring = scalar("text", ["text", "integer"], ([value, start, length], _node, _dialect, [, first, count]) => {
  if (first !== undefined && first < 0) {
    if (length === undefined) return `RIGHT(${value}, ${-first})`;
    return fromEnd(value!, `${1 - first} - GREATEST(${length}, 0)`, `ABS(${length})`);
  }
  if (length === undefined) return `SUBSTRING(${value}, ${start}, ${REST})`;
  if (count === undefined) return `SUBSTRING(${value}, ${start}, ${lengthOf(length)})`;
  return count < 0 ? `SUBSTRING(${value}, ${start} - ${-count}, ${-count})` : `SUBSTRING(${value}, ${start}, ${count})`;
}, ["integer"]);

/** The first or last `n` characters, or, for a number written in the formula, all but the last or first `-n`. */
const endOf = (side: "LEFT" | "RIGHT") =>
  scalar("text", ["text", "integer"], ([value, n], _node, _dialect, [, known]) => {
    if (known === undefined) return `${side}(${value}, ${lengthOf(n!)})`;
    if (known >= 0) return `${side}(${value}, ${known})`;
    return side === "LEFT" ? fromEnd(value!, `${1 - known}`, `${REST}`) : `SUBSTRING(${value}, ${1 - known}, ${REST})`;
  });

/** Text with LIKE's own characters taken literally. */
const likePart = (part: string) => ["\\", "%", "_", "["].reduce((sql, ch) => `REPLACE(${sql}, N'${ch}', N'\\${ch}')`, part);

/** Reads back as the same number, with 15 digits or 17. */
const numberText = (value: string) => `LOWER(FORMAT(${value}, N'R', N'en-US'))`;

const regexGroup: CompileCall = scalar("text", ["text", "text"], ([value, pattern, group]) =>
  `NULLIF(REGEXP_SUBSTR(${value}, ${pattern}, 1, 1, 'c'${group === undefined ? "" : `, CAST(${group} AS INT)`}), N'')`, ["integer"]);

const functions = functionsByName({
  if: conditional,
  case: conditional,
  coalesce: oneArgument("coalesce"),
  greatest: oneArgument("greatest"),
  least: oneArgument("least"),
  nullIf: onValues("nullif"),
  isNull: onValues("isnull", "condition"),
  // = ignores trailing spaces.
  isEmpty: scalar("boolean", ["text"], ([value]) => `(COALESCE(DATALENGTH(${value}), 0) = 0)`),
  count: onValues("count"),
  countDistinct: onValues("countdistinct"),
  round: roundHalfAway((value, places) => `ROUND(${value}, ${places ?? "0"})`),
  ceil: scalar("number", ["number"], ([value]) => `CEILING(${value})`),
  // A number with no root or logarithm gives no value, as in DuckDB, where SQL Server fails the query. GREATEST passes over NULL.
  sqrt: scalar("number", ["number"], ([value]) => `SQRT(NULLIF(GREATEST(${value}, ${BELOW_ZERO}), ${BELOW_ZERO}))`),
  ln: scalar("number", ["number"], ([value]) => `LOG(NULLIF(GREATEST(${value}, 0e0), 0))`),
  log10: scalar("number", ["number"], ([value]) => `LOG10(NULLIF(GREATEST(${value}, 0e0), 0))`),
  power,
  length: scalar("number", ["text"], ([value]) => float(`${lengthPlusOne(value!)} - 1`)),
  concat: (node, compile, dialect) => {
    const { sql } = defaultFunctions.get("concat")!(node, compile, dialect);
    // CONCAT needs two arguments, and cuts its result at 4,000 characters unless one may be longer.
    return { sql: `${sql.slice(0, -1)}, CAST(N'' AS NVARCHAR(MAX)))`, type: "text" };
  },
  trim: scalar("text", ["text"], ([value]) => `TRIM(${value})`),
  substring,
  left: endOf("LEFT"),
  right: endOf("RIGHT"),
  // These compare by the text's collation, as filters and groups do. CHARINDEX never finds an empty text, so it gets a character in front.
  contains: scalar("boolean", ["text", "text"], ([value, part]) => `(${value} LIKE N'%' + ${likePart(part!)} + N'%' ESCAPE N'\\')`),
  startsWith: scalar("boolean", ["text", "text"], ([value, prefix]) => `(CHARINDEX(N'|' + ${prefix}, N'|' + ${value}) = 1)`),
  endsWith: scalar("boolean", ["text", "text"], ([value, suffix]) => `(CHARINDEX(N'|' + REVERSE(${suffix}), N'|' + REVERSE(${value})) = 1)`),
  // SQL Server 2025 and Azure SQL. An older server's "not a recognized function" becomes a message that says so.
  regexMatch: scalar("boolean", ["text", "text"], ([value, pattern]) => `(REGEXP_INSTR(${value}, ${pattern}, 1, 1, 0, 'c') > 0)`),
  regexExtract: regexGroup,
  year: extract("year"),
  quarter: extract("quarter"),
  month: extract("month"),
  week: extract("iso_week"),
  day: extract("day"),
  // 0001-01-07 was a Sunday. DATEPART's own numbers depend on the session.
  dayOfWeek: scalar("number", ["date"], ([value]) => float(`(DATEDIFF(day, '0001-01-07', ${value}) % 7 + 7) % 7`)),
  dateTrunc: scalar("date", ["date", "text"], ([value], node) => truncated(dateUnit(node, 1), value!)),
  dateAdd: scalar("date", ["date", "integer", "text"], ([value, amount], node) => `DATEADD(${dateUnit(node, 2)}, ${amount}, ${value})`),
  // Counts unit boundaries crossed, as DuckDB does, but its own weeks start on Sunday.
  dateDiff: scalar("number", ["date", "date", "text"], ([start, end], node) => {
    const unit = dateUnit(node, 2);
    if (unit === "week") return float(`DATEDIFF_BIG(day, ${truncated("week", start!)}, ${truncated("week", end!)}) / 7`);
    return float(`DATEDIFF_BIG(${unit}, ${start}, ${end})`);
  }),
  today: scalar("date", [], () => "CAST(CAST(SYSUTCDATETIME() AS DATE) AS DATETIME2)"),
  now: scalar("date", [], () => "SYSUTCDATETIME()"),
  number: (node, compileArgument, dialect) => {
    const compile = compiledOnce(compileArgument);
    const read = scalar("number", ["any"], ([value]) => value!)(node, compile, dialect);
    const value = compile(node.args[0]!);
    if (value.type === "number") return { ...read, sql: value.sql };
    if (value.type === "boolean") return { ...read, sql: float(valueOf(value, dialect)) };
    // An empty text casts to 0.
    return { ...read, sql: `TRY_CAST(NULLIF(${dialect.castText(value.sql)}, N'') AS FLOAT)` };
  },
  text: textOf({
    number: numberText,
    boolean: (value) => `(CASE WHEN ${value} THEN N'true' WHEN NOT ${value} THEN N'false' END)`,
    date: (value) => `FORMAT(${value}, N'yyyy-MM-dd HH:mm:ss.FFFFFF', N'en-US')`,
  }),
  // Style 126 leaves out 01/02/2024, which depends on the session's settings. An empty text converts to 1900-01-01.
  date: (node, compileArgument, dialect) => {
    const compile = compiledOnce(compileArgument);
    const read = scalar("date", ["any"], ([value]) => value!)(node, compile, dialect);
    const value = compile(node.args[0]!);
    if (value.type === "date") return { ...read, sql: value.sql };
    if (value.type === "boolean") throw new DialectError("date() can't read true or false.");
    return { ...read, sql: `CAST(SWITCHOFFSET(TRY_CONVERT(DATETIMEOFFSET, NULLIF(TRIM(${dialect.castText(value.sql)}), N''), 126), '+00:00') AS DATETIME2)` };
  },
});

/** Every number in a formula is a FLOAT and every text an NVARCHAR(MAX): whole numbers would divide to whole numbers, and shorter text is cut at 4,000 characters. */
export const sqlserverFormula: FormulaDialect = {
  functions,
  // A REAL widened directly turns 0.1 into 0.10000000149011612. Its shortest text is the value a local source would hold.
  // CONVERT stops at six digits, and FORMAT, which doesn't, is slow.
  numberColumn: (column, nativeType) => {
    if (nativeType !== "real") return float(column);
    const six = `CONVERT(VARCHAR(40), ${column}, 0)`;
    return `CAST(CASE WHEN CAST(${six} AS REAL) = ${column} THEN ${six} ELSE FORMAT(${column}, 'R', 'en-US') END AS FLOAT)`;
  },
  negatable: (value) => value,
  leftOperand: (value) => value,
  truncate: (value) => value,
  // FLOAT has no %.
  remainder: (left, right) => float(`(CAST(${left} AS DECIMAL(38, 18)) % NULLIF(CAST(${right} AS DECIMAL(38, 18)), 0))`),
};
