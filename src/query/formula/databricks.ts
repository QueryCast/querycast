import { builtin, checkArity, dateUnit, extract, functionsByName, numberFrom, requireType, sameType, scalar, textOf, type CompileCall, type FormulaDialect } from "./calls";

/** In a type that holds the negation of an integer type's minimum. Overflow is an error. */
const exact = (value: string) => `(${value} * CAST(1 AS DECIMAL(1, 0)))`;

/** `body` with each value of `args` written once, however often it reads them as `x.<name>`: a lambda is Databricks's only way to name a value. */
const using = (args: Record<string, string>, body: string) =>
  `transform(array(named_struct(${Object.entries(args).map(([name, sql]) => `'${name}', ${sql}`).join(", ")})), x -> ${body})[0]`;

/** A whole number held between two bounds, still NULL when it is NULL: `greatest` and `least` would skip that. */
const between = (low: number, high: number, sql: string, known?: number) =>
  known === undefined ? using({ n: sql }, `CASE WHEN x.n < ${low} THEN ${low} WHEN x.n > ${high} THEN ${high} ELSE CAST(x.n AS INT) END`) : String(Math.max(low, Math.min(high, known)));

/** Lengths and positions are INTs. No text is as long as the bound, and two of them still add up to an INT. */
const MAX_LENGTH = 1_000_000_000;
const int = (sql: string, known: number | undefined) => between(-MAX_LENGTH, MAX_LENGTH, sql, known);

/** Characters of a date-time's text up to each unit ("2024-01-31 09:30:15.123456"). */
const TEXT_LENGTH: Readonly<Record<string, number>> = { hour: 13, minute: 16, second: 19, millisecond: 23, microsecond: 26 };
const UNIT_MICROS: Readonly<Record<string, number>> = { hour: 3_600_000_000, minute: 60_000_000, second: 1_000_000, millisecond: 1000, microsecond: 1 };

const asDate = (value: string) => `CAST(${value} AS DATE)`;

/** Units are counted from a fixed point on each side: DuckDB counts boundaries crossed, `timestampdiff` whole units elapsed. */
function unitNumber(unit: string, value: string): string {
  if (unit === "year") return `EXTRACT(YEAR FROM ${value})`;
  if (unit === "quarter") return using({ t: value }, "EXTRACT(YEAR FROM x.t) * 4 + EXTRACT(QUARTER FROM x.t)");
  if (unit === "month") return using({ t: value }, "EXTRACT(YEAR FROM x.t) * 12 + EXTRACT(MONTH FROM x.t)");
  if (unit === "week") return `unix_date(trunc(${asDate(value)}, 'WEEK')) / 7`;
  if (unit === "day") return `unix_date(${asDate(value)})`;
  return `floor(unix_micros(CAST(concat(CAST(${value} AS STRING), 'Z') AS TIMESTAMP)) / ${UNIT_MICROS[unit]})`;
}

/** What DuckDB reads as a number. Databricks also takes Java's, such as "12d" and "0x1p3". */
const NUMBER_PATTERN = "'(?i)^\\\\s*[-+]?([0-9]+[.]?[0-9]*(e[-+]?[0-9]+)?|[.][0-9]+(e[-+]?[0-9]+)?|inf(inity)?|nan)\\\\s*\\$'";

const DATE_PATTERN = "'(?s)^\\\\s*[0-9]+-[0-9]+-[0-9].*'";

const args = (min: number, wrap: (value: string) => string, name: string): CompileCall => (node, compile) => {
  checkArity(node, min, Infinity);
  const values = node.args.map((expression) => {
    const value = compile(expression);
    requireType(value.type, "text", expression.position);
    return wrap(value.sql);
  });
  return { sql: `${name}(${values.join(", ")})`, type: "text" };
};

/** `greatest` and `least` skip NULLs, but take at least two arguments. */
const extremum = (name: string): CompileCall => {
  const several = sameType(name, 1);
  return (node, compile, dialect) => {
    if (node.args.length !== 1) return several(node, compile, dialect);
    const { sql, type } = compile(node.args[0]!);
    return { sql: `(${sql})`, type };
  };
};

