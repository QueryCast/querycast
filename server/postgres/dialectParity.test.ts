/**
 * The same rows as a local source (text in the server's DuckDB, cast the way a data snapshot is) and as a PostgreSQL
 * table with its own column types, the same widgets planned for each, and the results compared. Text order follows the
 * database's collation (docs/internals/03_data-sources.md), so no case here depends on how text sorts.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parsePostgresUrl } from "../../src/data/postgres";
import { createEmptyReport } from "../../src/document/factory";
import type { CalendarSettings, DataSource, DataWidget, Field, FilterClause, QuerySpec, Report, SavedFilter } from "../../src/document/types";
import { postgresDialect, postgresTablePath } from "../../src/query/dialect";
import { compileFormula } from "../../src/query/formula";
import { pivotTable } from "../../src/widgets/charts/pivot";
import { createWidgetQuerySession, runPlannedWidget, type WidgetQuerySession } from "../../src/test/widgetResults";
import { testDatabaseUrl } from "../test/harness";
import { createPostgresPools, type PostgresPools } from "./client";

const SCHEMA = "querycast_test_parity";
const url = testDatabaseUrl()?.startsWith("postgres") ? testDatabaseUrl() : null;
const TODAY = "2025-03-15";

const COLUMNS = {
  id: ["integer", "number"],
  region: ["text", "text"],
  code: ["text", "text"],
  qty: ["smallint", "number"],
  units: ["integer", "number"],
  price: ["numeric(12,2)", "number"],
  ratio: ["double precision", "number"],
  wide: ["bigint", "number"],
  single: ["real", "number"],
  active: ["boolean", "boolean"],
  day: ["date", "date"],
  at: ["timestamp with time zone", "date"],
  civil: ["timestamp without time zone", "date"],
} as const;
type Row = Record<keyof typeof COLUMNS, string | number | boolean | null>;

// NULLs, empty text, signs and .5 ties, LIKE wildcards, a line break, leap days, ISO week 53, year ends and DST changes.
const ROWS: Row[] = [
  { id: 1, region: "EMEA", code: "12", qty: 300, units: 50000, price: 2.5, ratio: 2.5, active: true, day: "2024-02-29", at: "2024-03-10T07:30:00Z", civil: "2024-02-29 23:59:59.5", wide: "9007199254740992", single: 2.5 },
  { id: 2, region: "APAC", code: " 7 ", qty: -3, units: 50000, price: -2.5, ratio: -2.5, active: false, day: "2023-12-31", at: "2024-03-31T00:59:59.5Z", civil: "2023-12-31 23:59:59", wide: -7, single: -0.5 },
  { id: 3, region: "AMER", code: "x", qty: 0, units: 7, price: 0.5, ratio: 0.5, active: null, day: "2024-01-01", at: "2023-12-31T23:59:59.5Z", civil: "2024-01-01 00:00:00", wide: 0, single: 10000000 },
  { id: 4, region: null, code: "1,000", qty: null, units: null, price: null, ratio: null, active: true, day: null, at: null, civil: null, wide: null, single: null },
  { id: 5, region: "", code: "", qty: 5, units: 2, price: 1.25, ratio: 1e-7, active: true, day: "2020-12-31", at: "2024-11-03T06:00:00Z", civil: "2021-01-03 12:00:00", wide: null, single: 0.1 },
  { id: 6, region: "émile", code: "2024-01-02", qty: 2, units: 3, price: 10, ratio: 1234.5, active: false, day: "2021-01-03", at: "2024-01-01T00:00:00Z", civil: "2024-12-30 08:00:00", wide: 3, single: 1000000 },
  { id: 7, region: "Zed", code: "01/02/2024", qty: 1, units: 1, price: 100, ratio: 0.1, active: true, day: "2024-12-30", at: "2025-01-01T12:00:00Z", civil: "2024-06-30 00:00:00", wide: null, single: null },
  { id: 8, region: "apple", code: "2024-01-02T10:00:00+02:00", qty: 2, units: 4, price: 3.33, ratio: -0.5, active: false, day: "2025-03-31", at: "2024-02-29T23:30:00Z", civil: "2024-03-01 00:00:00", wide: null, single: null },
  { id: 9, region: "50% off", code: "1e3", qty: 4, units: 9, price: 7, ratio: 3.5, active: true, day: "2024-03-01", at: "2024-03-01T00:00:00Z", civil: "2025-02-28 10:00:00", wide: null, single: null },
  { id: 10, region: "a_b", code: "-4.5", qty: 6, units: 2, price: 0.01, ratio: 1.5, active: null, day: "2024-07-01", at: "2024-07-01T00:00:00Z", civil: "2024-07-01 00:00:00", wide: null, single: null },
  { id: 11, region: "back\\slash", code: "true", qty: 1, units: 5, price: 5, ratio: 7, active: true, day: "2024-04-01", at: "2024-04-01T10:00:00Z", civil: "2024-04-01 10:00:00", wide: null, single: null },
  { id: 12, region: "Line\nbreak", code: "Jan 2 2024", qty: 3, units: 6, price: 6, ratio: 6, active: false, day: "2024-10-01", at: "2024-10-01T00:00:00Z", civil: "2024-10-01 00:00:00", wide: null, single: null },
  { id: 13, region: "EMEA", code: "2024-01-02 03:04", qty: 2, units: 2, price: 2, ratio: 2, active: true, day: "2024-02-28", at: "2024-02-28T00:00:00Z", civil: "2024-02-28 00:00:00", wide: null, single: null },
  { id: 14, region: "APAC", code: "20240102", qty: 2, units: 2, price: 2, ratio: 2, active: true, day: "2025-02-28", at: "2025-02-28T00:00:00Z", civil: "2025-02-28 00:00:00", wide: null, single: null },
  // Each integer type's minimum, which an integer negation or ABS can't hold.
  { id: 15, region: "Min", code: "-32768", qty: -32768, units: -2147483648, price: null, ratio: null, active: null, day: null, at: null, civil: null, wide: "-9223372036854775808", single: 12345678 },
];

const FORMULAS: Record<string, string> = {
  product: "[qty] * [qty] + [units] * [units]",
  divide: "[units] / [qty]",
  remainder: "[units] % [qty]",
  remainderOfFraction: "[ratio] % 1",
  textOfRemainder: "text(0.0000001 % 1)",
  safeDivide: "safeDivide([units], [qty])",
  round: "round([ratio])",
  roundNearTie: "round(0.7 - 0.2)",
  roundBinaryTies: "round(1.005, 2) + round(2.675, 2)",
  roundDigits: "round([price] * 1.01, 1)",
  roundNegativeDigits: "round([ratio] * 1000, -2)",
  roundDigitsOfColumn: "round([ratio] * 1000, [qty])",
  roundToNullDigits: "round([ratio], null)",
  roundToDigitsOfNullColumn: "round([ratio], [single])",
  roundBeyondDoubleDigits: "round([ratio], 400)",
  roundBeyondNegativeDigits: "round([ratio] * 1000, -400)",
  roundTinyToNegativeDigits: "round(power(2, -1074), -1)",
  power: "power([qty], 2)",
  powerOfIntegerMinimums: "power([qty], 2) + power([units], 2) + power([wide], 2)",
  powerNearOverflow: "power(2, 1023.999)",
  powerNearUnderflow: "power(10, -323.6)",
  powerNested: "power(power(abs([ratio]), 3), 0.5)",
  negateIntegerMinimums: "-[qty] + -[units] + -[wide]",
  absIntegerMinimums: "abs([qty]) + abs([units]) + abs([wide])",
  negativeZero: "-[ratio] * 0",
  math: "floor([ratio]) + ceil([ratio]) * 10 + sqrt(abs([ratio])) + ln(abs([ratio]) + 1) + log10(abs([ratio]) + 1) + abs([price])",
  greatest: "greatest([qty], [units], [ratio])",
  least: "least([qty], [units], [ratio])",
  coalesce: 'coalesce([region], "none")',
  nullIf: 'nullIf([region], "")',
  isNull: "isNull([region])",
  isEmpty: "isEmpty([region])",
  ifCase: 'if([qty] > 2, "big", [qty] > 0, "small", "none")',
  lower: "lower([region])",
  trim: "trim([code])",
  trimOnlySpaces: 'trim(concat("\t ", [region], " \n"))',
  length: "length([region])",
  concat: 'concat([region], "-", [code])',
  substring: "substring([region], 2, 3)",
  substringFrom: "substring([region], 3)",
  substringZero: "substring([region], 0, 2)",
  substringFromEnd: "substring([region], -2, 2)",
  substringRestFromEnd: "substring([region], -3)",
  substringBeforeStart: "substring([region], -9, 3)",
  substringBackwards: "substring([region], -2, -2)",
  substringFromEndForField: "substring([region], -2, [qty] % 4)",
  substringFromBeyondInt4: "substring([region], -3000000000)",
  left: "left([region], 2)",
  right: "right([region], -2)",
  replace: 'replace([region], "a", "X")',
  contains: 'contains([region], "a")',
  startsWith: 'startsWith([region], "a")',
  endsWith: 'endsWith([region], "e")',
  regexMatch: 'regexMatch([region], "^[A-Z][a-z]")',
  regexExtract: 'regexExtract([region], "[a-z]+")',
  regexExtractGroup: 'regexExtract([code], "^(\\d+)-", 1)',
  regexExtractGroupNotTaken: 'regexExtract([region], "^(x)?[A-Z]", 1)',
  regexExtractEmptyMatch: 'regexExtract([region], "x*")',
  regexExtractGroupBeyondPattern: 'regexExtract([region], "(E)", 2)',
  number: "number([code])",
  numberOfBoolean: "number([active])",
  numberOfConstant: 'number("1,000") + [qty] * 0',
  textNumber: "text([price])",
  textWholeNumber: "text([qty])",
  textRatio: "text([ratio])",
  textRounded: "text(round([price], 2))",
  textOfLargeNumber: "text(1.5 * power(10, 16) + [qty])",
  textOfReal: "text([single])",
  textOfInfinity: 'text(number("inf"))',
  textOfNegativeInfinity: 'text(-number("inf"))',
  textOfNaN: 'text(number("nan"))',
  textOfNegativeZero: 'concat(text(round(-0.4)), "/", text(-[ratio] * 0))',
  textOfNumberOutOfRange: 'text(number("1e400"))',
  textBool: "text([active])",
  textDate: "text([day])",
  textTimestamp: "text([at])",
  year: "year([day])",
  quarter: "quarter([at])",
  month: "month([civil])",
  week: "week([day])",
  day: "day([at])",
  dayOfWeek: "dayOfWeek([day])",
  dateTruncWeek: 'dateTrunc([day], "week")',
  dateTruncQuarter: 'dateTrunc([at], "quarter")',
  dateTruncHour: 'dateTrunc([at], "hour")',
  dateAddMonth: 'dateAdd([day], 1, "month")',
  dateAddYear: 'dateAdd([day], 1, "year")',
  dateAddQuarter: 'dateAdd([at], 1, "quarter")',
  dateAddWeek: 'dateAdd([civil], -2, "week")',
  dateAddHour: 'dateAdd([at], 25, "hour")',
  dateDiffDay: 'dateDiff([day], [civil], "day")',
  dateDiffWeek: 'dateDiff([day], [civil], "week")',
  dateDiffWeekOfInstants: 'dateDiff([at], [day], "week")',
  dateDiffMonth: 'dateDiff([day], [at], "month")',
  dateDiffQuarter: 'dateDiff([day], [at], "quarter")',
  dateDiffYear: 'dateDiff([civil], [day], "year")',
  dateDiffHour: 'dateDiff([at], [civil], "hour")',
  dateDiffSecond: 'dateDiff([at], [civil], "second")',
  logic: '[active] and not ([qty] > 2) or [region] in ("EMEA", "Zed")',
};

const AGGREGATES: Record<string, string> = {
  substringCount: 'length(substring("abcdef", -3, 2 - count() % 2))',
  sum: "sum([qty])",
  avg: "avg([units])",
  minMax: "min([price]) + max([ratio])",
  count: "count() + count([region])",
  countDistinct: "countDistinct([region]) + countDistinct(lower([region])) * 100",
  conditional: "countIf([active]) + sumIf([units], [qty] > 1) + avgIf([price], [active])",
  median: "median([ratio]) + median([units])",
  percentile: "percentile([price], 0.9)",
  unitsPerQty: "sum([units]) / sum([qty])",
  roundAvg: "round(avg([qty]), 2)",
};

const field = (id: string, type: Field["type"], extra: Partial<Field> = {}): Field => ({
  id,
  sourceName: id,
  name: id,
  type,
  role: type === "number" ? "metric" : "dimension",
  ...extra,
});

const COLUMN_FIELDS = Object.entries(COLUMNS).map(([id, [nativeType, type]]) => field(id, type, { nativeType }));
const FIELDS = [
  ...COLUMN_FIELDS,
  ...Object.entries({ ...FORMULAS, ...AGGREGATES }).map(([id, formula]) => field(`f_${id}`, compileFormula(formula, COLUMN_FIELDS).type, { formula })),
];

type WidgetCase = Partial<Omit<DataWidget, "query">> & { query: Partial<QuerySpec> };
type Case = { name: string; widget: WidgetCase; calendar?: Partial<CalendarSettings>; savedFilters?: SavedFilter[] };

const metrics = [{ fieldId: "*", agg: "count" as const }, { fieldId: "price", agg: "sum" as const }];
const byId = (widget: Partial<QuerySpec>): WidgetCase => ({ query: { dimensions: [{ fieldId: "id" }], sort: [{ column: "d0", dir: "asc" }], ...widget } });

const FILTERS: Record<string, FilterClause> = {
  "contains, ignoring case": { kind: "contains", dimension: { fieldId: "region" }, text: "A" },
  "contains a % and an _": { kind: "contains", dimension: { fieldId: "region" }, text: "0% o" },
  "contains a backslash": { kind: "contains", dimension: { fieldId: "region" }, text: "k\\s" },
  "in, with null and empty text": { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA", null, ""] },
  "in, booleans": { kind: "in", dimension: { fieldId: "active" }, values: [false, null] },
  "number range": { kind: "range", dimension: { fieldId: "price" }, from: 0.5, to: 7 },
  "date range on a date": { kind: "range", dimension: { fieldId: "day" }, from: "2024-01-01", to: "2024-02-29" },
  "date range on a timestamptz": { kind: "range", dimension: { fieldId: "at" }, from: "2024-01-01", to: "2024-03-10" },
  "date range on a timestamp": { kind: "range", dimension: { fieldId: "civil" }, from: "2023-12-31", to: "2024-02-29" },
  "date-time range on a timestamptz": { kind: "range", dimension: { fieldId: "at" }, from: "2023-12-31T23:59:59.5", to: "2024-03-31T00:59:59" },
  "date-time range on a date": { kind: "range", dimension: { fieldId: "day" }, from: "2023-12-31T12:00:00", to: "2024-02-29T00:00:00" },
  "range of month buckets": { kind: "range", dimension: { fieldId: "at", granularity: "month" }, from: "2024-02-01", to: "2024-03-01" },
  "in, a week bucket": { kind: "in", dimension: { fieldId: "day", granularity: "week" }, values: ["2024-02-26"] },
  "in, a calculated dimension": { kind: "in", dimension: { fieldId: "f_ifCase" }, values: ["big"] },
};

const CONDITIONS: Record<string, SavedFilter["conditions"][number]> = {
  equals: { fieldId: "region", op: "equals", values: ["EMEA", null] },
  contains: { fieldId: "region", op: "contains", value: "e" },
  "starts with": { fieldId: "region", op: "startsWith", value: "a" },
  regex: { fieldId: "region", op: "regex", value: "^[a-z]+$" },
  "regex with a case flag": { fieldId: "region", op: "regex", value: "(?i)^emea" },
  "is blank": { fieldId: "region", op: "isNull" },
  "number greater than": { fieldId: "price", op: "gt", value: 2.5 },
  "on or before a date": { fieldId: "at", op: "lte", value: "2024-03-01" },
  "before a date": { fieldId: "civil", op: "lt", value: "2024-03-01" },
  "between dates": { fieldId: "day", op: "between", value: "2024-01-01", to: "2024-12-30" },
};

/** Calendar settings move only weeks and fiscal periods, so the other granularities run once. */
const CALENDARS: Partial<CalendarSettings>[] = [{}, { fiscalYearStartMonth: 7, weekStart: "sunday" }, { fiscalYearStartMonth: 12, weekStart: "saturday" }];

