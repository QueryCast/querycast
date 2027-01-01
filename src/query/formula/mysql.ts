import { DialectError } from "../dialectError";
import { builtin, concatSkippingNulls, dateUnit, extract, extremum, functionsByName, numberFrom, roundHalfAway, scalar, textOf, type FormulaDialect } from "./calls";

/** The day a value falls on. `CAST(… AS DATE)` would round 23:59:59.5 up to the next one. */
export const mysqlDay = (value: string) => `DATE(${value})`;

/** `first`: the weekday weeks start on, counted from Saturday as `TO_DAYS(…) MOD 7` does. */
export const mysqlWeek = (value: string, first: 0 | 1 | 2) =>
  `FROM_DAYS((TO_DAYS(${value})${first === 0 ? "" : ` - ${first}`}) DIV 7 * 7${first === 0 ? "" : ` + ${first}`})`;

/** The first day of the `size` months a value falls in, where one such period starts in month `start`. */
export function mysqlMonths(value: string, size: 1 | 3 | 12, start = 1): string {
  const epoch = `DATE '1000-${String(start).padStart(2, "0")}-01'`;
  const months = `TIMESTAMPDIFF(MONTH, ${epoch}, ${value})`;
  return `(${epoch} + INTERVAL ${size === 1 ? months : `(${months} DIV ${size} * ${size})`} MONTH)`;
}

const TIME_FORMATS: Readonly<Record<string, string>> = {
  hour: "%Y-%m-%d %H:00:00",
  minute: "%Y-%m-%d %H:%i:00",
  second: "%Y-%m-%d %H:%i:%s",
};

function truncated(unit: string, value: string): string {
  switch (unit) {
    case "year":
      return mysqlMonths(value, 12);
    case "quarter":
      return mysqlMonths(value, 3);
    case "month":
      return mysqlMonths(value, 1);
    case "week":
      return mysqlWeek(value, 2);
    case "day":
      return mysqlDay(value);
    case "millisecond":
      return `LEFT(DATE_FORMAT(${value}, '%Y-%m-%d %H:%i:%s.%f'), 23)`;
    case "microsecond":
      return value;
    default:
      return `DATE_FORMAT(${value}, '${TIME_FORMATS[unit]}')`;
  }
}

/** A start or length known while compiling keeps the text written once; one from a field writes it twice. */
function endOf(side: "LEFT" | "RIGHT", value: string, n: string, known: number | undefined): string {
  const dropping = (count: string) =>
    side === "RIGHT" ? `SUBSTRING(${value}, 1 + ${count})` : `REVERSE(SUBSTRING(REVERSE(${value}), 1 + ${count}))`;
  if (known !== undefined) return known >= 0 ? `${side}(${value}, ${known})` : dropping(String(-known));
  return `IF(${n} < 0, ${dropping(`ABS(${n})`)}, ${side}(${value}, ${n}))`;
}

/** Whole text that is a number, as DuckDB's TRY_CAST reads it. A CAST alone reads "12 apples" as 12. */
const NUMBER = "^\\\\s*[-+]?([0-9]+\\\\.?[0-9]*|\\\\.[0-9]+)([eE][-+]?[0-9]+)?\\\\s*$";
const DATE = "^\\\\s*[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}(:[0-9]{2}(\\\\.[0-9]{1,6})?)?([-+][0-9]{2}:[0-9]{2})?)?(?=Z?\\\\s*$)";

/** A CAST clamps a number past the range of a double to its largest. */
const mysqlNumber = (value: string) =>
  `NULLIF(NULLIF(CAST(REGEXP_SUBSTR(CONCAT(${value}), '${NUMBER}') AS DOUBLE), 1.7976931348623157e308), -1.7976931348623157e308)`;

/** As DuckDB writes a number: no trailing zeros, and a sign and two digits in an exponent. */
const numberText = (value: string) =>
  `REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(CONCAT(${value} + 0), '(\\\\.[0-9]*[1-9])0+$|\\\\.0*$', '$1'), 'e([0-9])', 'e+$1'), 'e([-+])([0-9])$', 'e$10$2')`;

/** Half away from zero, which only DECIMAL rounds to: a double is read through its shortest text. */
const mysqlRound = roundHalfAway((value, places) => `CAST(ROUND(CAST(${value} AS DECIMAL(65,17))${places === undefined ? "" : `, ${places}`}) AS DOUBLE)`);

/** Whole numbers as DECIMAL, which holds the negation of every BIGINT; doubles stay doubles. */
const negatable = (value: string) => `(${value} * CAST(1 AS DECIMAL))`;

