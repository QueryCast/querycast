import { describe, expect, it } from "vitest";
import type { QuerySpec } from "../../document/types";
import { buildPivotRowSpans, clippedPivotRowSpan, openPivotRows, pivotGroupKey, pivotTable, pivotVirtualSegments, stickyRowTotalsLayout, type PivotTable } from "./pivot";
import { pivotLayout } from "./PivotRenderer";

const TAIL = ["__kind", "__rn", "__cn", "__total_rows", "__total_cols"];
const m = (n: number) => Array.from({ length: n }, (_, i) => ({ fieldId: "v", agg: "sum" as const, ...(i > 0 && { agg: "avg" as const }) }));
const q = (dims: number, columns: number, metrics = 1): Pick<QuerySpec, "dimensions" | "metrics" | "pivotColumns"> => ({
  dimensions: Array.from({ length: dims }, (_, i) => ({ fieldId: `f${i}` })),
  ...(columns > 0 && { pivotColumns: columns }),
  metrics: m(metrics),
});
const cols = (dims: number, metrics: number) => [
  ...Array.from({ length: dims }, (_, i) => `d${i}`),
  ...Array.from({ length: metrics }, (_, i) => `m${i}`),
  ...TAIL,
];

describe("pivotTable", () => {
  it("lays out one row and one column dimension with totals, ordered by the query's positions", () => {
    // Rows arrive out of order; __rn / __cn decide.
    const result = {
      columns: cols(2, 2),
      rows: [
        ["West", 2024, 5, 2.5, "cell", 2, 2, 3, 2],
        ["East", 2023, 10, 5, "cell", 1, 1, 3, 2],
        ["East", 2024, 20, 10, "cell", 1, 2, 3, 2],
        ["West", null, 1, 1, "row", 2, null, 3, null],
        ["East", null, 30, 7.5, "row", 1, null, 3, null],
        [null, 2023, 10, 5, "col", null, 1, null, 2],
        [null, 2024, 25, 4, "col", null, 2, null, 2],
        [null, null, 99, 3.3, "all", null, null, null, null],
      ],
    };
    const t = pivotTable(result, q(2, 1, 2));
    expect(t.rowHeaders).toEqual([["East"], ["West"]]);
    expect(t.columnHeaders).toEqual([[2023], [2024]]);
    expect(t.cells).toEqual([
      [[10, 5], [20, 10]],
      // West has no 2023 cell.
      [[null, null], [5, 2.5]],
    ]);
    expect(t.rowTotals).toEqual([[30, 7.5], [1, 1]]);
    expect(t.columnTotals).toEqual([[10, 5], [25, 4]]);
    // Totals are passed through, never summed from cells (99, not 35).
    expect(t.grandTotal).toEqual([99, 3.3]);
    expect(t.totalRowCount).toBe(3);
    expect(t.truncatedRows).toBe(true);
    expect(t.truncatedColumns).toBe(false);
  });

  it("keeps rows and columns that have totals but no cells", () => {
    const result = {
      columns: cols(2, 1),
      rows: [
        ["A", "x", 1, "cell", 1, 1, 2, 2],
        ["A", null, 1, "row", 1, null, 2, null],
        ["B", null, 4, "row", 2, null, 2, null],
        [null, "x", 1, "col", null, 1, null, 2],
        [null, "y", 4, "col", null, 2, null, 2],
      ],
    };
    const t = pivotTable(result, q(2, 1));
    expect(t.rowHeaders).toEqual([["A"], ["B"]]);
    expect(t.columnHeaders).toEqual([["x"], ["y"]]);
    expect(t.cells).toEqual([[[1], [null]], [[null], [null]]]);
    // No `all` row: the grand total is absent (a totals switch is off).
    expect(t.grandTotal).toBeNull();
  });

  it("has null totals when the result has no row or column totals", () => {
    const result = { columns: cols(2, 1), rows: [["A", "x", 1, "cell", 1, 1, 1, 1]] };
    const t = pivotTable(result, q(2, 1));
    expect(t.rowTotals).toBeNull();
    expect(t.columnTotals).toBeNull();
    expect(t.grandTotal).toBeNull();
    expect(t.cells).toEqual([[[1]]]);
  });

  it("treats NULL dimension values as real values, distinct from each other's positions", () => {
    const result = {
      columns: cols(2, 1),
      rows: [
        [null, null, 3, "cell", 2, 2, 2, 2],
        ["A", null, 2, "cell", 1, 2, 2, 2],
        [null, "x", 1, "cell", 2, 1, 2, 2],
        // Row-total and column-total rows carry NULL in the positions they do not group by.
        [null, null, 4, "row", 2, null, 2, null],
        ["A", null, 2, "row", 1, null, 2, null],
        [null, null, 5, "col", null, 2, null, 2],
        [null, "x", 1, "col", null, 1, null, 2],
      ],
    };
    const t = pivotTable(result, q(2, 1));
    expect(t.rowHeaders).toEqual([["A"], [null]]);
    expect(t.columnHeaders).toEqual([["x"], [null]]);
    expect(t.cells).toEqual([
      [[null], [2]],
      [[1], [3]],
    ]);
    expect(t.rowTotals).toEqual([[2], [4]]);
    expect(t.columnTotals).toEqual([[1], [5]]);
  });

  it("is rows x metrics without column dimensions, with the grand total as the Total row", () => {
    const result = {
      columns: cols(1, 2),
      rows: [
        ["b", 2, 2, "row", 2, null, 2, null],
        ["a", 3, 1.5, "row", 1, null, 2, null],
        [null, 5, 1.66, "all", null, null, null, null],
      ],
    };
    const t = pivotTable(result, q(1, 0, 2));
    expect(t.rowHeaders).toEqual([["a"], ["b"]]);
    expect(t.columnHeaders).toEqual([[]]);
    expect(t.cells).toEqual([[[3, 1.5]], [[2, 2]]]);
    expect(t.columnTotals).toEqual([[5, 1.66]]);
    expect(t.rowTotals).toBeNull();
    expect(t.grandTotal).toBeNull();
    expect(t.truncatedRows).toBe(false);
    expect(t.truncatedColumns).toBe(false);

    const withoutTotal = pivotTable({ ...result, rows: result.rows.slice(0, 2) }, q(1, 0, 2));
    expect(withoutTotal.columnTotals).toBeNull();
  });

  it("is one row without row dimensions", () => {
    const result = {
      columns: cols(1, 1),
      rows: [
        ["x", 1, "col", null, 1, null, 3],
        ["y", 4, "col", null, 2, null, 3],
        [null, 9, "all", null, null, null, null],
      ],
    };
    const t = pivotTable(result, q(1, 1));
    expect(t.rowHeaders).toEqual([[]]);
    expect(t.columnHeaders).toEqual([["x"], ["y"]]);
    expect(t.cells).toEqual([[[1], [4]]]);
    expect(t.rowTotals).toEqual([[9]]);
    expect(t.columnTotals).toBeNull();
    expect(t.truncatedColumns).toBe(true);
  });

  it("nests two column dimensions and two row dimensions", () => {
    const result = {
      columns: cols(4, 1),
      rows: [
        ["EU", "FR", 2023, "Q1", 1, "cell", 1, 1, 3, 3],
        ["EU", "FR", 2023, "Q2", 2, "cell", 1, 2, 3, 3],
        ["EU", "DE", 2024, "Q1", 3, "cell", 2, 3, 3, 3],
        ["US", "NY", 2023, "Q2", 4, "cell", 3, 2, 3, 3],
        [null, null, 2023, "Q1", 1, "col", null, 1, null, 3],
        [null, null, 2023, "Q2", 6, "col", null, 2, null, 3],
        [null, null, 2024, "Q1", 3, "col", null, 3, null, 3],
      ],
    };
    const t = pivotTable(result, q(4, 2));
    expect(t.rowHeaders).toEqual([["EU", "FR"], ["EU", "DE"], ["US", "NY"]]);
    expect(t.columnHeaders).toEqual([[2023, "Q1"], [2023, "Q2"], [2024, "Q1"]]);
    expect(t.cells[0]).toEqual([[1], [2], [null]]);
    expect(t.cells[2]).toEqual([[null], [4], [null]]);
    expect(t.columnTotals).toEqual([[1], [6], [3]]);
    expect(t.rowTotals).toBeNull();
  });

  it("is empty when nothing matched", () => {
    const t = pivotTable({ columns: cols(2, 1), rows: [[null, null, null, "all", null, null, null, null]] }, q(2, 1));
    expect(t.rowHeaders).toEqual([]);
    expect(t.cells).toEqual([]);
    const flat = pivotTable({ columns: cols(1, 1), rows: [[null, 0, "all", null, null, null, null]] }, q(1, 0));
    expect(flat.rowHeaders).toEqual([]);
  });

  it("reads a plain grouped result (no __kind) as cells in arrival order", () => {
    const t = pivotTable({ columns: ["d0", "d1", "m0"], rows: [["b", "x", 1], ["a", "y", 2], ["b", "y", 3]] }, q(2, 1));
    expect(t.rowHeaders).toEqual([["b"], ["a"]]);
    expect(t.columnHeaders).toEqual([["x"], ["y"]]);
    expect(t.cells).toEqual([[[1], [3]], [[null], [2]]]);
  });

  it("clamps pivotColumns to the dimensions and converts numeric strings", () => {
    const t = pivotTable({ columns: cols(1, 1), rows: [["x", "12.5", "col", null, 1, null, 1]] }, { ...q(1, 0), pivotColumns: 4 });
    expect(t.cells).toEqual([[[12.5]]]);
  });
});

