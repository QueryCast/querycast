import { newId } from "../document/ids";
import { createPage } from "../document/factory";
import type { DataWidget, DimensionRef, MetricRef, Report, Widget, WidgetLayout } from "../document/types";

export const SAMPLE_REPORT_NAME = "Sample report";
/** The library opens a new report with this hash to fill it with the sample once it loads. */
export const SAMPLE_REPORT_HASH = "#sample";
const SAMPLE_ORDERS_FILE_NAME = "sample-orders.csv";

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function localYesterday(now: Date): number {
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - DAY_MS;
}

/**
 * Moves every order date by whole weeks so the last one falls in the week ending yesterday: date presets such as
 * "Last 90 days" then land on data, and weekday patterns survive. Expects ISO dates in the first column, sorted.
 */
export function shiftOrderDates(csv: string, now = new Date()): string {
  const lines = csv.trimEnd().split("\n");
  const last = Date.parse(`${lines.at(-1)!.slice(0, 10)}T00:00:00Z`);
  const shift = Math.floor((localYesterday(now) - last) / (7 * DAY_MS)) * 7 * DAY_MS;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    lines[i] = isoDay(Date.parse(`${line.slice(0, 10)}T00:00:00Z`) + shift) + line.slice(10);
  }
  return lines.join("\n") + "\n";
}

export async function sampleOrdersFile(): Promise<File> {
  const { default: csv } = await import("./sampleOrders.csv?raw");
  return new File([shiftOrderDates(csv)], SAMPLE_ORDERS_FILE_NAME, { type: "text/csv" });
}

const GUIDE =
  "Sample data from a fictional shop. Click a bar, a tile, a country or a table row to filter the other charts, and " +
  "turn on Drill on the region and category charts to go one level down. It is a normal report: change anything.";

/** Lays out the sample report on the loaded sample orders. Mutates an immer draft. */
export function layOutSampleReport(r: Report, dataSourceId: string): void {
  const ds = r.dataSources.find((d) => d.id === dataSourceId);
  if (!ds) return;
  const field = (sourceName: string) => {
    const f = ds.fields.find((x) => x.sourceName === sourceName);
    if (!f) throw new Error(`The sample data has no ${sourceName} column.`);
    return f;
  };
  const date = field("order_date").id;
  const region = field("region").id;
  const country = field("country").id;
  const category = field("category").id;
  const product = field("product").id;
  const channel = field("channel").id;
  const units = field("units").id;
  const revenue = field("revenue");
  Object.assign(revenue, { semantic: "currency", currency: "USD" });

  const sumRevenue: MetricRef = { fieldId: revenue.id, agg: "sum" };
  const orders: MetricRef = { fieldId: "*", agg: "count", label: "Orders" };
  const sumUnits: MetricRef = { fieldId: units, agg: "sum" };
  const dim = (fieldId: string): DimensionRef => ({ fieldId });

  const widget = (
    type: DataWidget["type"],
    layout: WidgetLayout,
    query: Partial<DataWidget["query"]>,
    rest: Partial<DataWidget> = {},
  ): DataWidget => ({
    id: newId("widget"),
    type,
    dataSourceId: ds.id,
    layout,
    query: { dimensions: [], metrics: [], filters: [], sort: [], ...query },
    style: { showTitle: true, showLegend: false, numberFormat: "auto" },
    ...rest,
  });
  const scorecard = (x: number, metric: MetricRef) =>
    widget("scorecard", { x, y: 8, w: 12, h: 9 }, { metrics: [metric] }, {
      comparison: "previousPeriod",
      style: { showTitle: false, showLegend: false, numberFormat: "auto", showSparkline: true },
    });

  const widgets: Widget[] = [
    {
      id: newId("widget"),
      kind: "text",
      layout: { x: 0, y: 0, w: 48, h: 5 },
      text: {
        blocks: [
          { type: "heading", level: 2, runs: [{ text: "Shop sales" }] },
          { type: "paragraph", runs: [{ text: GUIDE }] },
        ],
      },
    },
    widget("daterange", { x: 0, y: 5, w: 16, h: 3 }, { dimensions: [dim(date)] }, {
      style: { showTitle: true },
      defaultDateRange: { kind: "relative", preset: "last90" },
      urlName: "order_date",
    }),
    widget("dropdown", { x: 16, y: 5, w: 12, h: 3 }, { dimensions: [dim(channel)] }, { style: { showTitle: true }, urlName: "channel" }),
    scorecard(0, sumRevenue),
    scorecard(12, orders),
    scorecard(24, sumUnits),
    scorecard(36, { fieldId: revenue.id, agg: "avg", label: "Average order value" }),
    widget("line", { x: 0, y: 17, w: 30, h: 15 }, {
      dimensions: [{ fieldId: date, granularity: "week" }],
      metrics: [sumRevenue],
      sort: [{ column: "d0", dir: "asc" }],
    }, {
      comparison: "previousYear",
      style: { showTitle: true, showLegend: true, numberFormat: "auto", title: "Revenue by week" },
    }),
    widget("treemap", { x: 30, y: 17, w: 18, h: 15 }, {
      dimensions: [dim(category)],
      metrics: [sumRevenue],
      sort: [{ column: "m0", dir: "desc" }],
      limit: 20,
    }, {
      drill: { hierarchy: [dim(category), dim(product)] },
      style: { showTitle: true, showLegend: false, numberFormat: "auto", title: "Revenue by category" },
    }),
    widget("bar", { x: 0, y: 32, w: 24, h: 15 }, {
      dimensions: [dim(region), dim(channel)],
      metrics: [sumRevenue],
      sort: [{ column: "m0", dir: "desc" }],
      limit: 10,
    }, {
      drill: { hierarchy: [dim(region), dim(country)] },
      style: { showTitle: true, showLegend: true, numberFormat: "auto", title: "Revenue by region and channel", stacked: true },
    }),
    widget("filledMap", { x: 24, y: 32, w: 24, h: 15 }, {
      dimensions: [dim(country)],
      metrics: [sumRevenue],
      sort: [{ column: "m0", dir: "desc" }],
      limit: 500,
    }, { style: { showTitle: true, showLegend: false, numberFormat: "auto", title: "Revenue by country" } }),
    widget("table", { x: 0, y: 47, w: 48, h: 22 }, {
      dimensions: [dim(product), dim(category)],
      metrics: [sumRevenue, sumUnits, orders],
      sort: [{ column: "m0", dir: "desc" }],
    }, {
      comparison: "previousPeriod",
      style: {
        showTitle: true,
        showLegend: false,
        numberFormat: "auto",
        title: "Products",
        showTotals: true,
        pageSize: 10,
        comparisonDisplay: "percent",
        heatmaps: [{ field: { fieldId: revenue.id, agg: "sum" }, low: "surface", high: "accent" }],
      },
    }),
  ];

  let page = r.pages[0];
  if (!page || page.widgets.length > 0) {
    page = createPage(SAMPLE_REPORT_NAME);
    r.pages.push(page);
  }
  page.widgets.push(...widgets);
}
