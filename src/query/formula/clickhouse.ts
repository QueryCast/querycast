import { clickhouseBaseType } from "../clickhouseTypes";
import { DialectError } from "../dialectError";
import { builtin, checkArity, dateUnit, extract, functionsByName, numberFrom, requireType, roundHalfAway, scalar, textOf, truncate, type FormulaDialect } from "./calls";

/** `body` over values it may use more than once: ClickHouse computes each a single time, and the SQL holds it once. */
function bind(values: Record<string, string>, body: string): string {
  return `arrayMap((${Object.keys(values).join(", ")}) -> ${body}, ${Object.values(values).map((v) => `[${v}]`).join(", ")})[1]`;
}

/** What has no finite result has none, as on a local source. ClickHouse gives NaN or infinity. */
const finite = (value: string) => bind({ v: value }, "if(isFinite(v), v, NULL)");
const double = (value: string) => `CAST(${value} AS Float64)`;

/** ClickHouse rounds a Float64's half to even. */
const HALF_AWAY = "trunc(y) + if(abs(y - trunc(y)) >= 0.5, sign(y), 0)";
function clickhouseRound(value: string, places?: string): string {
  if (places === undefined) return bind({ y: double(value) }, HALF_AWAY);
  const scaled = `if(p < 0, x / power(10, -p), x * power(10, p))`;
  const rounded = bind({ y: scaled }, HALF_AWAY);
  const back = bind({ r: rounded }, "if(p < 0, r * power(10, -p), r / power(10, p))");
  return bind({ x: double(value), p: places }, `if(isNull(p) OR isNull(x), NULL, ${bind({ z: back }, "if(isFinite(z), z, if(p < 0, 0, x))")})`);
}

/** DuckDB's rules: a start of 0 is before the first character, one below 0 counts from the end, and a negative length goes back from it. */
function clickhouseSubstring(value: string, start: string, length: string | undefined): string {
  const from = "multiIf(o > 0, o - 1, o < 0, n + o, 0)";
  const n = "toInt64(lengthUTF8(s))";
  if (length === undefined) return bind({ s: value, o: start }, `if(isNull(o), NULL, ${bind({ n }, `substringUTF8(s, greatest(${from}, 0) + 1)`)})`);
  const cut = bind({ a: from, c: "if(o = 0, greatest(l - 1, 0), l)" }, bind({ f: "greatest(least(a, a + c), 0)" }, "substringUTF8(s, f + 1, greatest(greatest(a, a + c) - f, 0))"));
  return bind({ s: value, o: start, l: length }, `if(isNull(l) OR isNull(o), NULL, ${bind({ n }, cut)})`);
}

/** A Float64 as DuckDB writes it: ClickHouse has no "+" or leading 0 in an exponent, and starts using one later. */
const FLOAT_TEXT = `replaceRegexpOne(multiIf(${[
  "match(s, '^-?\\\\d{17,}$'), concat(replaceRegexpOne(s, '\\\\d', '\\\\0.'), 'e+', toString(length(replaceOne(s, '-', '')) - 1))",
  "match(s, '^-?0\\\\.0000[1-9]'), concat(replaceRegexpOne(s, '0\\\\.0000(.)', '\\\\1.'), 'e-05')",
  "match(s, '^-?0\\\\.00000[1-9]'), concat(replaceRegexpOne(s, '0\\\\.00000(.)', '\\\\1.'), 'e-06')",
  "replaceRegexpOne(replaceRegexpOne(s, 'e(\\\\d)', 'e+\\\\1'), 'e-(\\\\d)$', 'e-0\\\\1')",
].join(", ")}), '\\\\.?0*e', 'e')`;
const numberText = (value: string) =>
  bind({ v: `${value} + 0` }, `if(toTypeName(v) LIKE '%Float%', ${bind({ s: "replaceRegexpOne(toString(v), '^-?(inf|nan)$', '')" }, `NULLIF(${FLOAT_TEXT}, '')`)}, toString(v))`);

/** ClickHouse fails on a group the pattern doesn't have, so these add groups that never match. */
const unusedGroups = (count: number) => `|[^\\\\s\\\\S]${"()".repeat(count)}`;
const MAX_GROUP = 9;

const DATE_TRUNC: Readonly<Record<string, string>> = {
  year: "toStartOfYear",
  quarter: "toStartOfQuarter",
  month: "toStartOfMonth",
  week: "toMonday",
  day: "toStartOfDay",
  hour: "toStartOfHour",
  minute: "toStartOfMinute",
  second: "toStartOfSecond",
  millisecond: "toStartOfMillisecond",
  microsecond: "toStartOfMicrosecond",
};

/** The text of a date DuckDB would read, without a UTC offset, which it ignores. ClickHouse alone would guess at more. */
const DATE_TEXT = "^(\\\\d{4}[-/]\\\\d{1,2}[-/]\\\\d{1,2}(?:[ T]\\\\d{1,2}:\\\\d{1,2}(?::\\\\d{1,2}(?:\\\\.\\\\d+)?)?)?)\\\\s*(?:Z|UTC|[+-]\\\\d{2}(?::?\\\\d{2})?)?$";