describe("openPivotRows", () => {
  // EMEA > France > {Support, Cloud}, EMEA > Germany > {Support}, APAC > Japan > {Support}
  const tree = {
    rowHeaders: [
      ["EMEA", null, null],
      ["EMEA", "France", null],
      ["EMEA", "France", "Support"],
      ["EMEA", "France", "Cloud"],
      ["EMEA", "Germany", null],
      ["EMEA", "Germany", "Support"],
      ["APAC", null, null],
      ["APAC", "Japan", null],
      ["APAC", "Japan", "Support"],
    ],
    rowLevels: [1, 2, 3, 3, 2, 3, 1, 2, 3],
  };
  const open = (openLevels: number, toggled: string[] = []) => openPivotRows(tree, 3, openLevels, new Set(toggled));

  it("opens every group by default and closes groups from a level down", () => {
    expect(open(3).rows).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(open(1)).toEqual({ rows: [0, 6], closed: new Set([0, 6]) });
    expect(open(2)).toEqual({ rows: [0, 1, 4, 6, 7], closed: new Set([1, 4, 7]) });
  });

  it("flips one group against the default, keeping its own children's defaults", () => {
    expect(open(1, [pivotGroupKey(["EMEA"], 1)])).toEqual({ rows: [0, 1, 4, 6], closed: new Set([1, 4, 6]) });
    expect(open(3, [pivotGroupKey(["EMEA", "France"], 2)]).rows).toEqual([0, 1, 4, 5, 6, 7, 8]);
    // A group inside a closed group stays hidden whatever its own state.
    expect(open(3, [pivotGroupKey(["EMEA"], 1), pivotGroupKey(["EMEA", "France"], 2)]).rows).toEqual([0, 6, 7, 8]);
  });
});