/** Formula dates are DATETIMEs (UTC civil time: every MySQL query runs in the UTC time zone). */
const functions = functionsByName({
  power: builtin("POW", "number", ["number", "number"]),
  round: mysqlRound,
  abs: scalar("number", ["number"], ([value]) => `ABS(${negatable(value!)})`),
  safeDivide: scalar("number", ["number", "number"], ([left, right]) => `(CAST(${left} AS DOUBLE) / NULLIF(${right}, 0))`),
  greatest: extremum("GREATEST"),
  least: extremum("LEAST"),
  length: builtin("CHAR_LENGTH", "number", ["text"]),
  concat: concatSkippingNulls,
  // Position 0 is the one before the first character, and a negative start counts from the end, as in DuckDB.
  substring: scalar("text", ["text", "integer"], ([value, start, length], _node, _dialect, [, first, count]) => {
    if (first === undefined || first > 0) return `SUBSTRING(${[value, start, length].filter((a) => a !== undefined).join(", ")})`;
    if (first === 0) return length === undefined ? value! : `SUBSTRING(${value}, 1, ${count === undefined ? `${length} - 1` : count - 1})`;
    const k = -first;
    if (length === undefined || (count !== undefined && count >= k)) return `RIGHT(${value}, ${k})`;
    if (count !== undefined && count >= 0) return `REVERSE(SUBSTRING(REVERSE(${value}), ${k - count + 1}, ${count}))`;
    if (count !== undefined) return `REVERSE(SUBSTRING(REVERSE(${value}), ${k + 1}, ${-count}))`;
    // In reversed text the slice ends at k for positive lengths and starts just after k for negative ones.
    return `REVERSE(SUBSTRING(REVERSE(${value}), ${k + 1} - LEAST(GREATEST(${length}, 0), ${k}), IF(${length} < 0, -${length}, LEAST(${length}, ${k}))))`;
  }, ["integer"]),
  left: scalar("text", ["text", "integer"], ([value, n], _node, _dialect, [, known]) => endOf("LEFT", value!, n!, known)),
  right: scalar("text", ["text", "integer"], ([value, n], _node, _dialect, [, known]) => endOf("RIGHT", value!, n!, known)),
  // These compare by the text's collation, as filters and groups do.
  contains: scalar("boolean", ["text", "text"], ([value, part]) => `(LOCATE(${part}, ${value}) > 0)`),
  startsWith: scalar("boolean", ["text", "text"], ([value, prefix]) => `(LOCATE(${prefix}, ${value}) = 1)`),
  endsWith: scalar("boolean", ["text", "text"], ([value, suffix]) => `(LOCATE(REVERSE(${suffix}), REVERSE(${value})) = 1)`),
  // MySQL refuses an empty pattern, which a field may hold. An empty group in front matches the same.
  regexMatch: scalar("boolean", ["text", "text"], ([value, pattern]) => `REGEXP_LIKE(${value}, CONCAT('(?:)', ${pattern}), 'c')`),
  // Replacing the whole text by the group gives the group alone; the second branch matches where the pattern doesn't,
  // and the empty groups in the last one give a group the pattern lacks no text instead of an error.
  regexExtract: scalar("text", ["text", "text"], ([value, pattern, group], _node, _dialect, [, , known]) => {
    if (group !== undefined && !(known !== undefined && known >= 0 && known <= 99)) {
      throw new DialectError("On MySQL sources, regexExtract needs its group as a written number from 0 to 99.");
    }
    if (known) return `NULLIF(REGEXP_REPLACE(${value}, CONCAT('^(?s:.*?)(?:', ${pattern}, ')(?s:.*)$|^(?s:.*)$|${"()".repeat(known)}'), '$${known}', 1, 0, 'c'), '')`;
    return `NULLIF(REGEXP_SUBSTR(${value}, CONCAT('(?:)', ${pattern}), 1, 1, 'c'), '')`;
  }, ["integer"]),
  year: extract("YEAR"),
  quarter: extract("QUARTER"),
  month: extract("MONTH"),
  // Mode 3 is ISO 8601's week.
  week: scalar("number", ["date"], ([value]) => `WEEK(${value}, 3)`),
  day: extract("DAY"),
  // DuckDB numbers Sunday 0 to Saturday 6; MySQL 1 to 7.
  dayOfWeek: scalar("number", ["date"], ([value]) => `(DAYOFWEEK(${value}) - 1)`),
  dateTrunc: scalar("date", ["date", "text"], ([value], node) => `CAST(${truncated(dateUnit(node, 1), value!)} AS DATETIME(6))`),
  dateAdd: scalar("date", ["date", "integer", "text"], ([value, amount], node) => {
    const unit = dateUnit(node, 2);
    return unit === "millisecond" ? `(${value} + INTERVAL (${amount} * 1000) MICROSECOND)` : `(${value} + INTERVAL ${amount} ${unit.toUpperCase()})`;
  }),
  // DuckDB's `date_diff` counts unit boundaries crossed, not whole units elapsed.
  dateDiff: scalar("number", ["date", "date", "text"], ([start, end], node) => {
    const unit = dateUnit(node, 2);
    const between = (counted: string) => `TIMESTAMPDIFF(${counted}, ${truncated(unit, start!)}, ${truncated(unit, end!)})`;
    return unit === "millisecond" ? `(${between("MICROSECOND")} DIV 1000)` : between(unit.toUpperCase());
  }),
  today: scalar("date", [], () => "CAST(UTC_DATE() AS DATETIME(6))"),
  now: scalar("date", [], () => "UTC_TIMESTAMP(6)"),
  number: numberFrom(mysqlNumber),
  text: textOf({
    number: numberText,
    boolean: (value) => `ELT(1 + (${value}), 'false', 'true')`,
    date: (value) => `REGEXP_REPLACE(CONCAT(${value}), '(\\\\.[0-9]*[1-9])0+$|\\\\.0+$', '$1')`,
  }),
  // A bare CAST reads far more shapes than ISO dates, such as 20240102 and 24-1-2.
  date: scalar("date", ["any"], ([value]) => `CAST(TRIM(REGEXP_SUBSTR(CONCAT(${value}), '${DATE}')) AS DATETIME(6))`),
});

export const mysqlFormula: FormulaDialect = {
  functions,
  // A FLOAT prints 6 digits, and widened directly 0.1 turns into 0.10000000149011612. Its printed text is the value a
  // local source would hold when it reads back as the same FLOAT.
  numberColumn: (column, nativeType) =>
    nativeType === "float" ? `IF(CAST(CONCAT(${column}) AS FLOAT) = ${column}, CAST(CONCAT(${column}) AS DOUBLE), CAST(${column} AS DOUBLE))` : column,
  negatable,
  leftOperand: (value) => `CAST(${value} AS DOUBLE)`,
  truncate: (value) => `TRUNCATE(${value}, 0)`,
  // NULL when `right` is 0.
  remainder: (left, right) => `(${left} % ${right})`,
};