/** Formula dates are DateTime64(6, 'UTC'), and formula text is String. */
const functions = functionsByName({
  round: roundHalfAway(clickhouseRound),
  power: scalar("number", ["number", "number"], ([base, exponent]) => finite(`power(${double(base!)}, ${double(exponent!)})`)),
  sqrt: scalar("number", ["number"], ([value]) => finite(`sqrt(${double(value!)})`)),
  // ClickHouse's own ln is approximate, to about 9 digits; its log10 is not. The factor is ln(10).
  ln: scalar("number", ["number"], ([value]) => finite(`log10(${double(value!)}) * 2.302585092994046`)),
  log10: scalar("number", ["number"], ([value]) => finite(`log10(${double(value!)})`)),
  safeDivide: scalar("number", ["number", "number"], ([left, right]) => `(${double(left!)} / NULLIF(${right}, 0))`),
  lower: builtin("lowerUTF8", "text", ["text"]),
  upper: builtin("upperUTF8", "text", ["text"]),
  length: builtin("lengthUTF8", "number", ["text"]),
  // ClickHouse's concat is NULL when any part is.
  concat: (node, compile) => {
    checkArity(node, 1, Infinity);
    const args = node.args.map((expression) => {
      const value = compile(expression);
      requireType(value.type, "text", expression.position);
      return `ifNull(${value.sql}, '')`;
    });
    return { sql: `concat(${args.join(", ")}, '')`, type: "text" };
  },
  substring: scalar("text", ["text", "integer"], ([value, start, length], _node, _dialect, [, first, count]) => {
    const plain = first !== undefined && first > 0 && (length === undefined || (count !== undefined && count >= 0));
    return plain ? `substringUTF8(${[value, start, length].filter((a) => a !== undefined).join(", ")})` : clickhouseSubstring(value!, start!, length);
  }, ["integer"]),
  left: builtin("leftUTF8", "text", ["text", "integer"]),
  right: builtin("rightUTF8", "text", ["text", "integer"]),
  contains: scalar("boolean", ["text", "text"], ([value, part]) => `(position(${value}, ${part}) > 0)`),
  startsWith: builtin("startsWith", "boolean", ["text", "text"]),
  endsWith: builtin("endsWith", "boolean", ["text", "text"]),
  // ClickHouse lets "." match a line break unless told otherwise.
  regexMatch: scalar("boolean", ["text", "text"], ([value, pattern]) => `match(${value}, concat('(?-s)', ${pattern}))`),
  regexExtract: scalar("text", ["text", "text"], ([value, pattern, group], node, _dialect, [, , index]) => {
    const written = node.args[1]!.kind;
    if (written !== "literal" && written !== "parameter") throw new DialectError("ClickHouse takes only a pattern written in the formula, or a parameter.");
    const extra = group === undefined ? "" : `, '${unusedGroups(Math.min(Math.max(index ?? MAX_GROUP, 0), MAX_GROUP))}'`;
    return `NULLIF(regexpExtract(${value}, concat('(?-s)', ${pattern}${extra}), ${group ?? 0}), '')`;
  }, ["integer"]),
  year: extract("YEAR"),
  quarter: extract("QUARTER"),
  month: extract("MONTH"),
  week: builtin("toISOWeek", "number", ["date"]),
  day: extract("DAY"),
  // Mode 2 numbers Sunday 0 to Saturday 6.
  dayOfWeek: scalar("number", ["date"], ([value]) => `toDayOfWeek(${value}, 2)`),
  dateTrunc: scalar("date", ["date", "text"], ([value], node) => `CAST(${DATE_TRUNC[dateUnit(node, 1)]}(${value}) AS DateTime64(6, 'UTC'))`),
  dateAdd: scalar("date", ["date", "integer", "text"], ([value, amount], node) => {
    const unit = dateUnit(node, 2);
    return `add${unit[0]!.toUpperCase()}${unit.slice(1)}s(${value}, ${amount})`;
  }),
  dateDiff: scalar("number", ["date", "date", "text"], ([start, end], node) => `dateDiff('${dateUnit(node, 2)}', ${start}, ${end})`),
  today: scalar("date", [], () => "CAST(today() AS DateTime64(6, 'UTC'))"),
  now: scalar("date", [], () => "now64(6, 'UTC')"),
  number: numberFrom((value) => `toFloat64OrNull(trim(BOTH ' \\t\\r\\n' FROM CAST(${value} AS String)))`),
  text: textOf({
    number: numberText,
    date: (value) => `replaceRegexpOne(toString(${value}), '(\\\\.\\\\d*[1-9])0+$|\\\\.0+$', '\\\\1')`,
    // A condition is a UInt8.
    boolean: (value) => `toString(CAST(${value} AS Bool))`,
  }),
  date: scalar("date", ["any"], ([value]) => `parseDateTime64BestEffortOrNull(extract(CAST(${value} AS String), '${DATE_TEXT}'), 6, 'UTC')`),
});

/** Float32 is read through its text, as a local source reads the same value: widened directly, 0.1 is 0.10000000149011612. */
export function clickhouseNumberColumn(column: string, nativeType: string | undefined): string {
  const type = clickhouseBaseType(nativeType ?? "");
  if (type === "Float32") return `toFloat64(toString(${column}))`;
  // 64-bit sums and products wrap round without an error.
  return /^U?Int64$/.test(type) ? `toInt128(${column})` : column;
}

export const clickhouseFormula: FormulaDialect = {
  functions,
  numberColumn: clickhouseNumberColumn,
  // Adding widens an integer, so its type's minimum has a negation.
  negatable: (value) => `(0 + ${value})`,
  leftOperand: double,
  truncate,
  // No arithmetic mixes a Float64 with an Int128.
  rightOperand: double,
  remainder: (left, right) => `(${double(left)} % NULLIF(${double(right)}, 0))`,
  // ClickHouse has no common type for a Float64 and a 64-bit integer or a Decimal.
  commonType: (value, type) => (type === "number" ? double(value) : type === "boolean" ? `CAST(${value} AS Bool)` : value),
};