describe("stickyRowTotalsLayout", () => {
  it("pins row totals with stacked right offsets when overflowing with room for values, and unpins when narrow", () => {
    // Wide overflowing pivot with 2 metrics: both total columns pin on the right.
    expect(stickyRowTotalsLayout(600, 180, [100, 100, 100, 100], [95, 70])).toEqual({ sticky: true, rights: [70, 0] });
    // Fits without horizontal scroll: nothing needs to pin.
    expect(stickyRowTotalsLayout(600, 180, [100, 100], [95])).toEqual({ sticky: false, rights: [0] });
    // Phone-width pivot with 1 row dim and room for a value column: Total still pins.
    expect(stickyRowTotalsLayout(306, 80, [100, 100, 100], [105])).toEqual({ sticky: true, rights: [0] });
    // Phone-width pivot where compact row headers + totals would hide values: unpins so values stay readable.
    expect(stickyRowTotalsLayout(306, 138, [100, 100, 100], [105])).toEqual({ sticky: false, rights: [0] });
    expect(stickyRowTotalsLayout(306, 138, [100, 100, 100], [95, 70])).toEqual({ sticky: false, rights: [70, 0] });
  });
});

describe("pivotLayout", () => {
  const layoutFor = (
    table: PivotTable,
    overrides: Partial<Parameters<typeof pivotLayout>[0]> = {},
  ) =>
    pivotLayout({
      table,
      fontFamily: "sans-serif",
      r: table.rowHeaders[0]?.length ?? 1,
      c: table.columnHeaders[0]?.length ?? 1,
      metricLabels: ["Revenue"],
      metricFields: [null],
      formats: [{}],
      showMetricRow: false,
      showRowTotals: table.rowTotals !== null,
      showColumnTotals: table.columnTotals !== null,
      showGrand: table.grandTotal !== null,
      sortable: true,
      multiSort: false,
      available: 800,
      leafRows: table.rowHeaders.flatMap((_, i) => ((table.rowLevels[i] ?? 1) === (table.rowHeaders[0]?.length ?? 1) ? [i] : [])),
      dimName: (i) => `Dim ${i}`,
      dimLabel: (v) => (v === null ? "" : String(v)),
      ...overrides,
    });

  it("widens a narrow inner column to fit its outer column-dimension header, capped on narrow viewports", () => {
    const table: PivotTable = {
      rowHeaders: [["North"]],
      rowLevels: [1],
      columnHeaders: [["Direct Enterprise Field Sales", "Q1"], ["OEM", "Q1"], ["OEM", "Q2"]],
      cells: [[[10], [20], [30]]],
      rowTotals: [[60]],
      columnTotals: [[10], [20], [30]],
      grandTotal: [60],
      totalRowCount: 1,
      totalColumnCount: 3,
      truncatedRows: false,
      truncatedColumns: false,
    };
    // Overflowing desktop width: Direct Enterprise Field Sales widens its single Q1 column well past OEM's Q1.
    const overflowing = layoutFor(table, { available: 400 });
    expect(overflowing.data[0]!).toBeGreaterThan(overflowing.data[1]! + 80);
    // Narrow phone width: header-driven width stays inside the visible value viewport so right-aligned numbers stay visible.
    const phone = layoutFor(table, { available: 240 });
    expect(phone.data[0]!).toBeLessThanOrEqual(240 - phone.rowHeaderWidths[0]!);
  });

  it("redistributes header growth past a capped child column to siblings with headroom", () => {
    const outer = "Global Enterprise Strategic Accounts & Partner Channel";
    const table: PivotTable = {
      rowHeaders: [["North"]],
      rowLevels: [1],
      columnHeaders: [
        [outer, "Very Long Child Column Header Name"],
        [outer, "Q1"],
        ["Other", "Q1"],
        ["Other", "Q2"],
        ["Other", "Q3"],
      ],
      cells: [[[10], [20], [30], [40], [50]]],
      rowTotals: [[150]],
      columnTotals: [[10], [20], [30], [40], [50]],
      grandTotal: [150],
      totalRowCount: 1,
      totalColumnCount: 5,
      truncatedRows: false,
      truncatedColumns: false,
    };
    const overflowing = layoutFor(table, { available: 500 });
    expect(overflowing.overflowsX).toBe(true);
    // Child 0 hits the 220px cap; remaining outer-header growth flows to child 1 so the pair fits the outer header.
    expect(overflowing.data[0]!).toBe(220);
    expect(overflowing.data[1]!).toBeGreaterThan(100);
    expect(overflowing.data[0]! + overflowing.data[1]!).toBeGreaterThanOrEqual(340);
  });

  it("spends wide-widget surplus on clamped row headers first, caps corner growth on narrow widgets, and fits multi-sort badges", () => {
    const table: PivotTable = {
      rowHeaders: [["North America - Enterprise Strategic Accounts (Tier 1)"]],
      rowLevels: [1],
      columnHeaders: [["Q1"], ["Q2"]],
      cells: [[[10], [20]]],
      rowTotals: [[30]],
      columnTotals: [[10], [20]],
      grandTotal: [30],
      totalRowCount: 1,
      totalColumnCount: 2,
      truncatedRows: false,
      truncatedColumns: false,
    };
    const wide = layoutFor(table, { available: 800 });
    // Surplus un-clips the row header past the 200px cap (within 50% of available) and fills available exactly.
    expect(wide.rowHeaderWidths[0]!).toBeGreaterThan(200);
    expect(wide.rowHeaderWidths[0]!).toBeLessThanOrEqual(400);
    expect(wide.total).toBe(800);

    // Narrow widget with short row values and a long corner column-dimension name keeps row header within 45% of available.
    const narrowCorner = layoutFor(
      { ...table, rowHeaders: [["Q1"]], columnHeaders: [["A", "1"], ["B", "1"], ["C", "1"], ["D", "1"]], cells: [[[1], [2], [3], [4]]], columnTotals: [[1], [2], [3], [4]] },
      { available: 300, c: 2, dimName: (i) => (i === 0 ? "Qtr" : "Very Long Sales Channel Distribution Method") },
    );
    expect(narrowCorner.rowHeaderWidths[0]!).toBeLessThanOrEqual(Math.floor(300 * 0.45));

    // Multi-sort reserves extra width on sortable Total headers so the priority badge does not clip "Total".
    const single = layoutFor(
      { ...table, columnHeaders: [["Col 1"], ["Col 2"], ["Col 3"], ["Col 4"], ["Col 5"], ["Col 6"]], cells: [[[1], [2], [3], [4], [5], [6]]], columnTotals: [[1], [2], [3], [4], [5], [6]] },
      { available: 400, multiSort: false },
    );
    const multi = layoutFor(
      { ...table, columnHeaders: [["Col 1"], ["Col 2"], ["Col 3"], ["Col 4"], ["Col 5"], ["Col 6"]], cells: [[[1], [2], [3], [4], [5], [6]]], columnTotals: [[1], [2], [3], [4], [5], [6]] },
      { available: 400, multiSort: true },
    );
    expect(multi.data[multi.data.length - 1]!).toBeGreaterThan(single.data[single.data.length - 1]!);
  });

  it("measures every row on large pivots so unsampled rows do not truncate or shift widths on re-sort", () => {
    const makeLarge = (wideAt: number): PivotTable => ({
      rowHeaders: Array.from({ length: 1000 }, (_, i) => [i === wideAt ? "R0001 Northern Territories" : `R${String(i).padStart(4, "0")}`]),
      rowLevels: Array.from({ length: 1000 }, () => 1),
      columnHeaders: [["Q1"], ["Q2"]],
      cells: Array.from({ length: 1000 }, (_, i) => (i === wideAt ? [[123456789012], [10]] : [[10], [20]])),
      rowTotals: Array.from({ length: 1000 }, (_, i) => (i === wideAt ? [123456789022] : [30])),
      columnTotals: [[100], [200]],
      grandTotal: [300],
      totalRowCount: 1000,
      totalColumnCount: 2,
      truncatedRows: false,
      truncatedColumns: false,
    });
    const atOne = layoutFor(makeLarge(1), { available: 400 });
    const atZero = layoutFor(makeLarge(0), { available: 400 });
    expect(atOne.rowHeaderWidths).toEqual(atZero.rowHeaderWidths);
    expect(atOne.data).toEqual(atZero.data);
  });
});

