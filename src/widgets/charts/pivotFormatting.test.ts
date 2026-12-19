import { describe, expect, it } from "vitest";
import { defaultTheme } from "../../document/themes";
import type { ConditionalFormatRule, QuerySpec } from "../../document/types";
import type { PivotTable } from "./pivot";
import { compilePivotFormatting } from "./pivotFormatting";

// Region (row) x Year (column), metrics Revenue (sum) and Orders (count).
const query: QuerySpec = {
  dimensions: [{ fieldId: "region" }, { fieldId: "date", granularity: "year" }],
  pivotColumns: 1,
  metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "*", agg: "count" }],
  filters: [],
  sort: [],
};

const table: PivotTable = {
  rowHeaders: [["East"], ["West"]],
  rowLevels: [1, 1],
  columnHeaders: [["2024-01-01"], ["2025-01-01"]],
  cells: [
    [[100, 1], [500, 5]],
    [[300, 3], [null, null]],
  ],
  rowTotals: [[600, 6], [300, 3]],
  columnTotals: [[400, 4], [500, 5]],
  grandTotal: [900, 9],
  totalRowCount: 2,
  totalColumnCount: 2,
  truncatedRows: false,
  truncatedColumns: false,
};

const metricRule = (condition: ConditionalFormatRule["condition"], target: "cell" | "row" = "cell", agg: "sum" | "count" = "sum"): ConditionalFormatRule =>
  ({ kind: "metric", target, field: { fieldId: agg === "sum" ? "revenue" : "*", agg }, condition, background: "#ff0000" }) as ConditionalFormatRule;
const dimRule = (fieldId: string, value: string, target: "cell" | "row" = "cell", granularity?: "year"): ConditionalFormatRule =>
  ({ kind: "dimension", target, field: { fieldId, ...(granularity && { granularity }) }, condition: { op: "equals", value }, background: "#00ff00" }) as ConditionalFormatRule;

const compile = (rules: ConditionalFormatRule[] = [], heatmaps: NonNullable<Parameters<typeof compilePivotFormatting>[1]> = []) =>
  compilePivotFormatting(rules, heatmaps, query, table, defaultTheme)!;

