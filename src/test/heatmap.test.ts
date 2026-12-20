import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, FilterState, QuerySpec } from "../document/types";
import { buildHeatmapQuery } from "../query/heatmapQuery";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "visits",
  name: "Visits",
  kind: "csv",
  fileName: "visits.csv",
  fields: [
    { id: "store", sourceName: "Store", name: "Store", type: "text", role: "dimension" },
    { id: "slot", sourceName: "Slot", name: "Slot", type: "text", role: "dimension" },
    { id: "day", sourceName: "Day", name: "Day", type: "date", role: "dimension" },
    { id: "customer", sourceName: "Customer", name: "Customer", type: "text", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};

type Row = { Store: string | null; Slot: string | null; Revenue: number; Day?: string; Customer?: string };

const rows: Row[] = [
  ...Array.from({ length: 10 }, (_, i): Row => ({ Store: "Many", Slot: i < 5 ? "am" : "pm", Revenue: 10, Customer: `c${i % 3}` })),
  { Store: "Two", Slot: "am", Revenue: 50, Customer: "c1" },
  { Store: "Two", Slot: "pm", Revenue: 45, Customer: "c1" },
  { Store: "Big", Slot: "am", Revenue: 90, Customer: "c9" },
  { Store: "Tiny", Slot: "eve", Revenue: 1, Customer: "c1" },
];

function heatmap(query: Partial<QuerySpec> = {}): DataWidget {
  return {
    id: "hm",
    type: "heatmap",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 12, h: 10 },
    query: {
      dimensions: [{ fieldId: "store" }, { fieldId: "slot" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
      ...query,
    },
    style: {},
  };
}

async function run(widget: DataWidget, data: Row[] = rows, filters: FilterState = {}) {
  const report = { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [widget] }] };
  const result = await runWidgetQuery({ report, widgetId: widget.id, interaction: { filters, drill: {} }, rows: data });
  if (!("main" in result)) throw new Error("expected a chart result");
  const { columns, rows: out } = result.main;
  const col = (name: string) => columns.indexOf(name);
  return {
    columns,
    cells: out.map((r) => [r[col("d0")], r[col("d1")], r[col("m0")]]),
    xs: [...new Set(out.map((r) => r[col("d0")]))],
    ys: [...new Map(out.map((r) => [r[col("y_pos")], r[col("d1")]])).entries()].sort((a, b) => Number(a[0]) - Number(b[0])).map(([, v]) => v),
    counts: out.length ? [out[0]![col("x_count")], out[0]![col("y_count")]] : [],
  };
}