/** Formula dates are TIMESTAMP_NTZs holding UTC civil time. */
const functions = functionsByName({
  abs: scalar("number", ["number"], ([value]) => `abs(${exact(value!)})`),
  // Digits must be a constant for `round`, which reads a double's shortest text and rounds it half away from zero.
  round: scalar("number", ["number"], ([value, digits], _node, _dialect, [, places]) => {
    if (digits === undefined) return `round(${value})`;
    if (places === undefined) return using({ v: `CAST(${value} AS DOUBLE)`, s: `power(10D, ${between(-308, 22, digits)})` }, "round(x.v * x.s) / x.s");
    if (places <= 0) return `round(${value}, ${int("", places)})`;
    const scale = `1e${Math.min(places, 22)}D`;
    return `(round(CAST(${value} AS DOUBLE) * ${scale}) / ${scale})`;
  }, ["integer"]),
  // As in DuckDB, a power that isn't a finite number is NULL. NaN sorts above infinity.
  power: scalar("number", ["number", "number"], ([base, exponent]) =>
    using({ n: `power(${base}, ${exponent})` }, "CASE WHEN abs(x.n) < CAST('Infinity' AS DOUBLE) THEN x.n END")),
  safeDivide: scalar("number", ["number", "number"], ([left, right]) => `(CAST(${left} AS DOUBLE) / NULLIF(${right}, 0))`),
  greatest: extremum("greatest"),
  least: extremum("least"),
  concat: args(1, (value) => `COALESCE(${value}, '')`, "concat"),
  // DuckDB takes the characters from `a` to `b`, counted from 0 and in either order; what lies before the text counts
  // towards the length.
  substring: scalar("text", ["text", "integer"], ([value, start, length], _node, _dialect, [, first, count]) => {
    const from = int(start!, first);
    if (length === undefined) return `substring(${value}, ${from})`;
    const n = int(length, count);
    if (first !== undefined && first > 0 && count !== undefined && count >= 0) return `substring(${value}, ${from}, ${n})`;
    const a = "(CASE WHEN x.p > 0 THEN x.p - 1 WHEN x.p < 0 THEN length(x.v) + x.p ELSE -1 END)";
    const low = `greatest(least(${a}, ${a} + x.n), 0)`;
    const high = `greatest(${a}, ${a} + x.n, 0)`;
    return using({ v: value!, p: from, n }, `CASE WHEN x.p IS NOT NULL AND x.n IS NOT NULL THEN substring(x.v, ${low} + 1, ${high} - ${low}) END`);
  }, ["integer"]),
  // A negative count leaves that many characters out, as in DuckDB.
  left: scalar("text", ["text", "integer"], ([value, n], _node, _dialect, [, count]) =>
    using({ v: value!, n: int(n!, count) }, "left(x.v, CASE WHEN x.n < 0 THEN greatest(length(x.v) + x.n, 0) ELSE x.n END)")),
  right: scalar("text", ["text", "integer"], ([value, n], _node, _dialect, [, count]) =>
    using({ v: value!, n: int(n!, count) }, "right(x.v, CASE WHEN x.n < 0 THEN greatest(length(x.v) + x.n, 0) ELSE x.n END)")),
  startsWith: builtin("startswith", "boolean", ["text", "text"]),
  endsWith: builtin("endswith", "boolean", ["text", "text"]),
  regexMatch: scalar("boolean", ["text", "text"], ([value, pattern]) => `(${value} RLIKE ${pattern})`),
  // A group the pattern doesn't have is an error, so as many empty ones as asked for follow it.
  regexExtract: scalar("text", ["text", "text"], ([value, pattern, group], _node, _dialect, [, , known]) => {
    if (group === undefined) return `NULLIF(regexp_extract(${value}, ${pattern}, 0), '')`;
    const extracted = (index: string) => `NULLIF(regexp_extract(${value}, concat('(?:', ${pattern}, ')', repeat('()', ${index})), ${index}), '')`;
    return known === undefined ? using({ n: int(group, known) }, extracted("x.n")) : extracted(int(group, known));
  }, ["integer"]),
  year: extract("YEAR"),
  quarter: extract("QUARTER"),
  month: extract("MONTH"),
  week: extract("WEEK"),
  day: extract("DAY"),
  // DuckDB numbers Sunday 0 to Saturday 6; Databricks 1 to 7.
  dayOfWeek: scalar("number", ["date"], ([value]) => `(EXTRACT(DAYOFWEEK FROM ${value}) - 1)`),
  dateTrunc: scalar("date", ["date", "text"], ([value], node) => {
    const unit = dateUnit(node, 1);
    const length = TEXT_LENGTH[unit];
    if (length !== undefined) return `CAST(left(CAST(${value} AS STRING), ${length}) AS TIMESTAMP_NTZ)`;
    return `CAST(${unit === "day" ? asDate(value!) : `trunc(${asDate(value!)}, '${unit.toUpperCase()}')`} AS TIMESTAMP_NTZ)`;
  }),
  dateAdd: scalar("date", ["date", "integer", "text"], ([value, amount], node) =>
    `CAST(timestampadd(${dateUnit(node, 2).toUpperCase()}, ${amount}, ${value}) AS TIMESTAMP_NTZ)`),
  dateDiff: scalar("number", ["date", "date", "text"], ([start, end], node) => {
    const unit = dateUnit(node, 2);
    return `(${unitNumber(unit, end!)} - ${unitNumber(unit, start!)})`;
  }),
  today: scalar("date", [], () => "CAST(CAST(timestampadd(MICROSECOND, unix_micros(current_timestamp()), TIMESTAMP_NTZ '1970-01-01 00:00:00') AS DATE) AS TIMESTAMP_NTZ)"),
  now: scalar("date", [], () => "CAST(timestampadd(MICROSECOND, unix_micros(current_timestamp()), TIMESTAMP_NTZ '1970-01-01 00:00:00') AS TIMESTAMP_NTZ)"),
  number: numberFrom((value) => `TRY_CAST(NULLIF(regexp_extract(CAST(${value} AS STRING), ${NUMBER_PATTERN}, 0), '') AS DOUBLE)`),
  // Databricks writes a double from 10^7, or below 0.001, with an exponent ("1.0E7"); DuckDB from 10^16, or below 0.0001,
  // and another way ("1e+16", "1e-05"). A DECIMAL(38, 22) holds every double in between.
  text: textOf({
    number: (value) => {
      const plain = "CASE WHEN x.s LIKE '%E%' AND abs(CAST(x.s AS DOUBLE)) >= 1e-4D AND abs(CAST(x.s AS DOUBLE)) < 1e16D THEN CAST(CAST(x.s AS DECIMAL(38, 22)) AS STRING) ELSE x.s END";
      const steps = [["^-?(Infinity|NaN)\\$", ""], ["([.][0-9]*?)0+(E|\\$)", "\\$1\\$2"], ["[.](E|\\$)", "\\$1"], ["^-0\\$", "0"], ["E-([5-9])\\$", "e-0\\$1"]];
      const text = steps.reduce((sql, [pattern, by]) => `regexp_replace(${sql}, '${pattern}', '${by}')`, plain);
      return using({ s: `CAST(${value} AS STRING)` }, `NULLIF(replace(replace(${text}, 'E-', 'e-'), 'E', 'e+'), '')`);
    },
  }),
  // Databricks also reads "2024" and "2024-05" as dates.
  date: scalar("date", ["any"], ([value]) => `TRY_CAST(NULLIF(regexp_extract(CAST(${value} AS STRING), ${DATE_PATTERN}, 0), '') AS TIMESTAMP_NTZ)`),
});

export const databricksFormula: FormulaDialect = {
  functions,
  // A FLOAT is read through its text, as a local source reads the same value into a double: widening it directly would
  // turn 0.1 into 0.10000000149011612. The average of a DECIMAL(p, s) keeps only s + 4 decimals.
  numberColumn: (column, nativeType) => {
    const type = nativeType?.toUpperCase();
    return type === "FLOAT" ? `CAST(CAST(${column} AS STRING) AS DOUBLE)` : type?.startsWith("DECIMAL") ? `CAST(${column} AS DOUBLE)` : column;
  },
  negatable: exact,
  leftOperand: (value) => `CAST(${value} AS DOUBLE)`,
  // The cast drops the fraction itself.
  truncate: (value) => value,
  remainder: (left, right) => `(CAST(${left} AS DOUBLE) % NULLIF(${right}, 0))`,
};
