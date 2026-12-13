import type { ChartType, DataWidget, Field, MetricRef, WidgetStyle } from "../../../document/types";
import type { GalleryItem } from "./types";

const field = (id: string, name: string, type: Field["type"], role: Field["role"]): Field => ({ id, sourceName: id, name, type, role });

const stage = field("stage", "Stage", "text", "dimension");
const category = field("category", "Category", "text", "dimension");
const product = field("product", "Product", "text", "dimension");
const month = field("month", "Month", "text", "dimension");
const users = field("users", "Users", "number", "metric");
const revenue = field("revenue", "Revenue", "number", "metric");
const profit = field("profit", "Profit", "number", "metric");
const quota = field("quota", "Quota", "number", "metric");

function widget(type: ChartType, dimensions: Field[], metrics: MetricRef[], style: WidgetStyle = {}): DataWidget {
  return {
    id: `gallery-${type}-${dimensions.length}-${JSON.stringify(style).length}`,
    type,
    dataSourceId: "gallery",
    layout: { x: 0, y: 0, w: 16, h: 14 },
    query: { dimensions: dimensions.map((d) => ({ fieldId: d.id })), metrics, filters: [], sort: [] },
    style: { showTitle: true, ...style },
  };
}

const sum = (f: Field): MetricRef => ({ fieldId: f.id, agg: "sum" });

const funnelRows = [
  ["Visited site", 48210],
  ["Signed up", 12940],
  ["Started trial", 6120],
  ["Activated", 3315],
  ["Paid", 1280],
];

export const items: GalleryItem[] = [
  {
    title: "Funnel · data labels",
    widget: widget("funnel", [stage], [sum(users)], { showLabels: true }),
    result: { columns: ["d0", "m0"], rows: funnelRows },
    dimensionFields: [stage],
    metricFields: [users],
  },
  {
    title: "Funnel · small, names only",
    widget: widget("funnel", [stage], [sum(users)]),
    result: { columns: ["d0", "m0"], rows: funnelRows },
    dimensionFields: [stage],
    metricFields: [users],
    width: 240,
    height: 180,
  },
  {
    title: "Treemap · one level",
    widget: widget("treemap", [category], [sum(revenue)], { numberFormat: "currency", showLabels: true }),
    result: {
      columns: ["d0", "m0"],
      rows: [
        ["Electronics", 412000],
        ["Home & Garden", 268500],
        ["Clothing", 199000],
        ["Sports", 121300],
        ["Toys", 88400],
        ["Books", 52100],
        ["Grocery", 31900],
        ["Returns", -12000],
      ],
    },
    dimensionFields: [category],
    metricFields: [revenue],
  },
  {
    title: "Treemap · two levels with Others",
    widget: widget("treemap", [category, product], [sum(revenue)], { numberFormat: "currency" }),
    result: {
      columns: ["d0", "d1", "m0", "other"],
      rows: [
        ["Electronics", "Laptops", 180000, false],
        ["Electronics", "Phones", 140000, false],
        ["Electronics", "Audio", 52000, false],
        ["Electronics", null, 40000, true],
        ["Home & Garden", "Furniture", 120000, false],
        ["Home & Garden", "Kitchen", 98000, false],
        ["Home & Garden", null, 50500, true],
        ["Clothing", "Women", 92000, false],
        ["Clothing", "Men", 71000, false],
        ["Clothing", null, 36000, true],
        ["Sports", "Outdoor", 70300, false],
        ["Sports", "Fitness", 51000, false],
      ],
    },
    dimensionFields: [category, product],
    metricFields: [revenue],
  },
  {
    title: "Waterfall · total, data labels",
    widget: widget("waterfall", [month], [sum(profit)], { numberFormat: "currency", showLabels: true }),
    result: {
      columns: ["d0", "m0"],
      rows: [
        ["Jan", 42000],
        ["Feb", 18500],
        ["Mar", -26000],
        ["Apr", 31000],
        ["May", null],
        ["Jun", -12500],
        ["Jul", 22800],
      ],
    },
    dimensionFields: [month],
    metricFields: [profit],
  },
  {
    title: "Waterfall · crossing zero, no total",
    widget: widget("waterfall", [month], [sum(profit)], { waterfallTotal: false }),
    result: {
      columns: ["d0", "m0"],
      rows: [
        ["Q1", 12000],
        ["Q2", -30000],
        ["Q3", -8000],
        ["Q4", 41000],
      ],
    },
    dimensionFields: [month],
    metricFields: [profit],
  },
  {
    title: "Gauge · target",
    widget: widget("gauge", [], [sum(revenue), sum(quota)], { numberFormat: "currency" }),
    result: { columns: ["m0", "m1"], rows: [[734000, 900000]] },
    dimensionFields: [],
    metricFields: [revenue, quota],
    width: 280,
    height: 200,
  },
  {
    title: "Gauge · bands and target",
    widget: widget("gauge", [], [sum(revenue), sum(quota)], {
      numberFormat: "currency",
      gaugeMax: 1000000,
      gaugeBands: [
        { to: 500000, color: "negative" },
        { to: 800000, color: "warning" },
      ],
    }),
    result: { columns: ["m0", "m1"], rows: [[734000, 900000]] },
    dimensionFields: [],
    metricFields: [revenue, quota],
    width: 280,
    height: 200,
  },
  {
    title: "Gauge · fixed target",
    widget: widget("gauge", [], [sum(revenue)], { numberFormat: "currency", gaugeTarget: 1200000 }),
    result: { columns: ["m0"], rows: [[734000]] },
    dimensionFields: [],
    metricFields: [revenue],
    width: 280,
    height: 200,
  },
  {
    title: "Bullet · fixed target",
    widget: widget("gauge", [], [sum(users)], { gaugeDisplay: "bullet", gaugeTarget: 1500 }),
    result: { columns: ["m0"], rows: [[1234]] },
    dimensionFields: [],
    metricFields: [users],
    width: 380,
    height: 130,
  },
  {
    title: "Gauge · small",
    widget: widget("gauge", [], [sum(users)]),
    result: { columns: ["m0"], rows: [[73]] },
    dimensionFields: [],
    metricFields: [users],
    width: 160,
    height: 110,
  },
  {
    title: "Bullet · bands and target",
    widget: widget("gauge", [], [sum(revenue), sum(quota)], {
      numberFormat: "currency",
      gaugeDisplay: "bullet",
      gaugeBands: [
        { to: 500000, color: "negative" },
        { to: 800000, color: "warning" },
      ],
    }),
    result: { columns: ["m0", "m1"], rows: [[734000, 900000]] },
    dimensionFields: [],
    metricFields: [revenue, quota],
    width: 380,
    height: 150,
  },
  {
    title: "Bullet · no bands",
    widget: widget("gauge", [], [sum(users)], { gaugeDisplay: "bullet" }),
    result: { columns: ["m0"], rows: [[1234]] },
    dimensionFields: [],
    metricFields: [users],
    width: 380,
    height: 110,
  },
];