describe("heatmap results", () => {
  it("returns long rows of cells with each value's axis position", async () => {
    const { columns, cells, xs, ys, counts } = await run(heatmap());
    expect(columns).toEqual(["d0", "d1", "m0", "x_pos", "y_pos", "x_count", "y_count"]);
    expect(xs).toEqual(["Many", "Two", "Big", "Tiny"]);
    expect(ys).toEqual(["am", "pm", "eve"]);
    expect(counts).toEqual([4, 3]);
    expect(cells).toEqual([
      ["Many", "am", 50],
      ["Many", "pm", 50],
      ["Two", "am", 50],
      ["Two", "pm", 45],
      ["Big", "am", 90],
      ["Tiny", "eve", 1],
    ]);
  });

  it("keeps the top N on each axis by its total, not the biggest cells", async () => {
    const { xs, ys, cells } = await run(heatmap({ limit: 2, columnLimit: 1 }));
    expect(xs).toEqual(["Many", "Two"]);
    expect(ys).toEqual(["am"]);
    expect(cells).toEqual([
      ["Many", "am", 50],
      ["Two", "am", 50],
    ]);
  });

  it("ranks by average for an average metric", async () => {
    const { xs } = await run(heatmap({ metrics: [{ fieldId: "revenue", agg: "avg" }], limit: 2 }));
    expect(xs).toEqual(["Big", "Two"]); // 90, 47.5 (Many averages 10)
  });

  it("ranks by distinct count over the raw rows, not the sum of cells", async () => {
    const { xs, cells } = await run(heatmap({ metrics: [{ fieldId: "customer", agg: "count_distinct" }] }));
    expect(xs).toEqual(["Many", "Big", "Tiny", "Two"]);
    expect(cells.find(([x, y]) => x === "Many" && y === "am")?.[2]).toBe(3);
    expect(cells.find(([x, y]) => x === "Two" && y === "pm")?.[2]).toBe(1);
  });

  it("treats a NULL dimension value as a value on either axis", async () => {
    const data: Row[] = [...rows, { Store: null, Slot: "am", Revenue: 200 }, { Store: "Many", Slot: null, Revenue: 500 }];
    const { xs, ys, cells } = await run(heatmap({ limit: 2, columnLimit: 2 }), data);
    expect(xs).toEqual(["Many", null]);
    expect(ys).toEqual([null, "am"]);
    expect(cells).toEqual([
      ["Many", null, 500],
      ["Many", "am", 50],
      [null, "am", 200],
    ]);
  });

  it("applies widget filters and cross-filters before ranking", async () => {
    const filtered = await run(heatmap({ limit: 1, filters: [{ kind: "in", dimension: { fieldId: "slot" }, values: ["am"] }] }));
    expect(filtered.xs).toEqual(["Big"]); // am only: Big 90 > Many 50 = Two 50
    const crossFiltered = await run(heatmap({ limit: 1 }), rows, {
      other: { dataSourceId: source.id, sourceWidgetId: "other", clause: { kind: "in", dimension: { fieldId: "store" }, values: ["Tiny", "Two"] } },
    });
    expect(crossFiltered.xs).toEqual(["Two"]);
  });

  it("keeps a date axis's top values by the metric, shown in date order", async () => {
    const data: Row[] = [
      { Store: "A", Slot: "am", Revenue: 5, Day: "2024-03-01" },
      { Store: "A", Slot: "am", Revenue: 50, Day: "2024-01-01" },
      { Store: "A", Slot: "am", Revenue: 1, Day: "2024-02-01" },
      { Store: "A", Slot: "am", Revenue: 30, Day: "2024-04-01" },
      { Store: "B", Slot: "pm", Revenue: 4, Day: "2024-02-01" },
    ];
    const { xs, counts } = await run(heatmap({ dimensions: [{ fieldId: "day", granularity: "month" }, { fieldId: "slot" }], limit: 3 }), data);
    expect(xs.map((x) => String(x).slice(0, 10))).toEqual(["2024-01-01", "2024-02-01", "2024-04-01"]);
    expect(counts[0]).toBe(4);
  });

  it("keeps a date Y axis's top values by the metric too", async () => {
    const data: Row[] = [
      { Store: "A", Slot: "am", Revenue: 9, Day: "2024-01-01" },
      { Store: "A", Slot: "am", Revenue: 2, Day: "2024-02-01" },
      { Store: "A", Slot: "am", Revenue: 7, Day: "2024-03-01" },
    ];
    const { ys } = await run(heatmap({ dimensions: [{ fieldId: "store" }, { fieldId: "day", granularity: "month" }], columnLimit: 2 }), data);
    expect(ys.map((y) => String(y).slice(0, 10))).toEqual(["2024-01-01", "2024-03-01"]);
  });

  it("orders an axis by the sort when one is set", async () => {
    const { xs } = await run(heatmap({ sort: [{ column: "d0", dir: "asc" }] }));
    expect(xs).toEqual(["Big", "Many", "Tiny", "Two"]);
  });

  it("scans the table once, rejects invalid axis limits, and falls back until both axes and a metric are chosen", () => {
    const sqlSource = { table: "sales", fields: source.fields };
    const base = heatmap().query;
    expect(buildHeatmapQuery(base, sqlSource)?.match(/FROM "sales"/g)).toHaveLength(1);
    expect(buildHeatmapQuery({ ...base, metrics: [{ fieldId: "customer", agg: "count_distinct" }] }, sqlSource)?.match(/FROM "sales"/g)).toHaveLength(1);
    expect(() => buildHeatmapQuery({ ...base, limit: -1 }, sqlSource)).toThrow(/non-negative integer/);
    expect(() => buildHeatmapQuery({ ...base, columnLimit: 1.5 }, sqlSource)).toThrow(/non-negative integer/);
    expect(buildHeatmapQuery({ ...base, dimensions: [{ fieldId: "store" }] }, sqlSource)).not.toContain("hm_g");
    expect(buildHeatmapQuery({ ...base, dimensions: [], metrics: [] }, sqlSource)).toBeNull();
  });
});