function cases(): Case[] {
  const list: Case[] = [];
  for (const [id, formula] of Object.entries(FORMULAS)) list.push({ name: `formula ${formula}`, widget: byId({ dimensions: [{ fieldId: "id" }, { fieldId: `f_${id}` }] }) });
  for (const [id, formula] of Object.entries(AGGREGATES)) {
    list.push({ name: `aggregated formula ${formula}, by group`, widget: { query: { dimensions: [{ fieldId: "active" }], metrics: [{ fieldId: `f_${id}` }], sort: [{ column: "d0", dir: "asc" }] } } });
    list.push({ name: `aggregated formula ${formula}, over every row`, widget: { type: "scorecard", query: { metrics: [{ fieldId: `f_${id}` }] } } });
  }
  for (const column of ["day", "at", "civil"]) {
    for (const granularity of ["year", "quarter", "month", "day", "week", "fiscalYear", "fiscalQuarter", "fiscalPeriod"] as const) {
      for (const calendar of ["week", "fiscalYear", "fiscalQuarter"].includes(granularity) ? CALENDARS : [{}]) {
        list.push({
          name: `${granularity} buckets of a ${COLUMNS[column as keyof typeof COLUMNS][0]} column, ${JSON.stringify(calendar)}`,
          calendar,
          widget: { query: { dimensions: [{ fieldId: column, granularity }], metrics: [{ fieldId: "*", agg: "count" }, { fieldId: "units", agg: "sum" }] } },
        });
      }
    }
  }
  for (const [name, clause] of Object.entries(FILTERS)) list.push({ name: `filter: ${name}`, widget: byId({ metrics, filters: [clause] }) });
  for (const [name, condition] of Object.entries(CONDITIONS)) {
    for (const mode of ["include", "exclude"] as const) {
      list.push({
        name: `saved filter: ${mode} ${name}`,
        savedFilters: [{ id: "sf", name: "SF", dataSourceId: "ds", mode, match: "all", conditions: [condition] }],
        widget: { ...byId({ metrics }), filterIds: ["sf"] },
      });
    }
  }
  list.push(
    { name: "sort a metric descending with NULLs last", widget: { query: { dimensions: [{ fieldId: "units" }], metrics: [{ fieldId: "ratio", agg: "max" }], sort: [{ column: "m0", dir: "desc" }] } } },
    { name: "table: tied rows by two dimensions", widget: { type: "table", query: { dimensions: [{ fieldId: "active" }, { fieldId: "qty" }], metrics: [{ fieldId: "*", agg: "count" }], sort: [{ column: "m0", dir: "desc" }], limit: 4 } } },
    { name: "every aggregation", widget: { query: { dimensions: [{ fieldId: "active" }], metrics: [{ fieldId: "units", agg: "sum" }, { fieldId: "units", agg: "avg" }, { fieldId: "price", agg: "min" }, { fieldId: "ratio", agg: "max" }, { fieldId: "region", agg: "count" }, { fieldId: "region", agg: "count_distinct" }], sort: [{ column: "d0", dir: "asc" }] } } },
    { name: "pie: top slices with tied values, and Other", widget: { type: "pie", query: { dimensions: [{ fieldId: "qty" }], metrics: [{ fieldId: "*", agg: "count" }], limit: 3 } } },
    { name: "breakdown: top values and Others", widget: { type: "bar", query: { dimensions: [{ fieldId: "active" }, { fieldId: "qty" }], metrics: [{ fieldId: "units", agg: "sum" }], breakdownLimit: 3, breakdownOthers: true } } },
    { name: "breakdown with a distinct count, limited", widget: { type: "bar", query: { dimensions: [{ fieldId: "active" }, { fieldId: "qty" }], metrics: [{ fieldId: "region", agg: "count_distinct" }], breakdownLimit: 2, limit: 2 } } },
    { name: "breakdown by month with an average", widget: { type: "line", query: { dimensions: [{ fieldId: "at", granularity: "month" }, { fieldId: "active" }], metrics: [{ fieldId: "units", agg: "avg" }] } } },
    { name: "pivot with row and column totals", widget: { type: "pivot", query: { dimensions: [{ fieldId: "active" }, { fieldId: "day", granularity: "year" }], metrics: [{ fieldId: "units", agg: "sum" }, { fieldId: "units", agg: "avg" }], pivotColumns: 1, columnLimit: 2 } } },
    { name: "pivot with subtotals and a field on both axes", widget: { type: "pivot", query: { dimensions: [{ fieldId: "active" }, { fieldId: "qty" }, { fieldId: "qty" }], metrics: [{ fieldId: "units", agg: "avg" }], pivotColumns: 1 } } },
    { name: "heatmap", widget: { type: "heatmap", query: { dimensions: [{ fieldId: "active" }, { fieldId: "qty" }], metrics: [{ fieldId: "units", agg: "avg" }] } } },
    { name: "table totals with a median", widget: { type: "table", style: { showTotals: true }, query: { dimensions: [{ fieldId: "active" }], metrics: [{ fieldId: "units", agg: "avg" }, { fieldId: "f_median" }] } } },
    { name: "dropdown options", widget: { type: "dropdown", query: { dimensions: [{ fieldId: "qty" }] } } },
    { name: "date range control bounds", widget: { type: "daterange", query: { dimensions: [{ fieldId: "at" }] } } },
    { name: "slider bounds", widget: { type: "slider", query: { dimensions: [{ fieldId: "price" }] } } },
    { name: "comparison: scorecard, previous period", widget: { type: "scorecard", dateRangeDimension: "day", dateRange: { kind: "fixed", from: "2024-02-01", to: "2024-02-29" }, comparison: "previousPeriod", query: { metrics: [{ fieldId: "units", agg: "sum" }] } } },
    { name: "comparison: scorecard on a timestamp, previous year", widget: { type: "scorecard", dateRangeDimension: "civil", dateRange: { kind: "fixed", from: "2025-01-01", to: "2025-02-28" }, comparison: "previousYear", query: { metrics: [{ fieldId: "*", agg: "count" }] } } },
    { name: "comparison: table by day across a leap day, previous year", widget: { type: "table", dateRangeDimension: "day", dateRange: { kind: "fixed", from: "2025-01-01", to: "2025-03-31" }, comparison: "previousYear", query: { dimensions: [{ fieldId: "day" }], metrics: [{ fieldId: "units", agg: "sum" }] } } },
    { name: "comparison: table by month, previous year", widget: { type: "table", dateRangeDimension: "at", dateRange: { kind: "fixed", from: "2025-01-01", to: "2025-03-31" }, comparison: "previousYear", query: { dimensions: [{ fieldId: "at", granularity: "month" }], metrics: [{ fieldId: "units", agg: "sum" }] } } },
    { name: "comparison: line by week, previous period", widget: { type: "line", dateRangeDimension: "civil", dateRange: { kind: "fixed", from: "2024-02-26", to: "2024-03-10" }, comparison: "previousPeriod", query: { dimensions: [{ fieldId: "civil", granularity: "week" }], metrics: [{ fieldId: "units", agg: "sum" }] } } },
    { name: "comparison: last 28 days, previous period", widget: { type: "scorecard", dateRangeDimension: "at", dateRange: { kind: "relative", preset: "last28" }, comparison: "previousPeriod", query: { metrics: [{ fieldId: "units", agg: "sum" }] } } },
    { name: "show as: every calculation, by a number", widget: { type: "table", query: { dimensions: [{ fieldId: "qty" }], metrics: [{ fieldId: "units", agg: "sum", showAs: "runningTotal" }, { fieldId: "units", agg: "sum", showAs: "percentOfTotal" }, { fieldId: "price", agg: "avg", showAs: "difference" }, { fieldId: "f_math", agg: "sum", showAs: "percentChange" }], sort: [{ column: "d0", dir: "asc" }] } } },
    { name: "show as: a running total under a metric sort and a limit", widget: { type: "table", query: { dimensions: [{ fieldId: "active" }, { fieldId: "qty" }], metrics: [{ fieldId: "*", agg: "count", showAs: "runningTotal" }], sort: [{ column: "m0", dir: "desc" }], limit: 4 } } },
    { name: "show as: shares with table totals", widget: { type: "table", style: { showTotals: true }, query: { dimensions: [{ fieldId: "active" }], metrics: [{ fieldId: "units", agg: "sum", showAs: "percentOfTotal" }, { fieldId: "ratio", agg: "avg", showAs: "percentOfTotal" }] } } },
    { name: "show as: by month, previous period", widget: { type: "table", dateRangeDimension: "at", dateRange: { kind: "fixed", from: "2024-01-01", to: "2024-06-30" }, comparison: "previousPeriod", query: { dimensions: [{ fieldId: "at", granularity: "month" }], metrics: [{ fieldId: "units", agg: "sum", showAs: "runningTotal" }, { fieldId: "units", agg: "sum", showAs: "difference" }] } } },
    { name: "show as: breakdown shares", widget: { type: "bar", query: { dimensions: [{ fieldId: "active" }, { fieldId: "qty" }], metrics: [{ fieldId: "units", agg: "sum", showAs: "percentOfTotal" }], breakdownLimit: 3, breakdownOthers: true } } },
    { name: "comparison: this fiscal year, previous full year", calendar: { fiscalYearStartMonth: 7 }, widget: { type: "scorecard", dateRangeDimension: "day", dateRange: { kind: "relative", preset: "thisFiscalYear" }, comparison: "previousFullYear", query: { metrics: [{ fieldId: "units", agg: "sum" }] } } },
  );
  return list;
}