describe("pivot conditional formatting", () => {
  it("paints the value cells of a metric that match, and only that metric", () => {
    const f = compile([metricRule({ op: "gte", value: 300 })]);
    expect(f.cell(0, 0, 0)).toBeUndefined();
    expect(f.cell(0, 1, 0)?.background).toBe("#ff0000");
    expect(f.cell(1, 0, 0)?.background).toBe("#ff0000");
    expect(f.cell(0, 1, 1)).toBeUndefined();
  });

  it("picks a readable text colour for a painted background", () => {
    const f = compile([metricRule({ op: "gte", value: 300 })]);
    expect(f.cell(0, 1, 0)?.color).toBeDefined();
  });

  it("matches an empty cell with 'is empty'", () => {
    expect(compile([metricRule({ op: "empty" })]).cell(1, 1, 0)?.background).toBe("#ff0000");
  });

  it("a row-target metric rule paints the whole pivot row, headers included", () => {
    const f = compile([metricRule({ op: "gt", value: 400 }, "row")]);
    expect(f.cell(0, 0, 0)?.background).toBe("#ff0000");
    expect(f.cell(0, 0, 1)?.background).toBe("#ff0000");
    expect(f.rowHeader(0, 0)?.background).toBe("#ff0000");
    expect(f.cell(1, 0, 0)).toBeUndefined();
  });

  it("a row-dimension rule paints its header cell, or the whole row, but never subtotal headers", () => {
    expect(compile([dimRule("region", "West")]).rowHeader(1, 0)?.background).toBe("#00ff00");
    expect(compile([dimRule("region", "West")]).cell(1, 0, 0)).toBeUndefined();
    expect(compile([dimRule("region", "West", "row")]).cell(1, 0, 0)?.background).toBe("#00ff00");

    const q2: QuerySpec = { ...query, dimensions: [{ fieldId: "region" }, { fieldId: "country" }, { fieldId: "date", granularity: "year" }] };
    const t2: PivotTable = { ...table, rowHeaders: [["West", null], ["West", "US"]], rowLevels: [1, 2] };
    const f2 = compilePivotFormatting([dimRule("region", "West")], [], q2, t2, defaultTheme)!;
    expect(f2.rowHeader(0, 0)).toBeUndefined();
    expect(f2.rowHeader(1, 0)?.background).toBe("#00ff00");
  });

  it("a column-dimension rule paints that column's cells", () => {
    const f = compile([dimRule("date", "2025-01-01", "cell", "year")]);
    expect(f.cell(0, 1, 0)?.background).toBe("#00ff00");
    expect(f.cell(0, 0, 0)).toBeUndefined();
    expect(f.columnHeader(1)?.background).toBe("#00ff00");
    expect(f.columnHeader(0)).toBeUndefined();
  });

  it("a rule on an outer column dimension paints every header under the matched column span", () => {
    // Columns Region x Year: West spans (West, 2024) and (West, 2025).
    const q2: QuerySpec = { ...query, dimensions: [{ fieldId: "segment" }, { fieldId: "region" }, { fieldId: "date", granularity: "year" }], pivotColumns: 2 };
    const t2: PivotTable = {
      ...table,
      columnHeaders: [["East", "2024-01-01"], ["West", "2024-01-01"], ["West", "2025-01-01"]],
      cells: [[[1, 1], [2, 2], [3, 3]], [[4, 4], [5, 5], [6, 6]]],
    };
    const west = compilePivotFormatting([dimRule("region", "West")], [], q2, t2, defaultTheme)!;
    // The West header (columns 1 and 2), the nested years under it and each metric sub-header (span 1).
    expect(west.columnHeader(1, 2)?.background).toBe("#00ff00");
    expect(west.columnHeader(1)?.background).toBe("#00ff00");
    expect(west.columnHeader(2)?.background).toBe("#00ff00");
    expect(west.cell(0, 2, 1)?.background).toBe("#00ff00");
    expect(west.columnHeader(0)).toBeUndefined();
    // A rule on the inner dimension paints 2025 only, not the West header that also spans 2024.
    const y2025 = compilePivotFormatting([dimRule("date", "2025-01-01", "cell", "year")], [], q2, t2, defaultTheme)!;
    expect(y2025.columnHeader(2)?.background).toBe("#00ff00");
    expect(y2025.columnHeader(1, 2)).toBeUndefined();
    expect(y2025.columnHeader(1)).toBeUndefined();
  });

  it("a header under two column rules takes the earlier one, like its cells", () => {
    const q2: QuerySpec = { ...query, dimensions: [{ fieldId: "segment" }, { fieldId: "region" }, { fieldId: "date", granularity: "year" }], pivotColumns: 2 };
    const t2: PivotTable = { ...table, columnHeaders: [["West", "2024-01-01"], ["West", "2025-01-01"]] };
    const year = { ...dimRule("date", "2025-01-01", "cell", "year"), background: "#0000ff" } as ConditionalFormatRule;
    const f = compilePivotFormatting([dimRule("region", "West"), year], [], q2, t2, defaultTheme)!;
    expect(f.columnHeader(1)?.background).toBe("#00ff00");
    expect(f.cell(0, 1, 0)?.background).toBe("#00ff00");
  });

  it("the first matching rule wins, and a cell rule beats a row rule", () => {
    const first = { ...metricRule({ op: "gte", value: 100 }), background: "#0000ff" } as ConditionalFormatRule;
    const f = compile([first, metricRule({ op: "gte", value: 300 }), dimRule("region", "East", "row")]);
    expect(f.cell(0, 1, 0)?.background).toBe("#0000ff");
    expect(f.cell(0, 0, 1)?.background).toBe("#00ff00");
  });

  it("where a row rule and a column rule meet, the earlier rule wins, so reordering changes it", () => {
    const row = dimRule("region", "East", "row");
    const column = { ...dimRule("date", "2025-01-01", "cell", "year"), background: "#0000ff" } as ConditionalFormatRule;
    expect(compile([row, column]).cell(0, 1, 0)?.background).toBe("#00ff00");
    expect(compile([column, row]).cell(0, 1, 0)?.background).toBe("#0000ff");
  });

  it("a merged row header takes a row rule only when every row it spans has it", () => {
    // Two row dimensions: Europe spans France and Germany.
    const q2: QuerySpec = { ...query, dimensions: [{ fieldId: "region" }, { fieldId: "country" }, { fieldId: "date", granularity: "year" }] };
    const t2: PivotTable = { ...table, rowHeaders: [["Europe", "France"], ["Europe", "Germany"]], rowLevels: [2, 2] };
    const onlyFrance = compilePivotFormatting([dimRule("country", "France", "row")], [], q2, t2, defaultTheme)!;
    expect(onlyFrance.rowHeader(0, 1)?.background).toBe("#00ff00");
    expect(onlyFrance.rowHeader(0, 0, [0, 1])).toBeUndefined();
    const both = compilePivotFormatting([dimRule("region", "Europe", "row")], [], q2, t2, defaultTheme)!;
    expect(both.rowHeader(0, 0, [0, 1])?.background).toBe("#00ff00");
  });

  it("tells repeated metrics apart by occurrence", () => {
    const q2: QuerySpec = { ...query, metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "revenue", agg: "sum" }] };
    const second = { ...metricRule({ op: "gte", value: 0 }), occurrence: 1 } as ConditionalFormatRule;
    const f = compilePivotFormatting([second], [{ field: { fieldId: "revenue", agg: "sum" }, occurrence: 1, low: "#000000", high: "#ffffff" }], q2, table, defaultTheme)!;
    expect(f.cell(0, 0, 0)).toBeUndefined();
    expect(f.cell(0, 0, 1)?.background).toBe("#ff0000");
  });

  it("matches a blank dimension value with 'is empty', not with 'equals'", () => {
    const t2: PivotTable = { ...table, rowHeaders: [[null], ["West"]] };
    const empty = { ...dimRule("region", ""), condition: { op: "empty" } } as ConditionalFormatRule;
    expect(compilePivotFormatting([empty], [], query, t2, defaultTheme)!.rowHeader(0, 0)?.background).toBe("#00ff00");
    expect(compilePivotFormatting([dimRule("region", "")], [], query, t2, defaultTheme)!.rowHeader(0, 0)).toBeUndefined();
  });

  it("a transparent background keeps the scale off without forcing a text colour; a blank rule does nothing", () => {
    const transparent = { ...metricRule({ op: "gte", value: 0 }), background: "transparent" } as ConditionalFormatRule;
    const f = compile([transparent], [{ field: { fieldId: "revenue", agg: "sum" }, low: "#000000", high: "#ffffff" }]);
    expect(f.cell(0, 0, 0)).toEqual({ background: "transparent", color: undefined });
    const blank = { ...metricRule({ op: "gte", value: 0 }), background: undefined } as ConditionalFormatRule;
    expect(compilePivotFormatting([blank], [], query, table, defaultTheme)).toBeUndefined();
  });

  it("returns nothing when there are no rules or scales", () => {
    expect(compilePivotFormatting([], [], query, table, defaultTheme)).toBeUndefined();
  });
});

