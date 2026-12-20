import type { QueryResult } from "../../../query/result";
import type { DataWidget, Field, MetricRef, ScalarValue } from "../../../document/types";
import type { GalleryItem } from "./types";

const region: Field = { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" };
const country: Field = { id: "country", sourceName: "Country", name: "Country", type: "text", role: "dimension", semantic: "country" };
const orderDate: Field = { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension" };
const channel: Field = { id: "channel", sourceName: "Channel", name: "Channel", type: "text", role: "dimension" };
const revenue: Field = { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric", semantic: "currency", currency: "USD" };
const customer: Field = { id: "customer", sourceName: "Customer", name: "Customer", type: "text", role: "dimension" };

type Fact = { dims: ScalarValue[]; values: number[] };

function pivotResult(facts: Fact[], rows: number, metricCount: number, opts: { rowLimit?: number; columnLimit?: number; rowOrder?: "asc" } = {}): QueryResult {
  const dims = facts[0]!.dims.length;
  const cols = dims - rows;
  const key = (v: ScalarValue[]) => JSON.stringify(v);
  const add = (map: Map<string, { dims: ScalarValue[]; values: number[] }>, d: ScalarValue[], values: number[]) => {
    const k = key(d);
    const entry = map.get(k) ?? { dims: d, values: new Array<number>(metricCount).fill(0) };
    values.forEach((v, i) => (entry.values[i]! += v));
    map.set(k, entry);
  };
  const cells = new Map<string, Fact>();
  const rowTotals = new Map<string, Fact>();
  const colTotals = new Map<string, Fact>();
  const all = new Array<number>(metricCount).fill(0);
  for (const f of facts) {
    add(cells, f.dims, f.values);
    add(rowTotals, f.dims.slice(0, rows), f.values);
    add(colTotals, f.dims.slice(rows), f.values);
    f.values.forEach((v, i) => (all[i]! += v));
  }
  const cmp = (a: ScalarValue[], b: ScalarValue[]) => key(a).localeCompare(key(b));
  const rankedRows = [...rowTotals.values()].sort((a, b) => (opts.rowOrder === "asc" ? cmp(a.dims, b.dims) : b.values[0]! - a.values[0]!));
  const shownRows = rankedRows.slice(0, opts.rowLimit ?? rankedRows.length);
  const rankedCols = [...colTotals.values()].sort((a, b) => b.values[0]! - a.values[0]!);
  const shownCols = rankedCols.slice(0, opts.columnLimit ?? 20).sort((a, b) => cmp(a.dims, b.dims));
  const rn = new Map(shownRows.map((r, i) => [key(r.dims), i + 1]));
  const cn = new Map(shownCols.map((c, i) => [key(c.dims), i + 1]));
  const nulls = (n: number) => new Array<null>(n).fill(null);
  const packed = new Map<number, string[]>();
  if (cols > 0) {
    for (const cell of cells.values()) {
      const r = rn.get(key(cell.dims.slice(0, rows)));
      const c = cn.get(key(cell.dims.slice(rows)));
      if (r !== undefined && c !== undefined) packed.set(r, [...(packed.get(r) ?? []), `${c}:${cell.values.join(",")}`]);
    }
  }
  const out: unknown[][] = [[...nulls(dims), ...all, "all", null, null, null, null, null]];
  if (cols > 0) for (const c of shownCols) out.push([...nulls(rows), ...c.dims, ...c.values, "col", null, cn.get(key(c.dims)), null, rankedCols.length, null]);
  shownRows.forEach((r, i) => out.push([...r.dims, ...nulls(cols), ...r.values, "row", i + 1, null, rankedRows.length, null, packed.get(i + 1)?.join("|") ?? null]));
  return {
    columns: [...Array.from({ length: dims }, (_, i) => `d${i}`), ...Array.from({ length: metricCount }, (_, i) => `m${i}`), "__kind", "__rn", "__cn", "__total_rows", "__total_cols", "__cells"],
    rows: out,
  };
}

function widget(id: string, dims: DataWidget["query"]["dimensions"], pivotColumns: number, metrics: MetricRef[], style: DataWidget["style"] = {}): DataWidget {
  return {
    id,
    type: "pivot",
    dataSourceId: "gallery",
    layout: { x: 0, y: 0, w: 28, h: 17 },
    query: { dimensions: dims, ...(pivotColumns > 0 && { pivotColumns }), metrics, filters: [], sort: [], limit: 100 },
    style,
  };
}

// Deterministic pseudo-random numbers, so screenshots are stable.
function seeded(seed: number) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

const rand = seeded(7);
const REGIONS = ["North", "South", "East", "West"];
const YEARS = ["2023-01-01", "2024-01-01", "2025-01-01"];
const regionYear: Fact[] = REGIONS.flatMap((r, ri) =>
  YEARS.map((y, yi) => ({ dims: [r, y], values: [Math.round((80 + ri * 35 + yi * 22 + rand() * 40) * 1000), Math.round(300 + ri * 90 + rand() * 200)] })),
);

const COUNTRIES: [string, string][] = [
  ["Europe", "France"],
  ["Europe", "Germany"],
  ["Europe", "Spain"],
  ["Americas", "Brazil"],
  ["Americas", "Canada"],
  ["Americas", "United States"],
  ["Asia Pacific", "Australia"],
  ["Asia Pacific", "Japan"],
];
const CHANNELS = ["Online", "Partner", "Retail"];
const countryChannel: Fact[] = COUNTRIES.flatMap(([reg, c], ci) =>
  CHANNELS.flatMap((ch, chi) => (ci === 3 && chi === 1 ? [] : [{ dims: [reg, c, ch], values: [Math.round((20 + ci * 9 + chi * 14 + rand() * 30) * 1000)] }])),
);

const MONTHS = Array.from({ length: 24 }, (_, i) => `${2024 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01`);
const monthly: Fact[] = MONTHS.map((m, i) => ({ dims: [m], values: [Math.round((40 + i * 3 + rand() * 25) * 1000), Math.round(120 + rand() * 80)] }));

const sumRevenue: MetricRef = { fieldId: "revenue", agg: "sum" };
const orders: MetricRef = { fieldId: "*", agg: "count" };
const customers: MetricRef = { fieldId: "customer", agg: "count_distinct" };

export const items: GalleryItem[] = [
  {
    title: "Pivot: region x year, two metrics, totals",
    widget: widget("pivot-region-year", [{ fieldId: "region" }, { fieldId: "order_date", granularity: "year" }], 1, [sumRevenue, orders]),
    result: pivotResult(regionYear, 1, 2),
    dimensionFields: [region, orderDate],
    metricFields: [revenue, null],
    width: 1000,
    height: 260,
  },
  {
    title: "Pivot: region and country x channel",
    widget: widget("pivot-country-channel", [{ fieldId: "region" }, { fieldId: "country" }, { fieldId: "channel" }], 1, [sumRevenue]),
    result: pivotResult(countryChannel, 2, 1, { rowOrder: "asc" }),
    dimensionFields: [region, country, channel],
    metricFields: [revenue],
    width: 680,
    height: 340,
  },
  {
    title: "Pivot: heatmap on revenue, rules on orders and a region",
    widget: widget("pivot-formatted", [{ fieldId: "region" }, { fieldId: "order_date", granularity: "year" }], 1, [sumRevenue, orders], {
      heatmaps: [{ field: { fieldId: "revenue", agg: "sum" }, low: "surface", high: "accent" }],
      conditionalFormatting: [
        { kind: "metric", target: "cell", field: { fieldId: "*", agg: "count" }, condition: { op: "lt", value: 450 }, background: "negative" },
        { kind: "dimension", target: "cell", field: { fieldId: "region" }, condition: { op: "equals", value: "West" }, text: "positive" },
      ],
    }),
    result: pivotResult(regionYear, 1, 2),
    dimensionFields: [region, orderDate],
    metricFields: [revenue, null],
    width: 1000,
    height: 260,
  },
  {
    title: "Pivot: rows only, cut at 18 rows",
    widget: widget("pivot-months", [{ fieldId: "order_date", granularity: "month" }], 0, [sumRevenue, customers]),
    result: pivotResult(monthly, 1, 2, { rowLimit: 18, rowOrder: "asc" }),
    dimensionFields: [orderDate],
    metricFields: [revenue, customer],
    width: 420,
    height: 300,
  },
];
