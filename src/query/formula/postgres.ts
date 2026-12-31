import { builtin, dateUnit, extract, functionsByName, numberFrom, roundHalfAway, scalar, textOf, truncate, type FormulaDialect } from "./calls";

/**
 * A Postgres number in a type that holds its negation: integers as NUMERIC, which stays exact and has no minimum to
 * overflow at; doubles and NUMERIC as they are.
 */
const postgresNumber = (value: string) => `(${value} * CAST(1 AS NUMERIC))`;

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

/**
 * A cast that gives NULL for a value the type can't read, like DuckDB's TRY_CAST. It casts the CASE, not the value:
 * Postgres casts a constant while planning, even in a branch that never runs, and a bad one fails the query.
 */
function postgresTryCast(value: string, type: "DOUBLE PRECISION" | "TIMESTAMP"): string {
  const text = `CAST(${value} AS TEXT)`;
  return `CAST((CASE WHEN pg_input_is_valid(${text}, '${type.toLowerCase()}') THEN ${text} END) AS ${type})`;
}

/** Formula dates are `timestamp` (UTC civil time: every Postgres query runs with the UTC time zone). */
const functions = functionsByName({
  power: builtin("power", "number", ["number", "number"]),
  // Postgres rounds a double half to even. A double's shortest text, read as a NUMERIC, is a tie exactly where the double
  // is one, so NUMERIC rounds it half away from zero.
  round: roundHalfAway((value, places) =>
    `CAST(round(CAST(CAST(${value} AS TEXT) AS NUMERIC)${places === undefined ? "" : `, ${places}`}) AS DOUBLE PRECISION)`),
  abs: scalar("number", ["number"], ([value]) => `abs(${postgresNumber(value!)})`),
  safeDivide: scalar("number", ["number", "number"], ([left, right]) => `(CAST(${left} AS DOUBLE PRECISION) / NULLIF(${right}, 0))`),
  // A negative start counts from the end, as in DuckDB and BigQuery; Postgres's own is a position before the first, and
  // it refuses a negative length, which DuckDB counts backwards. Each form writes every argument once. Postgres's text
  // functions take an int4, and no text is longer than the clamps.
  substring: scalar("text", ["text", "integer"], ([value, start, length], _node, _dialect, [, first, count], aggregated) => {
    const plain = `substring(${[value, int4(start), int4(length)].filter((a) => a !== undefined).join(", ")})`;
    if (first !== undefined && first >= 0 && (length === undefined || (count !== undefined && count >= 0))) return plain;
    if (first !== undefined && first < 0) {
      const k = Math.min(-first, 2_147_483_646);
      if (length === undefined || (count !== undefined && count >= k)) return `"right"(${value}, ${k})`;
      if (count !== undefined && count >= 0) return `"right"("left"(${value}, ${count - k}), ${count})`;
      if (count !== undefined) return `"right"("left"(${value}, ${-k}), ${Math.min(-count, 2_147_483_647)})`;
      // A closed numeric range preserves zero and rejects negative lengths, which would otherwise silently give empty
      // text when slicing the reversed suffix.
      if (aggregated) return `reverse(substring("left"(reverse(${value}), ${k}), ${k + 1} - CAST(upper(numrange(0, ${int4(length)}, '[]')) AS INTEGER)))`;
    }
    // The subqueries below would capture count(*) in their own scope.
    if (aggregated) return plain;
    if (length === undefined) {
      return `(SELECT substring(v, CAST(CASE WHEN p < 0 THEN length(v) + p + 1 ELSE p END AS INTEGER)) FROM (VALUES (${value}, ${start})) AS slice(v, p))`;
    }
    // DuckDB takes the characters between offsets a and a + n, in either order. GREATEST and LEAST skip NULLs.
    return (
      `(SELECT substring(v, CAST(least(lo, 2147483646) AS INTEGER) + 1, CAST(least(hi - lo, 2147483647) AS INTEGER)) ` +
      `FROM (VALUES (${value}, ${start}, ${length})) AS slice(v, p, n), ` +
      `LATERAL (SELECT CASE WHEN p > 0 THEN p - 1 WHEN p < 0 THEN length(v) + p ELSE -1 END AS a) AS origin, ` +
      `LATERAL (SELECT greatest(least(a, a + n), 0) AS lo, greatest(a, a + n, 0) AS hi) AS bounds WHERE p IS NOT NULL AND n IS NOT NULL)`
    );
  }, ["integer"]),
  left: scalar("text", ["text", "integer"], ([value, n]) => `"left"(${value}, ${int4(n)})`),
  right: scalar("text", ["text", "integer"], ([value, n]) => `"right"(${value}, ${int4(n)})`),
  contains: scalar("boolean", ["text", "text"], ([value, part]) => `(strpos(${value}, ${part}) > 0)`),
  endsWith: scalar("boolean", ["text", "text"], ([value, suffix]) => `("right"(${value}, length(${suffix})) = ${suffix})`),
  regexMatch: scalar("boolean", ["text", "text"], ([value, pattern]) => `(${value} ~ ${pattern})`),
  regexExtract: scalar("text", ["text", "text"], ([value, pattern, group]) =>
    `NULLIF(${group === undefined ? `regexp_substr(${value}, ${pattern})` : `regexp_substr(${value}, ${pattern}, 1, 1, '', ${int4(group)})`}, '')`, ["integer"]),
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
  number: numberFrom((value) => postgresTryCast(value, "DOUBLE PRECISION")),
  // Whole numbers and NUMERIC stay exact, without a NUMERIC's trailing zeros ("2.50"). A double is written as DuckDB
  // writes it, except that Postgres switches to an exponent from 1e15 where DuckDB waits until 1e16.
  text: textOf({
    number: (value) => `NULLIF(regexp_replace(CAST(${value} + 0 AS TEXT), '(\\.[0-9]*[1-9])0+$|\\.0+$|^-?(Infinity|NaN)$', '\\1'), '')`,
  }),
  date: scalar("date", ["any"], ([value]) => postgresTryCast(value!, "TIMESTAMP")),
});

export const postgresFormula: FormulaDialect = {
  functions,
  // A real is read through its text, as a local source reads the same value into a double: widening it directly would
  // turn 0.1 into 0.10000000149011612.
  numberColumn: (column, nativeType) => (nativeType === "real" ? `CAST(CAST(${column} AS TEXT) AS DOUBLE PRECISION)` : column),
  negatable: postgresNumber,
  // Postgres works integers out as integers: a division truncates and a SMALLINT product fails past 32,767. Widening the
  // operator, not the column, keeps a column's own type for aggregates and index use.
  leftOperand: (value) => `CAST(${value} AS DOUBLE PRECISION)`,
  truncate,
  // Postgres has `%` for whole and NUMERIC values only.
  remainder: (left, right) => `CAST((CAST(${left} AS NUMERIC) % NULLIF(CAST(${right} AS NUMERIC), 0)) AS DOUBLE PRECISION)`,
};