describe("pivot heatmaps", () => {
  const heat = [{ field: { fieldId: "revenue", agg: "sum" as const }, low: "#000000", high: "#ffffff" }];

  it("colours a metric's value cells on a scale over the body cells only", () => {
    const f = compile([], heat);
    // 100 is the minimum and 500 the maximum (totals of 600 and 900 don't stretch the scale).
    expect(f.cell(0, 0, 0)?.background).toBe("#000000");
    expect(f.cell(0, 1, 0)?.background).toBe("#ffffff");
    expect(f.cell(1, 0, 0)?.background).toBe("#808080");
    expect(f.cell(0, 0, 1)).toBeUndefined();
    expect(f.cell(1, 1, 0)).toBeUndefined();
  });

  it("a rule's background beats the scale; a rule's text colour still applies over it", () => {
    const textOnly = { ...metricRule({ op: "gte", value: 0 }), background: undefined, text: "#123456" } as ConditionalFormatRule;
    expect(compile([metricRule({ op: "gte", value: 300 })], heat).cell(0, 1, 0)?.background).toBe("#ff0000");
    expect(compile([textOnly], heat).cell(0, 1, 0)).toEqual({ background: "#ffffff", color: "#123456" });
  });

  it("a rule's text colour that would be unreadable on the scale gives way to the scale's black or white", () => {
    // A whole-row text rule for East: dark text over East's black cell (100) can't be read, so it is white there.
    const eastText = { ...dimRule("region", "East", "row"), background: undefined, text: "#123456" } as ConditionalFormatRule;
    const f = compile([eastText], heat);
    expect(f.cell(0, 0, 0)).toEqual({ background: "#000000", color: "#fff" });
    expect(f.cell(0, 1, 0)).toEqual({ background: "#ffffff", color: "#123456" });
  });
});