/** Only the shape differs: a DATE is `YYYY-MM-DD`, DuckDB's midnight TIMESTAMP `YYYY-MM-DDT00:00:00`; NUMERIC is exact. */
function normalise(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/^(\d{4}-\d{2}-\d{2})T00:00:00$/, "$1");
  if (typeof value === "number") return Number.isFinite(value) && !Number.isInteger(value) ? Number(value.toPrecision(12)) : value;
  if (Array.isArray(value)) return value.map(normalise);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalise(v)]));
  return value;
}

function widgetFor(c: Case): DataWidget {
  return { id: "w", type: "table", dataSourceId: "ds", layout: { x: 0, y: 0, w: 6, h: 4 }, style: {}, ...c.widget, query: { dimensions: [], metrics: [], filters: [], sort: [], ...c.widget.query } };
}

function runFor(c: Case, ds: DataSource) {
  const report: Report = {
    ...createEmptyReport("Parity"),
    calendar: { timeZone: "UTC", ...c.calendar },
    dataSources: [ds],
    pages: [{ id: "p", name: "P", widgets: [widgetFor(c)] }],
    ...(c.savedFilters && { filters: c.savedFilters }),
  };
  return { report, widgetId: "w", interaction: { filters: {}, drill: {}, today: TODAY } };
}

