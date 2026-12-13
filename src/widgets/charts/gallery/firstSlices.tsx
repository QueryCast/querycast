import type { ChartType, DataWidget, Field, MetricRef, WidgetStyle } from "../../../document/types";
import type { GalleryItem } from "./types";

const field = (id: string, name: string, type: Field["type"], role: Field["role"], extra: Partial<Field> = {}): Field => ({ id, sourceName: id, name, type, role, ...extra });

const month = field("month", "Month", "date", "dimension");
const channel = field("channel", "Channel", "text", "dimension");
const region = field("region", "Region", "text", "dimension");
const product = field("product", "Product", "text", "dimension");
const segment = field("segment", "Segment", "text", "dimension");
const revenue = field("revenue", "Revenue", "number", "metric", { semantic: "currency" });
const margin = field("margin", "Margin", "number", "metric", { semantic: "percent" });
const orders = field("orders", "Orders", "number", "metric");
const price = field("price", "Price", "number", "metric", { semantic: "currency" });
const units = field("units", "Units sold", "number", "metric");

let seq = 0;
function widget(type: ChartType, dimensions: { fieldId: string; granularity?: "month" }[], metrics: MetricRef[], style: WidgetStyle = {}): DataWidget {
  return {
    id: `gallery-first-${type}-${seq++}`,
    type,
    dataSourceId: "gallery",
    layout: { x: 0, y: 0, w: 24, h: 14 },
    query: { dimensions, metrics, filters: [], sort: [] },
    style: { showTitle: true, ...style },
  };
}

const sum = (f: Field): MetricRef => ({ fieldId: f.id, agg: "sum" });
const avg = (f: Field): MetricRef => ({ fieldId: f.id, agg: "avg" });
const byMonth = [{ fieldId: "month", granularity: "month" as const }];

const months = ["2024-01-01", "2024-02-01", "2024-03-01", "2024-04-01", "2024-05-01", "2024-06-01", "2024-07-01", "2024-08-01"];
const channelRows = months.flatMap((m, i) => [
  [m, "Web", 42000 + i * 5200 + (i % 3) * 3100, false],
  [m, "Stores", 38000 + (i % 4) * 2500 - i * 600, false],
  [m, "Partners", 12000 + i * 2100, false],
]);

export const items: GalleryItem[] = [
  {
    title: "Area · stacked by channel, average line",
    widget: widget("area", [...byMonth, { fieldId: "channel" }], [sum(revenue)], {
      stacked: true,
      showLegend: true,
      referenceLines: [{ kind: "average", dashed: true }],
    }),
    result: { columns: ["d0", "d1", "m0", "other"], rows: channelRows },
    dimensionFields: [month, channel],
    metricFields: [revenue],
  },
  {
    title: "Area · 100% stacked, 50% line",
    widget: widget("area", [...byMonth, { fieldId: "channel" }], [sum(revenue)], {
      percentStacked: true,
      stacked: true,
      showLegend: true,
      legendPosition: "bottom",
      referenceLines: [{ kind: "constant", value: 50, label: "Half", color: "text", dashed: true }],
    }),
    result: { columns: ["d0", "d1", "m0", "other"], rows: channelRows },
    dimensionFields: [month, channel],
    metricFields: [revenue],
  },
  {
    title: "Area · one metric, trend line",
    widget: widget("area", byMonth, [sum(orders)], { smooth: true, trendLine: { kind: "linear" } }),
    result: { columns: ["d0", "m0"], rows: months.map((m, i) => [m, 820 + i * 64 + (i % 2) * 140]) },
    dimensionFields: [month],
    metricFields: [orders],
  },
  {
    title: "Combo · revenue bars, margin line (right), target",
    widget: widget("combo", [{ fieldId: "region" }], [sum(revenue), avg(margin)], {
      showLegend: true,
      referenceLines: [{ kind: "constant", value: 150000, label: "Target", color: "negative", dashed: true }],
    }),
    result: {
      columns: ["d0", "m0", "m1"],
      rows: [
        ["North", 182000, 0.18],
        ["South", 141000, 0.27],
        ["East", 98000, 0.22],
        ["West", 205000, 0.12],
        ["Central", 76000, 0.31],
      ],
    },
    dimensionFields: [region],
    metricFields: [revenue, margin],
  },
  {
    title: "Combo · two bars left, line right, fixed right axis",
    widget: widget("combo", byMonth, [sum(revenue), sum(price), sum(orders)], {
      showLegend: true,
      comboSeries: [{}, { type: "bar", axis: "left" }, { type: "line", axis: "right" }],
      axisMin2: 0,
      axisMax2: 2000,
      referenceLines: [{ kind: "median", metric: 2, color: "accent" }],
    }),
    result: { columns: ["d0", "m0", "m1", "m2"], rows: months.slice(0, 6).map((m, i) => [m, 52000 + i * 4100, 31000 + (i % 3) * 5200, 900 + i * 120]) },
    dimensionFields: [month],
    metricFields: [revenue, price, orders],
  },
  {
    title: "Scatter · price vs units, linear trend, P90, median price",
    widget: widget("scatter", [{ fieldId: "product" }], [avg(price), sum(units)], {
      trendLine: { kind: "linear" },
      referenceLines: [
        { kind: "percentile", value: 90, metric: 1, dashed: true, color: "warning" },
        { kind: "median", metric: 0, label: "Median price", color: "mutedText" },
      ],
    }),
    result: {
      columns: ["d0", "m0", "m1"],
      rows: Array.from({ length: 28 }, (_, i) => {
        const p = 8 + ((i * 37) % 90);
        return [`Product ${i + 1}`, p, Math.round(2400 - p * 18 + ((i * 53) % 700))];
      }),
    },
    dimensionFields: [product],
    metricFields: [price, units],
  },
  {
    title: "Bubble · coloured by segment, sized by revenue",
    widget: widget("scatter", [{ fieldId: "product" }, { fieldId: "segment" }], [avg(price), sum(units), sum(revenue)], { showLegend: true }),
    result: {
      columns: ["d0", "d1", "m0", "m1", "m2"],
      rows: Array.from({ length: 18 }, (_, i) => {
        const p = 12 + ((i * 29) % 80);
        const u = Math.round(1800 - p * 12 + ((i * 41) % 500));
        return [`Item ${i + 1}`, ["Consumer", "Business", "Education"][i % 3], p, u, p * u];
      }),
    },
    dimensionFields: [product, segment],
    metricFields: [price, units, revenue],
  },
  {
    title: "Bar · horizontal, fixed axis, average line",
    widget: widget("bar", [{ fieldId: "region" }], [sum(orders)], {
      horizontal: true,
      axisMin: 0,
      axisMax: 5000,
      referenceLines: [{ kind: "average", label: "Avg", dashed: true, color: "accent" }],
    }),
    result: { columns: ["d0", "m0"], rows: [["West", 4210], ["North", 3380], ["South", 2950], ["East", 1720], ["Central", 980]] },
    dimensionFields: [region],
    metricFields: [orders],
    height: 260,
  },
];
