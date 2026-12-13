import type { DataWidget, DimensionRef, Field, MetricRef, WidgetStyle } from "../../../document/types";
import type { GalleryItem } from "./types";

const text = (id: string, name: string): Field => ({ id, sourceName: name, name, type: "text", role: "dimension" });
const hour: Field = { id: "hour", sourceName: "Hour", name: "Hour", type: "number", role: "dimension" };
const date: Field = { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension" };
const weekday = text("weekday", "Weekday");
const region = text("region", "Region");
const category = text("category", "Category");
const channel = text("channel", "Channel");
const orders: Field = { id: "orders", sourceName: "Orders", name: "Orders", type: "number", role: "metric" };
const change: Field = { id: "change", sourceName: "Margin change", name: "Margin change", type: "number", role: "metric", numberFormat: "percent" };
const revenue: Field = { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric", semantic: "currency" };

function widget(id: string, dimensions: DimensionRef[], metric: MetricRef, style: WidgetStyle = {}): DataWidget {
  return {
    id,
    type: "heatmap",
    dataSourceId: "gallery",
    layout: { x: 0, y: 0, w: 24, h: 15 },
    query: { dimensions, metrics: [metric], filters: [], sort: [], limit: 20 },
    style: { showTitle: true, ...style },
  };
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const weekdayHourRows = Array.from({ length: 24 }, (_, h) =>
  WEEKDAYS.map((day, d) => {
    const weekend = d >= 5;
    const peak = weekend
      ? 70 * Math.exp(-((h - 11) ** 2) / 10)
      : 55 * Math.exp(-((h - 12.5) ** 2) / 3) + 80 * Math.exp(-((h - 19) ** 2) / 4);
    const base = h < 6 ? 2 : 12;
    return [h, day, Math.round(base + peak + ((h * 7 + d * 13) % 9)), h + 1, d + 1];
  }),
)
  .flat()
  .filter((row) => !(Number(row[0]) < 5 && row[1] === "Mon")); // a few empty cells stay blank

const REGIONS = ["North", "South", "East", "West", "Central"];
const CATEGORIES = ["Furniture", "Office", "Tech", "Garden"];
const marginRows = REGIONS.flatMap((r, ri) =>
  CATEGORIES.map((c, ci) => [r, c, Math.round(((ri * 5 + ci * 3) % 11) - 5 + (ri === 2 ? -3 : 0)) / 100]),
);

const MONTHS = Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}-01`);
const CHANNELS = ["Online", "Retail", "Partner", "Phone", "Catalogue"];
const monthRows = MONTHS.flatMap((m, mi) =>
  CHANNELS.map((c, ci) => [m, c, Math.round((5 - ci) * 18000 * (1 + 0.35 * Math.sin((mi + ci) / 1.7)) + mi * 900), mi + 1, ci + 1, 12, 8]),
);

export const items: GalleryItem[] = [
  {
    title: "Heatmap: orders by hour and weekday",
    widget: widget("hm-week", [{ fieldId: "hour" }, { fieldId: "weekday" }], { fieldId: "orders", agg: "sum" }),
    result: { columns: ["d0", "d1", "m0", "x_pos", "y_pos"], rows: weekdayHourRows },
    dimensionFields: [hour, weekday],
    metricFields: [orders],
    width: 640,
    height: 260,
  },
  {
    title: "Heatmap: margin change, diverging, labels",
    widget: widget("hm-div", [{ fieldId: "region" }, { fieldId: "category" }], { fieldId: "change", agg: "avg" }, { heatmapScale: "diverging", showLabels: true }),
    result: { columns: ["d0", "d1", "m0"], rows: marginRows },
    dimensionFields: [region, category],
    metricFields: [change],
    width: 420,
    height: 260,
  },
  {
    title: "Heatmap: revenue by month and channel, scale shown",
    widget: widget("hm-date", [{ fieldId: "order_date", granularity: "month" }, { fieldId: "channel" }], { fieldId: "revenue", agg: "sum" }, { showLegend: true, showLabels: true }),
    result: { columns: ["d0", "d1", "m0", "x_pos", "y_pos", "x_count", "y_count"], rows: monthRows },
    dimensionFields: [date, channel],
    metricFields: [revenue],
    width: 760,
    height: 300,
  },
];
