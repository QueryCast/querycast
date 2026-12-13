import type { DataWidget, Field, GeoSemantic, MetricRef, WidgetStyle } from "../../../document/types";
import type { GalleryItem } from "./types";

const revenue: Field = { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric", semantic: "currency" };
const margin: Field = { id: "margin", sourceName: "Margin", name: "Margin", type: "number", role: "metric", semantic: "percent" };
const place = (name: string, semantic: GeoSemantic): Field => ({ id: "place", sourceName: name, name, type: "text", role: "dimension", semantic });

const SUM: MetricRef = { fieldId: "revenue", agg: "sum" };

function item(
  title: string,
  type: "filledMap" | "bubbleMap",
  field: Field,
  rows: unknown[][],
  opts: { metrics?: MetricRef[]; style?: WidgetStyle; width?: number; height?: number } = {},
): GalleryItem {
  const metrics = opts.metrics ?? [SUM];
  const widget: DataWidget = {
    id: `map-${title}`,
    type,
    dataSourceId: "gallery",
    layout: { x: 0, y: 0, w: 24, h: 15 },
    query: { dimensions: [{ fieldId: field.id }], metrics, filters: [], sort: [] },
    style: { showTitle: true, numberFormat: "auto", ...opts.style },
  };
  return {
    title,
    widget,
    result: { columns: ["d0", ...metrics.map((_, i) => `m${i}`)], rows },
    dimensionFields: [field],
    metricFields: metrics.map((m) => (m.fieldId === "margin" ? margin : m.fieldId === "revenue" ? revenue : null)),
    width: opts.width,
    height: opts.height,
  };
}

export const items: GalleryItem[] = [
  item("Filled map: revenue by country", "filledMap", place("Country", "country"), [
    ["United States", 4_820_000],
    ["China", 2_910_000],
    ["Germany", 1_640_000],
    ["UK", 1_210_000],
    ["France", 980_000],
    ["Japan", 1_120_000],
    ["Brazil", 610_000],
    ["India", 870_000],
    ["Canada", 720_000],
    ["Australia", 690_000],
    ["South Africa", 210_000],
    ["Mexico", 340_000],
    ["Russia", 290_000],
    ["Argentina", 150_000],
    ["Nigeria", 90_000],
    ["Indonesia", 260_000],
    ["Sweden", 230_000],
    ["Egypt", 70_000],
  ]),
  item("Filled map: revenue by Australian state", "filledMap", place("State", "region"), [
    ["New South Wales", 412_000],
    ["VIC", 365_000],
    ["Queensland", 241_000],
    ["WA", 160_000],
    ["South Australia", 98_000],
    ["Tasmania", 31_000],
    ["ACT", 44_000],
    ["Northern Territory", 18_000],
  ]),
  item("Bubble map: revenue by city", "bubbleMap", place("City", "city"), [
    ["New York", 980_000],
    ["London", 860_000],
    ["Tokyo", 790_000],
    ["Sydney", 410_000],
    ["São Paulo", 300_000],
    ["Paris", 520_000],
    ["Singapore", 450_000],
    ["Mumbai", 260_000],
    ["Lagos", 90_000],
    ["Toronto", 330_000],
    ["Mexico City", 210_000],
    ["Berlin", 280_000],
    ["Cairo", 60_000],
    ["Auckland", 70_000],
  ]),
  item(
    "Bubble map: stores by lat/long, coloured by margin",
    "bubbleMap",
    place("Location", "latlong"),
    [
      ["-33.87, 151.21", 410_000, 0.22],
      ["-37.81, 144.96", 365_000, 0.18],
      ["-27.47, 153.03", 241_000, 0.27],
      ["-31.95, 115.86", 160_000, 0.12],
      ["-34.93, 138.6", 98_000, 0.31],
      ["-42.88, 147.33", 31_000, 0.09],
      ["-12.46, 130.84", 18_000, 0.35],
      ["-35.28, 149.13", 44_000, 0.2],
      ["-19.26, 146.82", 27_000, 0.15],
    ],
    { metrics: [SUM, { fieldId: "margin", agg: "avg" }], style: { mapScope: "AU" } },
  ),
  item("Filled map with values not on the map", "filledMap", place("Country", "country"), [
    ["Australia", 690_000],
    ["New Zealand", 120_000],
    ["EMEA", 900_000],
    ["Atlantis", 10_000],
    ["Japan", 1_120_000],
  ]),
  item("Filled map: regions with no country", "filledMap", place("Region", "region"), [
    ["APAC", 1_200_000],
    ["EMEA", 900_000],
    ["Americas", 1_500_000],
  ]),
];