describe.skipIf(!url)("A PostgreSQL table answers every widget like the same rows in a local source", () => {
  let pools: PostgresPools;
  let local: WidgetQuerySession;
  const localSource: DataSource = { id: "ds", name: "Local", kind: "csv", fileName: "rows.csv", fields: FIELDS.map(({ nativeType: _nativeType, ...f }) => f) };
  const postgresSource: DataSource = { id: "ds", name: "PostgreSQL", kind: "postgres", fileName: "", fields: FIELDS };

  async function admin(statements: (client: pg.Client) => Promise<void>) {
    const client = new pg.Client({ connectionString: url! });
    await client.connect();
    try {
      await statements(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    await admin(async (client) => {
      const columns = Object.entries(COLUMNS);
      await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await client.query(`CREATE SCHEMA ${SCHEMA}`);
      await client.query(`CREATE TABLE ${SCHEMA}.t (${columns.map(([id, [type]]) => `"${id}" ${type}`).join(", ")})`);
      await client.query(`CREATE TABLE ${SCHEMA}.exact (big bigint, amount numeric(20,2))`);
      await client.query(`INSERT INTO ${SCHEMA}.exact VALUES (9007199254740992, 100000000000000000.01), (9007199254740993, -100000000000000000)`);
      for (const row of ROWS) {
        await client.query(`INSERT INTO ${SCHEMA}.t VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`, columns.map(([id]) => row[id as keyof Row]));
      }
    });
    pools = createPostgresPools({ privateNetworks: "allow" });
    local = await createWidgetQuerySession(localSource, ROWS);
  });

  afterAll(async () => {
    await local?.dispose();
    await pools?.close();
    await admin(async (client) => {
      await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    });
  });

  function onPostgres(c: Case, ds = postgresSource, table = "t") {
    const parsed = parsePostgresUrl(url!);
    if (!parsed.ok) throw new Error(parsed.error);
    const connection = { ...parsed.connection, sslmode: "disable" as const };
    const source = { table: postgresTablePath(SCHEMA, table), fields: ds.fields, dialect: postgresDialect };
    return runPlannedWidget(runFor(c, ds), ds, source, (sql) => pools.run("parity", connection, sql).result);
  }

  // A local source holds doubles, so this one is PostgreSQL's own: a double can't tell these ids or amounts apart.
  it("keeps a PostgreSQL column's own type in formula aggregates", async () => {
    const fields = [
      field("big", "number", { nativeType: "bigint" }),
      field("amount", "number", { nativeType: "numeric(20,2)" }),
      field("f_ids", "number", { formula: "countDistinct([big])" }),
      field("f_total", "number", { formula: "sum([amount])" }),
    ];
    const results = await onPostgres({ name: "exact", widget: { query: { metrics: [{ fieldId: "f_ids" }, { fieldId: "f_total" }] } } }, { ...postgresSource, fields }, "exact");
    expect(results).toMatchObject({ main: { rows: [[2, 0.01]] } });
    const asText = [
      ...fields,
      field("f_big", "text", { formula: "text([big])" }),
      field("f_amount", "text", { formula: "text([amount])" }),
      field("f_negated", "text", { formula: "text(-[big])" }),
    ];
    const dimensions = [{ fieldId: "f_big" }, { fieldId: "f_amount" }, { fieldId: "f_negated" }];
    const byText = { name: "exact text", widget: { query: { dimensions, sort: [{ column: "d0", dir: "asc" as const }] } } };
    expect(await onPostgres(byText, { ...postgresSource, fields: asText }, "exact")).toMatchObject({
      main: {
        rows: [
          ["9007199254740992", "100000000000000000.01", "-9007199254740992"],
          ["9007199254740993", "-100000000000000000", "-9007199254740993"],
        ],
      },
    });
  });

  it.each(cases().map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    // The live route sends its results as JSON.
    const [duckdb, postgres] = await Promise.all([local.run(runFor(c, localSource)), onPostgres(c).then((r) => JSON.parse(JSON.stringify(r)))]);
    // A pivot's cells are text, which each engine writes its own way ("10" or "10.0"), so compare the table they make.
    const shown = (results: typeof duckdb) =>
      c.widget.type === "pivot" && "main" in results ? pivotTable(results.main, widgetFor(c).query) : results;
    expect(normalise(shown(postgres))).toEqual(normalise(shown(duckdb)));
  });
});