describe("buildPivotRowSpans / clippedPivotRowSpan", () => {
  it("clips merged row spans to a virtualized window while preserving full logical group rows", () => {
    // Leaf rows: APAC/(A/1, A/2, B/1), EMEA/(C/1, C/2) at table indexes [1, 2, 4, 6, 7]
    const rowHeaders = [
      ["APAC", null, null],
      ["APAC", "A", "1"],
      ["APAC", "A", "2"],
      ["APAC", "B", null],
      ["APAC", "B", "1"],
      ["EMEA", null, null],
      ["EMEA", "C", "1"],
      ["EMEA", "C", "2"],
    ];
    const leafRows = [1, 2, 4, 6, 7];
    const spans = buildPivotRowSpans(rowHeaders, leafRows, 3);

    // Window [1..3] cuts through APAC (leaf pos 0..2) and EMEA (leaf pos 3..4).
    expect(clippedPivotRowSpan(spans[0]!, 1, 1, 3)).toEqual({ rowSpan: 2, rows: [1, 2, 4] });
    expect(clippedPivotRowSpan(spans[0]!, 2, 1, 3)).toBeNull();
    expect(clippedPivotRowSpan(spans[0]!, 3, 1, 3)).toEqual({ rowSpan: 1, rows: [6, 7] });
    // Level 1 inside window [1..3]: A ends at pos 1 (rowSpan 1), B at pos 2 (rowSpan 1), C starts at pos 3 (clipped to 1).
    expect(clippedPivotRowSpan(spans[1]!, 1, 1, 3)).toEqual({ rowSpan: 1, rows: [1, 2] });
    expect(clippedPivotRowSpan(spans[1]!, 2, 1, 3)).toEqual({ rowSpan: 1, rows: [4] });
    expect(clippedPivotRowSpan(spans[1]!, 3, 1, 3)).toEqual({ rowSpan: 1, rows: [6, 7] });
  });

  it("mounts previous and next group tab stops outside the virtual window alongside any focused row", () => {
    expect(pivotVirtualSegments(0, 20, 0, true, [50])).toEqual([[0, 20], [50, 50]]);
    expect(pivotVirtualSegments(50, 70, 50, true, [0, 100])).toEqual([[0, 0], [50, 70], [100, 100]]);
    expect(pivotVirtualSegments(35, 65, 50, true, [100])).toEqual([[35, 49], [50, 65], [100, 100]]);
    expect(pivotVirtualSegments(20, 40, 19, true, [0, 50])).toEqual([[0, 0], [19, 40], [50, 50]]);
  });
});
