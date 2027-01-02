import { describe, expect, it } from "vitest";
import { newId } from "./ids";
import { dataWidgetsOf } from "./selectors";
import { migrate, parseReport, serializeReport } from "./serialize";
import { defaultTheme, themeById, themes } from "./themes";
import { isLiveSource, type DataWidget, type Report, type SavedFilter } from "./types";

const PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeRichReport(): Report {
  const midnight = themeById("midnight");
  return {
    version: 3,
    id: "rep_001",
    name: "Executive Sales Dashboard",
    theme: midnight,
    dataSources: [
      {
        id: "ds_sales",
        name: "Sales 2025",
        kind: "csv",
        fileName: "sales_2025.csv",
        rowCount: 125000,
        fields: [
          {
            id: "order_date",
            sourceName: "Order Date",
            name: "Order Date",
            type: "date",
            role: "dimension",
            typeOverridden: true,
            dateFormat: "%d/%m/%Y",
            dateFormatAmbiguous: true,
          },
          {
            id: "country",
            sourceName: "Country",
            name: "Country",
            type: "text",
            role: "dimension",
          },
          {
            id: "city",
            sourceName: "City",
            name: "City",
            type: "text",
            role: "dimension",
          },
          {
            id: "is_enterprise",
            sourceName: "Enterprise",
            name: "Enterprise Account",
            type: "boolean",
            role: "dimension",
          },
          {
            id: "revenue",
            sourceName: "Revenue (EUR)",
            name: "Revenue",
            type: "number",
            role: "metric",
            typeOverridden: true,
            decimalSeparator: ",",
            defaultAgg: "sum",
          },
        ],
      },
    ],
    pages: [
      {
        id: "page_overview",
        name: "Overview",
        widgets: [
          {
            id: "w_scorecard",
            type: "scorecard",
            dataSourceId: "ds_sales",
            layout: { x: 0, y: 0, w: 3, h: 2 },
            query: {
              dimensions: [],
              metrics: [{ fieldId: "revenue", agg: "sum" }],
              filters: [],
              sort: [],
            },
            style: {
              title: "Total Revenue",
              showTitle: true,
              numberFormat: "currency",
              currency: "EUR",
              color: "#60a5fa",
            },
          },
          {
            id: "w_bar",
            type: "bar",
            dataSourceId: "ds_sales",
            layout: { x: 3, y: 0, w: 6, h: 4 },
            query: {
              dimensions: [{ fieldId: "country", label: "Market" }],
              metrics: [
                { fieldId: "revenue", agg: "sum" },
                { fieldId: "*", agg: "count", label: "Orders" },
              ],
              filters: [
                { kind: "in", dimension: { fieldId: "is_enterprise" }, values: [true, null] },
              ],
              sort: [{ column: "m0", dir: "desc" }],
              limit: 15,
            },
            style: {
              title: "Revenue by Country",
              showLegend: true,
              showLabels: false,
              horizontal: true,
              stacked: false,
              numberFormat: "compact",
            },
            drill: {
              hierarchy: [{ fieldId: "country" }, { fieldId: "city" }],
            },
            crossFilter: true,
          },
          {
            id: "w_line",
            type: "line",
            dataSourceId: "ds_sales",
            layout: { x: 0, y: 4, w: 6, h: 4 },
            query: {
              dimensions: [{ fieldId: "order_date", granularity: "month" }],
              metrics: [{ fieldId: "revenue", agg: "avg" }],
              filters: [],
              sort: [{ column: "d0", dir: "asc" }],
            },
            style: {
              title: "Monthly Trend",
              smooth: true,
              area: true,
              numberFormat: "decimal2",
            },
            drill: {
              hierarchy: [
                { fieldId: "order_date", granularity: "year" },
                { fieldId: "order_date", granularity: "month" },
                { fieldId: "order_date", granularity: "day" },
              ],
            },
            crossFilter: false,
          },
          {
            id: "w_pie",
            type: "pie",
            dataSourceId: "ds_sales",
            layout: { x: 6, y: 4, w: 6, h: 4 },
            query: {
              dimensions: [{ fieldId: "country" }],
              metrics: [{ fieldId: "revenue", agg: "sum" }],
              filters: [],
              sort: [],
              limit: 8,
            },
            style: {
              title: "Share by Country",
              donut: true,
              showLegend: true,
              numberFormat: "percent",
            },
          },
        ],
      },
      {
        id: "page_controls_and_table",
        name: "Details",
        widgets: [
          {
            id: "w_dropdown",
            type: "dropdown",
            dataSourceId: "ds_sales",
            layout: { x: 0, y: 0, w: 3, h: 1 },
            query: {
              dimensions: [{ fieldId: "country" }],
              metrics: [],
              filters: [],
              sort: [],
            },
            style: { title: "Country" },
            defaultFilter: {
              kind: "in",
              dimension: { fieldId: "country" },
              values: ["Germany"],
            },
          },
          {
            id: "w_multiselect",
            type: "multiselect",
            dataSourceId: "ds_sales",
            layout: { x: 3, y: 0, w: 3, h: 1 },
            query: {
              dimensions: [{ fieldId: "city" }],
              metrics: [],
              filters: [],
              sort: [],
            },
            style: { title: "Cities" },
            defaultFilter: {
              kind: "in",
              dimension: { fieldId: "city" },
              values: ["Berlin", "Munich"],
            },
          },
          {
            id: "w_daterange",
            type: "daterange",
            dataSourceId: "ds_sales",
            layout: { x: 6, y: 0, w: 4, h: 1 },
            query: {
              dimensions: [{ fieldId: "order_date" }],
              metrics: [],
              filters: [],
              sort: [],
            },
            style: { title: "Order Date" },
            defaultFilter: {
              kind: "range",
              dimension: { fieldId: "order_date" },
              from: "2025-01-01",
              to: "2025-03-31",
            },
          },
          {
            id: "w_input",
            type: "input",
            dataSourceId: "ds_sales",
            layout: { x: 0, y: 7, w: 4, h: 2 },
            query: { dimensions: [{ fieldId: "city" }], metrics: [], filters: [], sort: [] },
            style: {},
            defaultFilter: { kind: "contains", dimension: { fieldId: "city" }, text: "50% off" },
          },
          {
            id: "w_slider",
            type: "slider",
            dataSourceId: "ds_sales",
            layout: { x: 4, y: 7, w: 4, h: 2 },
            query: { dimensions: [{ fieldId: "revenue" }], metrics: [], filters: [], sort: [] },
            style: {},
            defaultFilter: { kind: "range", dimension: { fieldId: "revenue" }, from: 10, to: 250.5 },
          },
          {
            id: "w_checkbox",
            type: "checkbox",
            dataSourceId: "ds_sales",
            layout: { x: 8, y: 7, w: 4, h: 2 },
            query: { dimensions: [{ fieldId: "vip" }], metrics: [], filters: [], sort: [] },
            style: {},
            defaultFilter: { kind: "in", dimension: { fieldId: "vip" }, values: [true] },
          },
          {
            id: "w_table",
            type: "table",
            dataSourceId: "ds_sales",
            layout: { x: 0, y: 1, w: 12, h: 6 },
            query: {
              dimensions: [{ fieldId: "country" }, { fieldId: "city" }],
              metrics: [
                { fieldId: "revenue", agg: "sum" },
                { fieldId: "revenue", agg: "min" },
                { fieldId: "revenue", agg: "max" },
                { fieldId: "city", agg: "count_distinct" },
              ],
              filters: [
                { kind: "range", dimension: { fieldId: "revenue" }, from: 0, to: 1000000 },
              ],
              sort: [{ column: "m0", dir: "desc" }],
              limit: 500,
            },
            style: {
              title: "Detail Table",
              showTotals: true,
              pageSize: 25,
              numberFormat: "integer",
            },
          },
        ],
      },
    ],
  };
}

describe("serializeReport and parseReport", () => {
  it("round-trips a BigQuery live source with optional billingProjectId and location, and identifies live sources", () => {
    const withBigQuery = (bigquery: Record<string, unknown>) => {
      const report = makeRichReport();
      report.dataSources.push({
        id: "ds_bq",
        name: "Orders",
        kind: "bigquery",
        fileName: "my-project.sales.orders",
        fields: report.dataSources[0]!.fields,
        bigquery: { projectId: "my-project", datasetId: "sales", tableId: "orders", ...bigquery } as NonNullable<Report["dataSources"][number]["bigquery"]>,
      });
      return parseReport(serializeReport(report));
    };

    const minimal = withBigQuery({});
    expect(minimal.ok).toBe(true);
    if (!minimal.ok) throw new Error(minimal.error);
    const dsMin = minimal.report.dataSources.find((ds) => ds.id === "ds_bq")!;
    expect(dsMin.bigquery).toEqual({ projectId: "my-project", datasetId: "sales", tableId: "orders" });
    expect(isLiveSource(dsMin)).toBe(true);
    expect(isLiveSource(minimal.report.dataSources[0])).toBe(false);
    expect(isLiveSource(undefined)).toBe(false);

    const full = withBigQuery({ billingProjectId: "bi-compute", location: "australia-southeast1" });
    expect(full.ok).toBe(true);
    if (!full.ok) throw new Error(full.error);
    expect(full.report.dataSources.find((ds) => ds.id === "ds_bq")!.bigquery).toEqual({
      projectId: "my-project",
      datasetId: "sales",
      tableId: "orders",
      billingProjectId: "bi-compute",
      location: "australia-southeast1",
    });

    const sameBilling = withBigQuery({ billingProjectId: "my-project" });
    expect(sameBilling.ok).toBe(true);
    if (!sameBilling.ok) throw new Error(sameBilling.error);
    expect(sameBilling.report.dataSources.find((ds) => ds.id === "ds_bq")!.bigquery).toEqual({
      projectId: "my-project",
      datasetId: "sales",
      tableId: "orders",
    });

    const domainProject = withBigQuery({
      projectId: "example.com:my-proj",
      datasetId: "sales_2026",
      tableId: "orders-daily_v1",
      billingProjectId: "example.com:billing-1",
      location: "US",
    });
    expect(domainProject.ok).toBe(true);
  });

  it("rejects malformed BigQuery sources with per-part validation and strips bigquery metadata from non-bigquery sources", () => {
    const parseRaw = (mutate: (doc: Record<string, unknown>) => void) => {
      const doc = JSON.parse(serializeReport(makeRichReport())) as Record<string, unknown>;
      mutate(doc);
      return parseReport(JSON.stringify(doc));
    };

    const missingRef = parseRaw((doc) => {
      const sources = doc.dataSources as Record<string, unknown>[];
      sources.push({ id: "ds_bq", name: "Orders", kind: "bigquery", fileName: "p.d.t", fields: [] });
    });
    expect(missingRef.ok).toBe(false);

    for (const bad of [
      { projectId: "bad project", datasetId: "d", tableId: "t" },
      { projectId: "p", datasetId: "d;DROP", tableId: "t" },
      { projectId: "p", datasetId: "bad-hyphen", tableId: "t" },
      { projectId: "p", datasetId: "bad.dot", tableId: "t" },
      { projectId: "p", datasetId: "d", tableId: "t/x" },
      { projectId: "p", datasetId: "d", tableId: "bad.dot" },
      { projectId: "p", datasetId: "d", tableId: "bad:colon" },
      { projectId: "p", datasetId: "d", tableId: "t", billingProjectId: "bad space" },
      { projectId: "p", datasetId: "d", tableId: "t", billingProjectId: "" },
      { projectId: "p", datasetId: "d", tableId: "t", location: "" },
      { projectId: "p", datasetId: "d", tableId: "t", location: "us_east" },
      { projectId: "p", datasetId: "d", tableId: "t", location: "us east" },
    ]) {
      const res = parseRaw((doc) => {
        const sources = doc.dataSources as Record<string, unknown>[];
        sources.push({ id: "ds_bq", name: "Orders", kind: "bigquery", fileName: "p.d.t", fields: [], bigquery: bad });
      });
      expect(res.ok).toBe(false);
    }

    const stray = parseRaw((doc) => {
      const sources = doc.dataSources as Record<string, unknown>[];
      sources[0]!.bigquery = { projectId: "p", datasetId: "d", tableId: "t" };
    });
    expect(stray.ok).toBe(true);
    if (!stray.ok) throw new Error("expected valid report");
    expect(stray.report.dataSources[0]!.bigquery).toBeUndefined();
  });

  it("round-trips a fixed-size list with a selection and cascading disabled", () => {
    const original = makeRichReport();
    const list = original.pages.flatMap(dataWidgetsOf).find((widget) => widget.type === "multiselect");
    if (!list) throw new Error("Expected a multi-select fixture");
    list.type = "fixedlist";
    list.cascadeOptions = false;

    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("round-trips ordered table formatting rules with numeric and text conditions", () => {
    const original = makeRichReport();
    const table = original.pages.flatMap(dataWidgetsOf).find((widget) => widget.type === "table");
    if (!table) throw new Error("Expected a table fixture");
    table.style.conditionalFormatting = [
      {
        kind: "metric", field: { fieldId: "revenue", agg: "sum" }, target: "cell",
        condition: { op: "between", value: -10, end: 20 }, background: "palette:1", text: "negative",
      },
      {
        kind: "dimension", field: { fieldId: "city" }, target: "row",
        condition: { op: "startsWith", value: "New " }, text: "#123456",
      },
    ];
    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("round-trips table heatmaps and rejects malformed ones", () => {
    const original = makeRichReport();
    const table = original.pages.flatMap(dataWidgetsOf).find((widget) => widget.type === "table");
    if (!table) throw new Error("Expected a table fixture");
    table.style.heatmaps = [
      { field: { fieldId: "revenue", agg: "sum" }, low: "surface", high: "palette:2" },
      { field: { fieldId: "revenue", agg: "sum" }, occurrence: 1, low: "negative", mid: "#ffffff", high: "positive", midValue: -2.5 },
    ];
    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);

    const withHeatmaps = (heatmaps: unknown) => {
      const raw = JSON.parse(json) as { pages: { widgets: { type: string; style: Record<string, unknown> }[] }[] };
      raw.pages.flatMap((page) => page.widgets).find((widget) => widget.type === "table")!.style.heatmaps = heatmaps;
      return parseReport(JSON.stringify(raw));
    };
    const stop = { field: { fieldId: "revenue", agg: "sum" }, low: "surface", high: "accent" };
    expect(withHeatmaps([stop]).ok).toBe(true);
    expect(withHeatmaps([{ ...stop, low: "chartreuse" }]).ok).toBe(false);
    expect(withHeatmaps([{ ...stop, mid: 3 }]).ok).toBe(false);
    expect(withHeatmaps([{ ...stop, midValue: "x" }]).ok).toBe(false);
    expect(withHeatmaps([{ ...stop, occurrence: -1 }]).ok).toBe(false);
    expect(withHeatmaps({}).ok).toBe(false);
  });

  it("keeps calculations on regular and optional metrics and rejects unknown calculations", () => {
    const report = makeRichReport();
    const bar = dataWidgetsOf(report.pages[0]!).find((w) => w.type === "bar")!;
    bar.query.metrics[0]!.showAs = "runningTotal";
    bar.optionalMetrics = [{ fieldId: "revenue", agg: "avg", showAs: "percentChange" }];
    const json = serializeReport(report);
    expect(parseReport(json)).toStrictEqual({ ok: true, report });
    expect(parseReport(json.replace("runningTotal", "unknown")).ok).toBe(false);

    const widgets = dataWidgetsOf(report.pages[0]!);
    const scorecard = widgets.find((w) => w.type === "scorecard")!;
    scorecard.query.metrics[0]!.showAs = "runningTotal";
    expect(parseReport(serializeReport(report))).toMatchObject({ ok: false, error: expect.stringContaining("metric calculations") });
    delete scorecard.query.metrics[0]!.showAs;
    widgets.find((w) => w.type === "pie")!.optionalMetrics = [{ fieldId: "revenue", agg: "sum", showAs: "percentOfTotal" }];
    expect(parseReport(serializeReport(report))).toMatchObject({ ok: false, error: expect.stringContaining("metric calculations") });
  });

  it("round-trips a field default and a metric override with their own currency codes", () => {
    const original = makeRichReport();
    const field = original.dataSources[0]?.fields.find((f) => f.id === "revenue");
    const metric = dataWidgetsOf(original.pages[0]!)[0]?.query.metrics[0];
    if (!field || !metric) throw new Error("Expected a revenue metric fixture");
    field.numberFormat = "currency";
    field.currency = "CAD";
    metric.numberFormat = "currency";
    metric.currency = "JPY";
    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("round-trips semantic types and descriptions byte-identically", () => {
    const original = makeRichReport();
    const fields = original.dataSources[0]!.fields;
    const revenue = fields.find((f) => f.id === "revenue")!;
    revenue.semantic = "currency";
    revenue.currency = "AUD";
    revenue.description = "Net revenue, excluding GST.";
    fields.push({ id: "country", sourceName: "Country", name: "Country", type: "text", role: "dimension", semantic: "country" });
    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("rejects a semantic type on the wrong physical type, unknown semantic types and descriptions over 500 characters", () => {
    const report = makeRichReport();
    const revenue = report.dataSources[0]!.fields.find((f) => f.id === "revenue")!;
    const withField = (patch: Record<string, unknown>) => {
      Object.assign(revenue, patch);
      return parseReport(serializeReport(report));
    };
    expect(withField({ semantic: "country" })).toMatchObject({ ok: false, error: expect.stringContaining("semantic") });
    expect(withField({ semantic: "postcode" })).toMatchObject({ ok: false, error: expect.stringContaining("semantic") });
    expect(withField({ semantic: "currency" })).toMatchObject({ ok: true });
    expect(withField({ semantic: undefined, description: "x".repeat(500) })).toMatchObject({ ok: true });
    expect(withField({ semantic: undefined, description: "x".repeat(501) })).toMatchObject({ ok: false, error: expect.stringContaining("description") });
  });

  it("round-trips pivot, gauge, map, heatmap, waterfall, funnel and treemap charts and their settings byte-identically", () => {
    const original = makeRichReport();
    const base = dataWidgetsOf(original.pages[0]!)[0]!;
    const make = (id: string, patch: Partial<typeof base>) => ({ ...structuredClone(base), id, ...patch });
    original.pages[0]!.widgets.push(
      make("w_pivot", {
        type: "pivot",
        query: { ...structuredClone(base.query), dimensions: [{ fieldId: "region" }, { fieldId: "order_date", granularity: "year" }], pivotColumns: 1, columnLimit: 12 },
        style: { pivotRowTotals: false, pivotColumnTotals: true },
      }),
      make("w_gauge", { type: "gauge", style: { gaugeDisplay: "bullet", gaugeMin: 0, gaugeMax: 100, gaugeTarget: 75, gaugeBands: [{ to: 50, color: "negative" }, { to: 80, color: "#ffaa00" }] } }),
      make("w_map", { type: "filledMap", style: { mapScope: "AU" } }),
      make("w_heat", { type: "heatmap", style: { heatmapScale: "diverging" } }),
      make("w_fall", { type: "waterfall", style: { waterfallTotal: false } }),
      make("w_funnel", { type: "funnel" }),
      make("w_tree", { type: "treemap" }),
      make("w_bubble", { type: "bubbleMap", style: { mapScope: "world" } }),
    );
    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("round-trips legend position, log scale, missing data and trend lines, and rejects malformed ones", () => {
    const original = makeRichReport();
    const chart = dataWidgetsOf(original.pages[0]!)[0]!;
    Object.assign(chart.style, { legendPosition: "bottom", logScale: true, missingData: "connect", trendLine: { kind: "movingAverage", period: 14 } });
    const json = serializeReport(original);
    expect(parseReport(json)).toStrictEqual({ ok: true, report: original });
    const bad = (patch: Record<string, unknown>) => {
      const report = makeRichReport();
      Object.assign(dataWidgetsOf(report.pages[0]!)[0]!.style, patch);
      return parseReport(serializeReport(report));
    };
    expect(bad({ legendPosition: "middle" })).toMatchObject({ ok: false, error: expect.stringContaining("legendPosition") });
    expect(bad({ missingData: "interpolate" })).toMatchObject({ ok: false, error: expect.stringContaining("missingData") });
    expect(bad({ trendLine: { kind: "cubic" } })).toMatchObject({ ok: false, error: expect.stringContaining("trendLine") });
    expect(bad({ trendLine: { kind: "movingAverage", period: 1 } })).toMatchObject({ ok: false, error: expect.stringContaining("period") });
  });

  it("rejects malformed map, gauge, pivot and heatmap settings", () => {
    const withWidget = (patch: (w: ReturnType<typeof dataWidgetsOf>[number]) => void) => {
      const report = makeRichReport();
      patch(dataWidgetsOf(report.pages[0]!)[0]!);
      return parseReport(serializeReport(report));
    };
    expect(withWidget((w) => void (w.style.mapScope = "Australia"))).toMatchObject({ ok: false, error: expect.stringContaining("mapScope") });
    expect(withWidget((w) => Object.assign(w.style, { gaugeMin: 10, gaugeMax: 5 }))).toMatchObject({ ok: false, error: expect.stringContaining("gaugeMax") });
    expect(withWidget((w) => void ((w.style as Record<string, unknown>).gaugeTarget = "80"))).toMatchObject({ ok: false, error: expect.stringContaining("gaugeTarget") });
    expect(withWidget((w) => void (w.style.gaugeTarget = Number.POSITIVE_INFINITY))).toMatchObject({ ok: false, error: expect.stringContaining("gaugeTarget") });
    expect(withWidget((w) => void (w.style.gaugeBands = [{ to: 1, color: "accent" }, { to: 2, color: "accent" }, { to: 3, color: "accent" }]))).toMatchObject({ ok: false });
    expect(withWidget((w) => void (w.style.gaugeBands = [{ to: 5, color: "accent" }, { to: 2, color: "accent" }]))).toMatchObject({ ok: false });
    expect(withWidget((w) => void (w.query.pivotColumns = w.query.dimensions.length + 1))).toMatchObject({ ok: false, error: expect.stringContaining("pivotColumns") });
    expect(withWidget((w) => void (w.query.columnLimit = 0))).toMatchObject({ ok: false, error: expect.stringContaining("columnLimit") });
    expect(withWidget((w) => void ((w.style as Record<string, unknown>).heatmapScale = "rainbow"))).toMatchObject({ ok: false });
  });

  it("round-trips area, combo and scatter charts with stacking, combo series, reference lines and axis ranges", () => {
    const original = makeRichReport();
    const base = dataWidgetsOf(original.pages[0]!)[0]!;
    const make = (id: string, patch: Partial<typeof base>) => ({ ...structuredClone(base), id, ...patch });
    original.pages[0]!.widgets.push(
      make("w_area", { type: "area", style: { stacked: true, percentStacked: true, referenceLines: [{ kind: "average" }] } }),
      make("w_combo", {
        type: "combo",
        style: {
          comboSeries: [{}, { type: "bar", axis: "left" }, { axis: "right" }],
          referenceLines: [
            { kind: "constant", value: 5000, metric: 1, label: "Target", color: "negative", dashed: true },
            { kind: "percentile", value: 95, color: "#ff8800" },
            { kind: "median", dashed: false },
          ],
          axisMin: 0,
          axisMax: 100,
          axisMin2: -5,
          axisMax2: 5.5,
        },
      }),
      make("w_scatter", { type: "scatter", style: { axisMax: 10, axisMin2: 1, trendLine: { kind: "linear" }, logScale: true } }),
    );
    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("rejects malformed combo series, reference lines and axis ranges", () => {
    const bad = (patch: Record<string, unknown>) => {
      const report = makeRichReport();
      Object.assign(dataWidgetsOf(report.pages[0]!)[0]!.style, patch);
      return parseReport(serializeReport(report));
    };
    expect(bad({ percentStacked: "yes" })).toMatchObject({ ok: false, error: expect.stringContaining("percentStacked") });
    expect(bad({ comboSeries: [{ type: "area" }] })).toMatchObject({ ok: false, error: expect.stringContaining("comboSeries[0].type") });
    expect(bad({ comboSeries: [{ axis: "top" }] })).toMatchObject({ ok: false, error: expect.stringContaining("axis") });
    expect(bad({ comboSeries: Array.from({ length: 7 }, () => ({})) })).toMatchObject({ ok: false, error: expect.stringContaining("comboSeries") });
    expect(bad({ referenceLines: [{ kind: "mode" }] })).toMatchObject({ ok: false, error: expect.stringContaining("referenceLines[0].kind") });
    expect(bad({ referenceLines: [{ kind: "percentile", value: 101 }] })).toMatchObject({ ok: false, error: expect.stringContaining("value") });
    expect(bad({ referenceLines: [{ kind: "constant", value: "10" }] })).toMatchObject({ ok: false, error: expect.stringContaining("value") });
    expect(bad({ referenceLines: [{ kind: "average", metric: 1.5 }] })).toMatchObject({ ok: false, error: expect.stringContaining("metric") });
    expect(bad({ referenceLines: [{ kind: "average", metric: 6 }] })).toMatchObject({ ok: false, error: expect.stringContaining("metric") });
    expect(bad({ referenceLines: [{ kind: "average", color: "chartreuse" }] })).toMatchObject({ ok: false, error: expect.stringContaining("color") });
    expect(bad({ referenceLines: [{ kind: "average", label: "x".repeat(81) }] })).toMatchObject({ ok: false, error: expect.stringContaining("label") });
    expect(bad({ referenceLines: Array.from({ length: 6 }, () => ({ kind: "average" })) })).toMatchObject({ ok: false, error: expect.stringContaining("referenceLines") });
    expect(bad({ axisMin: 10, axisMax: 10 })).toMatchObject({ ok: false, error: expect.stringContaining("axisMax") });
    expect(bad({ axisMin2: 3, axisMax2: 1 })).toMatchObject({ ok: false, error: expect.stringContaining("axisMax2") });
    expect(bad({ axisMin: "0" })).toMatchObject({ ok: false, error: expect.stringContaining("axisMin") });
    expect(bad({ axisMin: 5 })).toMatchObject({ ok: true });
  });

  it("round-trips histogram and boxplot charts with bin settings, display mode, outliers and exclusive range filters", () => {
    const original = makeRichReport();
    const base = dataWidgetsOf(original.pages[0]!)[0]!;
    const make = (id: string, patch: Partial<typeof base>) => ({ ...structuredClone(base), id, ...patch });
    original.pages[0]!.widgets.push(
      make("w_hist", {
        type: "histogram",
        query: {
          dimensions: [{ fieldId: "revenue" }, { fieldId: "region" }],
          metrics: [],
          filters: [{ kind: "range", dimension: { fieldId: "revenue" }, from: 0, to: 100, toExclusive: true }],
          sort: [],
        },
        style: { histogramBinCount: 15, histogramDisplay: "overlaid" },
      }),
      make("w_box", {
        type: "boxplot",
        query: { dimensions: [{ fieldId: "region" }, { fieldId: "revenue" }], metrics: [], filters: [], sort: [], limit: 12 },
        style: { horizontal: true, boxplotOutliers: false },
      }),
    );
    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("rejects malformed histogram and boxplot style options", () => {
    const bad = (patch: Record<string, unknown>) => {
      const report = makeRichReport();
      Object.assign(dataWidgetsOf(report.pages[0]!)[0]!.style, patch);
      return parseReport(serializeReport(report));
    };
    expect(bad({ histogramBinCount: 1 })).toMatchObject({ ok: false, error: expect.stringContaining("histogramBinCount") });
    expect(bad({ histogramBinCount: 101 })).toMatchObject({ ok: false, error: expect.stringContaining("histogramBinCount") });
    expect(bad({ histogramBinCount: 5.5 })).toMatchObject({ ok: false, error: expect.stringContaining("histogramBinCount") });
    expect(bad({ histogramBinWidth: 0 })).toMatchObject({ ok: false, error: expect.stringContaining("histogramBinWidth") });
    expect(bad({ histogramBinWidth: -5 })).toMatchObject({ ok: false, error: expect.stringContaining("histogramBinWidth") });
    expect(bad({ histogramDisplay: "grouped" })).toMatchObject({ ok: false, error: expect.stringContaining("histogramDisplay") });
    expect(bad({ boxplotOutliers: "yes" })).toMatchObject({ ok: false, error: expect.stringContaining("boxplotOutliers") });
    expect(bad({ histogramBinWidth: 25 })).toMatchObject({ ok: true });
  });

  it("opens a report saved before semantic types existed, unchanged", () => {
    const original = makeRichReport();
    const json = serializeReport(original);
    expect(json).not.toContain("semantic");
    expect(parseReport(json)).toStrictEqual({ ok: true, report: original });
  });

  it("round-trips fixed and relative widget date ranges with their chosen date range dimensions", () => {
    const original = makeRichReport();
    const [fixed, relative] = dataWidgetsOf(original.pages[0]!);
    if (!fixed || !relative) throw new Error("Expected two chart fixtures");
    fixed.dateRange = { kind: "fixed", from: "2024-01-01", to: "2024-01-07" };
    relative.dateRangeDimension = "order_date";
    relative.dateRange = { kind: "relative", preset: "last30" };
    relative.comparison = "previousFullYear";
    relative.style = { ...relative.style, deltaDisplay: "both", lowerIsBetter: true, showSparkline: true, comparisonDisplay: "previousAndPercent" };
    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("rejects an unknown comparison mode, delta display, table comparison display, or non-boolean showSparkline", () => {
    const report = JSON.parse(serializeReport(makeRichReport()));
    const widget = report.pages[0].widgets.find((w: { type?: string }) => w.type);
    widget.comparison = "lastDecade";
    expect(parseReport(JSON.stringify(report)).ok).toBe(false);
    delete widget.comparison;
    widget.style.deltaDisplay = "ratio";
    expect(parseReport(JSON.stringify(report)).ok).toBe(false);
    delete widget.style.deltaDisplay;
    widget.style.comparisonDisplay = "previousOnly";
    expect(parseReport(JSON.stringify(report)).ok).toBe(false);
    delete widget.style.comparisonDisplay;
    widget.style.showSparkline = "yes";
    expect(parseReport(JSON.stringify(report))).toMatchObject({ ok: false, error: expect.stringContaining("style.showSparkline") });
  });

  it("round-trips the pie's label position and table legend, and rejects an unknown label position", () => {
    const original = makeRichReport();
    const [pie] = dataWidgetsOf(original.pages[0]!);
    if (!pie) throw new Error("Expected a widget fixture");
    pie.style = { ...pie.style, pieLabelPosition: "inside", pieLegendTable: true };
    expect(parseReport(serializeReport(original))).toStrictEqual({ ok: true, report: original });

    const report = JSON.parse(serializeReport(original));
    report.pages[0].widgets.find((w: { id?: string }) => w.id === pie.id).style.pieLabelPosition = "middle";
    expect(parseReport(JSON.stringify(report))).toMatchObject({ ok: false, error: expect.stringContaining("style.pieLabelPosition") });
  });

  it("round-trips a date range control's relative default and rejects a fixed one", () => {
    const original = makeRichReport();
    const [control] = dataWidgetsOf(original.pages[0]!);
    if (!control) throw new Error("Expected a widget fixture");
    control.type = "daterange";
    control.defaultDateRange = { kind: "relative", preset: "last7" };
    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);

    const legacy = JSON.parse(json) as { pages: { widgets: { defaultDateRange: unknown }[] }[] };
    for (const anchor of ["latest", "today"]) {
      legacy.pages[0]!.widgets[0]!.defaultDateRange = { kind: "relative", preset: "last7", anchor };
      const loaded = parseReport(JSON.stringify(legacy));
      expect(loaded.ok && dataWidgetsOf(loaded.report.pages[0]!)[0]!.defaultDateRange).toEqual({ kind: "relative", preset: "last7" });
    }

    const bad = JSON.parse(json) as { pages: { widgets: { defaultDateRange: unknown }[] }[] };
    bad.pages[0]!.widgets[0]!.defaultDateRange = { kind: "fixed", from: "2024-01-01" };
    expect(parseReport(JSON.stringify(bad)).ok).toBe(false);
  });

  it("round-trips a rich report with exact deep equality and byte-identical re-serialisation", () => {
    const original = makeRichReport();
    const json1 = serializeReport(original);
    const parsed = parseReport(json1);

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.report).toStrictEqual(original);
    const json2 = serializeReport(parsed.report);
    expect(json2).toBe(json1);
  });

  describe("report layout (optional)", () => {
    it("old files without `layout` load without it and re-serialise byte-identically", () => {
      const original = makeRichReport();
      expect(original.layout).toBeUndefined();
      const json = serializeReport(original);
      expect(json).not.toMatch(/^  "layout"/m); // widgets have their own layout, nested deeper
      const parsed = parseReport(json);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect("layout" in parsed.report).toBe(false);
      expect(serializeReport(parsed.report)).toBe(json);
    });

    it("round-trips `layout.width` byte-identically", () => {
      for (const width of ["fixed", "full"] as const) {
        const original: Report = { ...makeRichReport(), layout: { width } };
        const json = serializeReport(original);
        const parsed = parseReport(json);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.report).toStrictEqual(original);
        expect(parsed.report.layout).toStrictEqual({ width });
        expect(serializeReport(parsed.report)).toBe(json);
      }
    });

    it("rejects an invalid layout", () => {
      const base = JSON.parse(serializeReport(makeRichReport())) as Record<string, unknown>;
      const bad = (layout: unknown) => parseReport(JSON.stringify({ ...base, layout }));
      expect(bad({ width: "huge" })).toMatchObject({ ok: false, error: expect.stringContaining("layout.width") });
      expect(bad({})).toMatchObject({ ok: false, error: expect.stringContaining("layout.width") });
      expect(bad("full")).toMatchObject({ ok: false, error: expect.stringContaining("layout") });
    });
  });

  describe("report calendar (optional)", () => {
    it("old files without `calendar` load without it and re-serialise byte-identically", () => {
      const json = serializeReport(makeRichReport());
      expect(json).not.toMatch(/"calendar"/);
      const parsed = parseReport(json);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect("calendar" in parsed.report).toBe(false);
      expect(serializeReport(parsed.report)).toBe(json);
    });

    it("round-trips full and partial calendar settings byte-identically", () => {
      for (const calendar of [
        { fiscalYearStartMonth: 7, weekStart: "sunday" as const, timeZone: "Australia/Sydney" },
        { timeZone: "America/New_York" },
        { weekStart: "saturday" as const },
        {},
      ]) {
        const original: Report = { ...makeRichReport(), calendar };
        const json = serializeReport(original);
        const parsed = parseReport(json);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.report).toStrictEqual(original);
        expect(serializeReport(parsed.report)).toBe(json);
      }
    });

    it("round-trips fiscal granularities", () => {
      const original = makeRichReport();
      const chart = dataWidgetsOf(original.pages[0]!).find((w) => w.query.dimensions.length > 0)!;
      chart.query.dimensions = [{ fieldId: "order_date", granularity: "fiscalQuarter" }, { fieldId: "order_date", granularity: "fiscalYear" }, { fieldId: "order_date", granularity: "fiscalPeriod" }];
      const parsed = parseReport(serializeReport(original));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.report).toStrictEqual(original);
    });

    it("keeps a time zone this runtime does not know", () => {
      const base = JSON.parse(serializeReport(makeRichReport())) as Record<string, unknown>;
      const parsed = parseReport(JSON.stringify({ ...base, calendar: { timeZone: "Mars/Olympus_Mons" } }));
      expect(parsed).toMatchObject({ ok: true, report: { calendar: { timeZone: "Mars/Olympus_Mons" } } });
    });

    it("rejects invalid calendar settings", () => {
      const base = JSON.parse(serializeReport(makeRichReport())) as Record<string, unknown>;
      const bad = (calendar: unknown) => parseReport(JSON.stringify({ ...base, calendar }));
      for (const month of [0, 13, 6.5, "7"]) {
        expect(bad({ fiscalYearStartMonth: month })).toMatchObject({ ok: false, error: expect.stringContaining("calendar.fiscalYearStartMonth") });
      }
      expect(bad({ weekStart: "friday" })).toMatchObject({ ok: false, error: expect.stringContaining("calendar.weekStart") });
      expect(bad({ timeZone: "" })).toMatchObject({ ok: false, error: expect.stringContaining("calendar.timeZone") });
      expect(bad({ timeZone: 10 })).toMatchObject({ ok: false, error: expect.stringContaining("calendar.timeZone") });
      expect(bad("UTC")).toMatchObject({ ok: false, error: expect.stringContaining("calendar") });
    });
  });

  it("serialises with stable, lexicographically sorted keys regardless of insertion order", () => {
    const a: Report = {
      version: 3,
      id: "r1",
      name: "Test",
      dataSources: [],
      pages: [
        {
          id: "p1",
          name: "P1",
          widgets: [
            {
              id: "w1",
              type: "bar",
              dataSourceId: "ds1",
              layout: { x: 1, y: 2, w: 4, h: 3 },
              query: { dimensions: [], metrics: [], filters: [], sort: [] },
              style: { title: "T", area: false, color: "#000" },
            },
          ],
        },
      ],
      theme: defaultTheme,
    };

    const b: Report = {
      theme: {
        radius: defaultTheme.radius,
        fontFamily: defaultTheme.fontFamily,
        palette: [...defaultTheme.palette],
        warning: defaultTheme.warning,
        negative: defaultTheme.negative,
        positive: defaultTheme.positive,
        accent: defaultTheme.accent,
        mutedText: defaultTheme.mutedText,
        text: defaultTheme.text,
        border: defaultTheme.border,
        surface: defaultTheme.surface,
        background: defaultTheme.background,
        name: defaultTheme.name,
        id: defaultTheme.id,
      },
      pages: [
        {
          widgets: [
            {
              style: { color: "#000", area: false, title: "T" },
              query: { sort: [], filters: [], metrics: [], dimensions: [] },
              layout: { h: 3, w: 4, y: 2, x: 1 },
              dataSourceId: "ds1",
              type: "bar",
              id: "w1",
            },
          ],
          name: "P1",
          id: "p1",
        },
      ],
      dataSources: [],
      name: "Test",
      id: "r1",
      version: 3,
    };

    const jsonA = serializeReport(a);
    const jsonB = serializeReport(b);
    expect(jsonA).toBe(jsonB);

    const parsedRaw = JSON.parse(jsonA) as Record<string, unknown>;
    expect(Object.keys(parsedRaw)).toEqual([
      "dataSources",
      "id",
      "name",
      "pages",
      "theme",
      "version",
    ]);
  });

  it("fills safe defaults for missing optional fields", () => {
    const minimalJson = JSON.stringify({
      version: 1,
      id: "rep_min",
      name: "Minimal",
      dataSources: [],
      pages: [
        {
          id: "p1",
          name: "Page 1",
          widgets: [
            {
              id: "w1",
              type: "scorecard",
              dataSourceId: "",
              layout: { x: 0, y: 0, w: 4, h: 2 },
              query: {
                metrics: [{ fieldId: "*", agg: "count" }],
              },
            },
          ],
        },
      ],
    });

    const parsed = parseReport(minimalJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.report.theme).toStrictEqual(defaultTheme);
    expect(parsed.report.theme).not.toBe(defaultTheme);
    expect(parsed.report.theme.palette).not.toBe(defaultTheme.palette);

    const w = dataWidgetsOf(parsed.report.pages[0]!)[0]!;
    expect(w.style).toStrictEqual({});
    expect(w.query.dimensions).toStrictEqual([]);
    expect(w.query.filters).toStrictEqual([]);
    expect(w.query.sort).toStrictEqual([]);
  });

  it("returns helpful errors for invalid JSON, versions, and malformed structures", () => {
    expect(parseReport("{not json")).toMatchObject({ ok: false });

    const cases: Array<[unknown, RegExp]> = [
      [null, /JSON object/],
      [[], /JSON object/],
      [{ id: "a", name: "b", dataSources: [], pages: [] }, /version/],
      [{ version: 99, id: "a", name: "b", dataSources: [], pages: [] }, /unsupported report version 99/],
      [{ version: 0, id: "a", name: "b", dataSources: [], pages: [] }, /invalid report version 0/],
      [{ version: 1, id: "", name: "b", dataSources: [], pages: [] }, /id: expected a non-empty string/],
      [{ version: 1, id: "r", name: "b", dataSources: "bad", pages: [] }, /dataSources: expected an array/],
      [
        {
          version: 1,
          id: "r",
          name: "b",
          dataSources: [{ id: "d", name: "d", kind: "sql", fileName: "a.csv", fields: [] }],
          pages: [],
        },
        /dataSources\[0\]\.kind/,
      ],
      [
        {
          version: 1,
          id: "r",
          name: "b",
          dataSources: [],
          pages: [
            {
              id: "p1",
              name: "P",
              widgets: [
                {
                  id: "w1",
                  type: "sankey",
                  dataSourceId: "d",
                  layout: { x: 0, y: 0, w: 2, h: 2 },
                  query: {},
                },
              ],
            },
          ],
        },
        /pages\[0\]\.widgets\[0\]\.type/,
      ],
      [
        {
          version: 1,
          id: "r",
          name: "b",
          dataSources: [],
          pages: [
            {
              id: "p1",
              name: "P",
              widgets: [
                {
                  id: "w1",
                  type: "bar",
                  dataSourceId: "d",
                  layout: { x: 0, y: 0, w: 0, h: 2 },
                  query: {},
                },
              ],
            },
          ],
        },
        /layout\.w: expected a positive number/,
      ],
      [
        {
          version: 1,
          id: "r",
          name: "b",
          dataSources: [],
          pages: [
            {
              id: "p1",
              name: "P",
              widgets: [
                {
                  id: "w1",
                  type: "scorecard",
                  dataSourceId: "d",
                  layout: { x: 0, y: 0, w: 2, h: 2 },
                  query: { metrics: [{ fieldId: "*", agg: "sum" }] },
                },
              ],
            },
          ],
        },
        /wildcard fieldId "\*"/,
      ],
      [
        {
          version: 1,
          id: "r",
          name: "b",
          dataSources: [],
          pages: [],
          theme: { ...defaultTheme, palette: [] },
        },
        /theme\.palette/,
      ],
      [
        {
          version: 3,
          id: "r",
          name: "b",
          dataSources: [],
          pages: [
            {
              id: "p1",
              name: "P",
              widgets: [
                {
                  id: "w1",
                  type: "table",
                  dataSourceId: "d",
                  layout: { x: 0, y: 0, w: 6, h: 4 },
                  query: {},
                  style: { showTotals: "yes" },
                },
              ],
            },
          ],
        },
        /style\.showTotals/,
      ],
      [
        {
          version: 3,
          id: "r",
          name: "b",
          dataSources: [],
          pages: [
            {
              id: "p1",
              name: "P",
              widgets: [
                {
                  id: "w1",
                  type: "table",
                  dataSourceId: "d",
                  layout: { x: 0, y: 0, w: 6, h: 4 },
                  query: {},
                  style: { pageSize: 30 },
                },
              ],
            },
          ],
        },
        /style\.pageSize/,
      ],
    ];

    for (const [input, pattern] of cases) {
      const res = parseReport(JSON.stringify(input));
      expect(res.ok).toBe(false);
      if (res.ok) throw new Error("expected parse error");
      expect(res.error).toMatch(pattern);
    }
  });

  it("migrate throws on unsupported future versions", () => {
    expect(() => migrate({ version: 4 })).toThrow(/unsupported report version 4/);
  });
});

function withoutLayouts(doc: Record<string, unknown>): Record<string, unknown> {
  const pages = (doc.pages as { widgets: Record<string, unknown>[] }[]).map((p) => ({
    ...p,
    widgets: p.widgets.map(({ layout: _l, ...w }) => w),
  }));
  return { ...doc, pages };
}

describe("report version 2 (widget union)", () => {
  function v1File(): Record<string, unknown> {
    const { version: _v, ...rest } = JSON.parse(serializeReport(makeRichReport())) as Record<string, unknown>;
    return { ...rest, version: 1 };
  }

  it("opens a version 1 report as the current version with every widget unchanged apart from its grid position", () => {
    const v1 = v1File();
    const parsed = parseReport(JSON.stringify(v1));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.report.version).toBe(3);
    const { version: _v, ...upgraded } = JSON.parse(serializeReport(parsed.report)) as Record<string, unknown>;
    const { version: _o, ...original } = v1;
    expect(withoutLayouts(upgraded)).toStrictEqual(withoutLayouts(original));
    expect(parsed.report.pages.flatMap((p) => p.widgets).every((w) => "type" in w)).toBe(true);
  });

  it("re-saves a version 1 report as the current version, then round-trips byte-identically", () => {
    const first = parseReport(JSON.stringify(v1File()));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const saved = serializeReport(first.report);
    expect(JSON.parse(saved).version).toBe(3);

    const second = parseReport(saved);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(serializeReport(second.report)).toBe(saved);
  });

  it("round-trips decorations beside data widgets", () => {
    const report = makeRichReport();
    report.pages[0]!.widgets.push(
      { id: "deco_text", kind: "text", layout: { x: 0, y: 0, w: 12, h: 2 } },
      { id: "deco_box", kind: "shape", layout: { x: 2, y: 2, w: 4, h: 4 } },
    );
    const saved = serializeReport(report);
    const parsed = parseReport(saved);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report).toStrictEqual(report);
    expect(serializeReport(parsed.report)).toBe(saved);
    expect(dataWidgetsOf(parsed.report.pages[0]!)).toHaveLength(report.pages[0]!.widgets.length - 2);
  });

  it("does not require a data source or query on a decoration", () => {
    const json = JSON.stringify({
      version: 3,
      id: "r",
      name: "R",
      dataSources: [],
      pages: [{ id: "p", name: "P", widgets: [{ id: "d", kind: "line", layout: { x: 0, y: 0, w: 6, h: 1 } }] }],
    });
    const parsed = parseReport(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.pages[0]!.widgets[0]).toStrictEqual({ id: "d", kind: "line", layout: { x: 0, y: 0, w: 6, h: 1 } });
  });

  it("round-trips shape and line content byte-identically", () => {
    const report = makeRichReport();
    report.pages[0]!.widgets.push(
      { id: "bg", kind: "shape", layout: { x: 0, y: 0, w: 24, h: 8 }, shape: { form: "rectangle", fill: "palette:3", border: "#ABCDEF", borderWidth: 2, radius: 12 } },
      { id: "dot", kind: "shape", layout: { x: 2, y: 2, w: 4, h: 4 }, shape: { form: "ellipse", fill: "transparent", border: "accent", borderWidth: 0, radius: 0 } },
      { id: "rule", kind: "line", layout: { x: 0, y: 9, w: 24, h: 1 }, line: { form: "arrow", color: "mutedText", width: 3 } },
    );
    const saved = serializeReport(report);
    const parsed = parseReport(saved);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report).toStrictEqual(report);
    expect(serializeReport(parsed.report)).toBe(saved);
  });

  it("round-trips rich text decoration content byte-identically", () => {
    const report = makeRichReport();
    report.pages[0]!.widgets.push({
      id: "title_box",
      kind: "text",
      layout: { x: 0, y: 0, w: 24, h: 4 },
      text: {
        color: "text",
        background: "surface",
        blocks: [
          { type: "heading", level: 1, align: "center", runs: [{ text: "Q4 Sales", bold: true }] },
          {
            type: "paragraph",
            align: "right",
            runs: [
              { text: "See " },
              { text: "methodology", italic: true, href: "https://example.com/method" },
              { text: " or " },
              { text: "email us", href: "mailto:bi@example.com" },
              { text: " (" },
              { text: "docs", href: "http://example.com" },
              { text: ")." },
            ],
          },
          { type: "listItem", runs: [{ text: "EMEA grew ", bold: true }, { text: "14%" }] },
          { type: "listItem", runs: [] },
        ],
      },
    });
    const saved = serializeReport(report);
    const parsed = parseReport(saved);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report).toStrictEqual(report);
    expect(serializeReport(parsed.report)).toBe(saved);
  });

  it.each([
    ["an unknown shape form", { kind: "shape", shape: { form: "star", fill: "surface", border: "border", borderWidth: 1, radius: 0 } }, "shape.form"],
    ["a bad fill colour", { kind: "shape", shape: { form: "rectangle", fill: "red", border: "border", borderWidth: 1, radius: 0 } }, "shape.fill"],
    ["a negative border width", { kind: "shape", shape: { form: "rectangle", fill: "surface", border: "border", borderWidth: -1, radius: 0 } }, "shape.borderWidth"],
    ["a negative radius", { kind: "shape", shape: { form: "rectangle", fill: "surface", border: "border", borderWidth: 1, radius: -4 } }, "shape.radius"],
    ["an unknown line form", { kind: "line", line: { form: "curve", color: "border", width: 1 } }, "line.form"],
    ["a bad line colour", { kind: "line", line: { form: "line", color: "palette:x", width: 1 } }, "line.color"],
    ["a zero line width", { kind: "line", line: { form: "line", color: "border", width: 0 } }, "line.width"],
    ["shape content on a line", { kind: "line", shape: { form: "rectangle", fill: "surface", border: "border", borderWidth: 1, radius: 0 } }, "shape"],
    ["line content on a shape", { kind: "shape", line: { form: "line", color: "border", width: 1 } }, "line"],
    ["text content on a shape", { kind: "shape", text: { blocks: [{ type: "paragraph", runs: [] }] } }, "text"],
    ["shape content on a text box", { kind: "text", shape: { form: "rectangle", fill: "surface", border: "border", borderWidth: 1, radius: 0 } }, "shape"],
    ["empty text blocks", { kind: "text", text: { blocks: [] } }, "text.blocks"],
    ["an unknown text block type", { kind: "text", text: { blocks: [{ type: "script", runs: [] }] } }, "text.blocks[0].type"],
    ["an invalid heading level", { kind: "text", text: { blocks: [{ type: "heading", level: 4, runs: [] }] } }, "text.blocks[0].level"],
    ["an invalid text alignment", { kind: "text", text: { blocks: [{ type: "paragraph", align: "justify", runs: [] }] } }, "text.blocks[0].align"],
    ["a javascript: link href", { kind: "text", text: { blocks: [{ type: "paragraph", runs: [{ text: "click", href: "javascript:alert(1)" }] }] } }, "text.blocks[0].runs[0].href"],
    ["a data: link href", { kind: "text", text: { blocks: [{ type: "paragraph", runs: [{ text: "click", href: "data:text/html,<script>alert(1)</script>" }] }] } }, "text.blocks[0].runs[0].href"],
    ["a relative link href", { kind: "text", text: { blocks: [{ type: "paragraph", runs: [{ text: "click", href: "/internal" }] }] } }, "text.blocks[0].runs[0].href"],
    ["an invalid text colour", { kind: "text", text: { color: "notacolor", blocks: [{ type: "paragraph", runs: [] }] } }, "text.color"],
    ["an invalid text background", { kind: "text", text: { background: "rgb(0,0,0)", blocks: [{ type: "paragraph", runs: [] }] } }, "text.background"],
  ])("rejects %s", (_name, deco, where) => {
    const bad = parseReport(
      JSON.stringify({
        version: 3,
        id: "r",
        name: "R",
        dataSources: [],
        pages: [{ id: "p", name: "P", widgets: [{ id: "d", layout: { x: 0, y: 0, w: 4, h: 2 }, ...deco }] }],
      }),
    );
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining(`pages[0].widgets[0].${where}`) });
  });

  it("round-trips both embedded and file-stored images byte-identically without changing report version", () => {
    const report = makeRichReport();
    report.pages[0]!.widgets.push(
      { id: "logo", kind: "image", layout: { x: 0, y: 0, w: 4, h: 3 }, image: { src: PIXEL_PNG, fit: "fit", alt: "Acme logo" } },
      { id: "photo", kind: "image", layout: { x: 4, y: 0, w: 6, h: 4 }, image: { src: PIXEL_PNG.replace("image/png", "image/webp"), fit: "fill", alt: "" } },
      { id: "banner", kind: "image", layout: { x: 0, y: 4, w: 24, h: 3 }, image: { src: PIXEL_PNG, fit: "stretch", alt: "Banner" } },
      { id: "stored_logo", kind: "image", layout: { x: 10, y: 0, w: 4, h: 3 }, image: { fileId: "img_abc1234567", fit: "fit", alt: "Stored logo" } },
      { id: "stored_photo", kind: "image", layout: { x: 14, y: 0, w: 6, h: 4 }, image: { fileId: "img_def9876543", fit: "fill", alt: "" } },
    );
    const saved = serializeReport(report);
    expect(JSON.parse(saved).version).toBe(3);
    const parsed = parseReport(saved);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report).toStrictEqual(report);
    expect(serializeReport(parsed.report)).toBe(saved);
  });

  it("accepts an image decoration with no content yet", () => {
    const parsed = parseReport(
      JSON.stringify({
        version: 3,
        id: "r",
        name: "R",
        dataSources: [],
        pages: [{ id: "p", name: "P", widgets: [{ id: "d", kind: "image", layout: { x: 0, y: 0, w: 4, h: 2 } }] }],
      }),
    );
    expect(parsed.ok).toBe(true);
  });

  it.each([
    ["a remote image url", { kind: "image", image: { src: "https://example.com/logo.png", fit: "fit", alt: "" } }, "image.src"],
    ["a non-image data url", { kind: "image", image: { src: "data:text/html;base64,PGI+", fit: "fit", alt: "" } }, "image.src"],
    ["an svg data url", { kind: "image", image: { src: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=", fit: "fit", alt: "" } }, "image.src"],
    ["a data url that is not base64", { kind: "image", image: { src: "data:image/png,abc", fit: "fit", alt: "" } }, "image.src"],
    ["an empty fileId", { kind: "image", image: { fileId: "", fit: "fit", alt: "" } }, "image.fileId"],
    ["a fileId with a slash", { kind: "image", image: { fileId: "a/b", fit: "fit", alt: "" } }, "image.fileId"],
    ["a non-string fileId", { kind: "image", image: { fileId: 123, fit: "fit", alt: "" } }, "image.fileId"],
    ["both fileId and src", { kind: "image", image: { fileId: "img_1", src: PIXEL_PNG, fit: "fit", alt: "" } }, "image"],
    ["neither fileId nor src", { kind: "image", image: { fit: "fit", alt: "" } }, "image"],
    ["an unknown fit", { kind: "image", image: { src: PIXEL_PNG, fit: "zoom", alt: "" } }, "image.fit"],
    ["an unknown fit on a fileId image", { kind: "image", image: { fileId: "img_1", fit: "zoom", alt: "" } }, "image.fit"],
    ["non-string alt text", { kind: "image", image: { src: PIXEL_PNG, fit: "fit", alt: 3 } }, "image.alt"],
    ["image content on a shape", { kind: "shape", image: { src: PIXEL_PNG, fit: "fit", alt: "" } }, "image"],
    ["image content on text", { kind: "text", image: { src: PIXEL_PNG, fit: "fit", alt: "" } }, "image"],
  ])("rejects %s", (_name, deco, where) => {
    const bad = parseReport(
      JSON.stringify({
        version: 3,
        id: "r",
        name: "R",
        dataSources: [],
        pages: [{ id: "p", name: "P", widgets: [{ id: "d", layout: { x: 0, y: 0, w: 4, h: 2 }, ...deco }] }],
      }),
    );
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining(`pages[0].widgets[0].${where}`) });
  });

  it("rejects an unknown decoration kind", () => {
    const bad = parseReport(
      JSON.stringify({
        version: 3,
        id: "r",
        name: "R",
        dataSources: [],
        pages: [{ id: "p", name: "P", widgets: [{ id: "d", kind: "hologram", layout: { x: 0, y: 0, w: 1, h: 1 } }] }],
      }),
    );
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining("pages[0].widgets[0].kind") });
  });
});

function contrastRatio(hexA: string, hexB: string): number {
  const toLum = (hex: string) => {
    const clean = hex.replace(/^#/, "");
    const channels = [0, 2, 4].map((i) => {
      const s = Number.parseInt(clean.slice(i, i + 2), 16) / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
  };
  const l1 = toLum(hexA);
  const l2 = toLum(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("semantic theme colours (backward compatibility)", () => {
  function stripSemantic(theme: Report["theme"]): Record<string, unknown> {
    const { positive: _p, negative: _n, warning: _w, ...legacy } = theme;
    return legacy;
  }

  it("fills each built-in theme's semantic colours when an older v1 or v2 report omits them", () => {
    for (const version of [1, 2] as const) {
      for (const builtIn of themes) {
        const raw = {
          version,
          id: "rep_legacy",
          name: "Legacy",
          dataSources: [],
          pages: [],
          theme: stripSemantic(builtIn),
        };
        const parsed = parseReport(JSON.stringify(raw));
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) continue;

        expect(parsed.report.theme).toStrictEqual(builtIn);
        const saved = serializeReport(parsed.report);
        const reparsed = parseReport(saved);
        expect(reparsed.ok).toBe(true);
        if (!reparsed.ok) continue;
        expect(serializeReport(reparsed.report)).toBe(saved);
      }
    }
  });

  it("picks surface-legible semantic defaults for custom light and dark themes without them", () => {
    const darkCustom = {
      ...stripSemantic(defaultTheme),
      id: "custom-dark",
      name: "Custom Dark",
      background: "#090d16",
      surface: "#111827",
      text: "#f9fafb",
    };
    const lightCustom = {
      ...stripSemantic(defaultTheme),
      id: "custom-light",
      name: "Custom Light",
      surface: "#fafafa",
    };
    const darkOverriddenBuiltIn = {
      ...stripSemantic(defaultTheme),
      id: "clean",
      surface: "#111827",
    };

    for (const theme of [darkCustom, lightCustom, darkOverriddenBuiltIn]) {
      const parsed = parseReport(
        JSON.stringify({ version: 1, id: "r", name: "R", dataSources: [], pages: [], theme }),
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      for (const colour of [
        parsed.report.theme.positive,
        parsed.report.theme.negative,
        parsed.report.theme.warning,
      ]) {
        expect(contrastRatio(colour, theme.surface)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("preserves any semantic colours present and fills only the missing ones", () => {
    const partialTheme = {
      ...stripSemantic(themeById("midnight")),
      positive: "#22c55e",
    };
    const parsed = parseReport(
      JSON.stringify({ version: 3, id: "r", name: "R", dataSources: [], pages: [], theme: partialTheme }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const midnight = themeById("midnight");
    expect(parsed.report.theme.positive).toBe("#22c55e");
    expect(parsed.report.theme.negative).toBe(midnight.negative);
    expect(parsed.report.theme.warning).toBe(midnight.warning);
  });

  it("rejects empty or non-string semantic colours", () => {
    for (const key of ["positive", "negative", "warning"] as const) {
      for (const badVal of ["", 123, null]) {
        const res = parseReport(
          JSON.stringify({
            version: 3,
            id: "r",
            name: "R",
            dataSources: [],
            pages: [],
            theme: { ...defaultTheme, [key]: badVal },
          }),
        );
        expect(res).toMatchObject({ ok: false, error: expect.stringContaining(`theme.${key}`) });
      }
    }
  });
});

describe("bar chart breakdown settings", () => {
  const withBreakdown = (extra: Record<string, unknown>) => {
    const report = JSON.parse(serializeReport(makeRichReport())) as Report;
    const bar = report.pages[0]!.widgets.find((w) => "type" in w && w.type === "bar")!;
    if (!("query" in bar)) throw new Error("expected a bar chart");
    Object.assign(bar.query, extra);
    return { report, bar };
  };

  it("round-trips Top N and Others", () => {
    const { report } = withBreakdown({ breakdownLimit: 4, breakdownOthers: true });
    const parsed = parseReport(JSON.stringify(report));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report).toStrictEqual(report);
    expect(serializeReport(parsed.report)).toBe(serializeReport(report));
  });

  it("rejects a Top N that is not a non-negative integer", () => {
    const { report } = withBreakdown({ breakdownLimit: 2.5 });
    expect(parseReport(JSON.stringify(report))).toMatchObject({ ok: false, error: expect.stringContaining("breakdownLimit") });
  });
});

describe("report version 3 (48-column, 24 px-row grid)", () => {
  const widget = (id: string, layout: { x: number; y: number; w: number; h: number }) => ({
    id,
    kind: "shape",
    layout,
    shape: { form: "rectangle", fill: "surface", border: "border", borderWidth: 1, radius: 0 },
  });
  const v2 = (widgets: unknown[]) => ({ version: 2, id: "r", name: "R", theme: defaultTheme, dataSources: [], pages: [{ id: "p", name: "Page 1", widgets }] });
  const layouts = (doc: Record<string, unknown>) =>
    (doc.pages as { widgets: { layout: unknown }[] }[])[0]!.widgets.map((w) => w.layout);

  it("doubles columns and scales rows by 1.5, keeping each widget's pixel height or adding at most 12 px", () => {
    const doc = migrate(v2([widget("a", { x: 0, y: 0, w: 12, h: 9 }), widget("b", { x: 12, y: 2, w: 6, h: 2 })]));
    expect(doc.version).toBe(3);
    expect(layouts(doc)).toEqual([{ x: 0, y: 0, w: 24, h: 14 }, { x: 24, y: 3, w: 12, h: 3 }]);
  });

  it("never makes widgets that were stacked touching overlap", () => {
    const doc = migrate(v2([widget("a", { x: 0, y: 1, w: 4, h: 1 }), widget("b", { x: 0, y: 2, w: 4, h: 1 })]));
    const [a, b] = layouts(doc) as { y: number; h: number }[];
    expect(a!.y + a!.h).toBeLessThanOrEqual(b!.y);
  });

  it("loads a version 2 file and re-saves it as version 3", () => {
    const parsed = parseReport(JSON.stringify(v2([widget("a", { x: 3, y: 5, w: 7, h: 3 })])));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.version).toBe(3);
    expect(parsed.report.pages[0]!.widgets[0]!.layout).toEqual({ x: 6, y: 8, w: 14, h: 4 });
  });
});

describe("control URL names", () => {
  it("opens pre-existing reports unchanged with no urlName on controls", () => {
    const legacy = makeRichReport();
    const json = serializeReport(legacy);
    const parsed = parseReport(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.version).toBe(3);
    const controls = parsed.report.pages.flatMap(dataWidgetsOf).filter((w) => w.type === "dropdown" || w.type === "daterange");
    expect(controls.length).toBeGreaterThan(0);
    for (const ctl of controls) expect(ctl.urlName).toBeUndefined();
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("round-trips optional urlName on controls without a version bump", () => {
    const report = makeRichReport();
    const dropdown = report.pages.flatMap(dataWidgetsOf).find((w) => w.type === "dropdown")!;
    dropdown.urlName = "country_filter";
    const json = serializeReport(report);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("rejects invalid urlName values", () => {
    for (const bad of ["", "Country", "order date", "a&b", "_country", 123]) {
      const report = JSON.parse(serializeReport(makeRichReport())) as Record<string, unknown>;
      const pages = report.pages as { widgets: Record<string, unknown>[] }[];
      const dropdown = pages[1]!.widgets[0]!;
      dropdown.urlName = bad;
      expect(parseReport(JSON.stringify(report))).toMatchObject({
        ok: false,
        error: expect.stringContaining("urlName"),
      });
    }
  });
});

describe("saved filters serialization and validation", () => {
  const validFilter: SavedFilter = {
    id: "flt_1",
    name: "Not refunds",
    dataSourceId: "ds_sales",
    mode: "exclude",
    match: "all",
    conditions: [
      { fieldId: "country", op: "equals", values: ["UK", null] },
      { fieldId: "city", op: "contains", value: "lon" },
      { fieldId: "city", op: "startsWith", value: "L" },
      { fieldId: "country", op: "regex", value: "(?i)^u[ks]$" },
      { fieldId: "is_enterprise", op: "isNull" },
      { fieldId: "revenue", op: "gt", value: 10 },
      { fieldId: "revenue", op: "gte", value: 10 },
      { fieldId: "revenue", op: "lt", value: 1000 },
      { fieldId: "revenue", op: "lte", value: 1000 },
      { fieldId: "revenue", op: "between", value: 10, to: 1000 },
      { fieldId: "order_date", op: "between", value: "2025-01-01", to: "2025-12-31" },
    ],
  };

  it("round-trips saved filters and attachments at report, page and widget level while keeping version 3", () => {
    const report = makeRichReport();
    const secondFilter: SavedFilter = {
      id: "flt_2",
      name: "Enterprise only",
      dataSourceId: "ds_sales",
      mode: "include",
      match: "any",
      conditions: [{ fieldId: "is_enterprise", op: "equals", values: [true] }],
    };
    report.filters = [validFilter, secondFilter];
    report.filterIds = ["flt_1"];
    report.pages[0]!.filterIds = ["flt_2"];
    (report.pages[0]!.widgets[0] as DataWidget).filterIds = ["flt_1", "flt_2"];

    const json = serializeReport(report);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(parsed.report.version).toBe(3);
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("serializes reports without saved filter fields byte-identically without adding absent keys", () => {
    const report = makeRichReport();
    const json = serializeReport(report);
    expect(json).not.toContain('"filterIds"');
    const parsed = parseReport(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("expected valid report");
    expect(parsed.report).not.toHaveProperty("filters");
    expect(parsed.report).not.toHaveProperty("filterIds");
    expect(parsed.report.pages[0]).not.toHaveProperty("filterIds");
    expect(parsed.report.pages[0]!.widgets[0]).not.toHaveProperty("filterIds");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  const withMutatedReport = (mutate: (raw: Record<string, unknown>) => void) => {
    const base = makeRichReport();
    base.filters = [structuredClone(validFilter)];
    const raw = JSON.parse(serializeReport(base)) as Record<string, unknown>;
    mutate(raw);
    return parseReport(JSON.stringify(raw));
  };

  it("rejects unknown operators, invalid mode/match, and more than 20 conditions", () => {
    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.conditions = [{ fieldId: "country", op: "matches" }];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".op") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.mode = "drop";
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".mode") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.match = "none";
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".match") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.conditions = Array.from({ length: 20 }, () => ({
          fieldId: "country",
          op: "isNull",
        }));
      }),
    ).toMatchObject({ ok: true });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.conditions = Array.from({ length: 21 }, () => ({
          fieldId: "country",
          op: "isNull",
        }));
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("at most 20") });
  });

  it("rejects empty or duplicate filter names, duplicate ids, and unknown dataSourceId", () => {
    for (const badName of ["", "   "]) {
      expect(
        withMutatedReport((r) => {
          (r.filters as Record<string, unknown>[])[0]!.name = badName;
        }),
      ).toMatchObject({ ok: false, error: expect.stringContaining(".name") });
    }

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[]).push({ ...validFilter, id: "flt_2", name: "not refunds" });
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("duplicate filter name") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[]).push({ ...validFilter, name: "Other name" });
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("duplicate filter id") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.dataSourceId = "ds_missing";
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('unknown data source "ds_missing"') });
  });

  it("rejects attachment ids that do not reference an existing filter", () => {
    expect(
      withMutatedReport((r) => {
        r.filterIds = ["flt_missing"];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('unknown filter "flt_missing"') });

    expect(
      withMutatedReport((r) => {
        (r.pages as Record<string, unknown>[])[0]!.filterIds = ["flt_missing"];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('unknown filter "flt_missing"') });

    expect(
      withMutatedReport((r) => {
        const pages = r.pages as { widgets: Record<string, unknown>[] }[];
        pages[0]!.widgets[0]!.filterIds = ["flt_missing"];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('unknown filter "flt_missing"') });
  });

  it("validates operator-specific condition payloads (equals, between, regex, contains, startsWith, comparisons)", () => {
    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.conditions = [{ fieldId: "country", op: "equals", values: [] }];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("non-empty array") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.conditions = [{ fieldId: "revenue", op: "between", value: 10 }];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".to") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.conditions = [{ fieldId: "revenue", op: "between", to: 20 }];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".value") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.conditions = [
          { fieldId: "revenue", op: "between", value: 10, to: "2025-01-01" },
        ];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".to") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.conditions = [{ fieldId: "country", op: "regex", value: 123 }];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".value") });

    expect(
      withMutatedReport((r) => {
        (r.filters as Record<string, unknown>[])[0]!.conditions = [{ fieldId: "revenue", op: "gt" }];
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".value") });
  });
});

describe("parameters", () => {
  function reportWithParams() {
    const report = makeRichReport();
    report.dataSources[0]!.parameters = [
      { id: "p_discount", name: "Discount", type: "number", defaultValue: 0.1, allowed: { kind: "range", min: 0, max: 1, step: 0.05 } },
      { id: "p_tier", name: "Tier", type: "text", defaultValue: "Gold", allowed: { kind: "list", values: ["Gold", "Silver", "Bronze"] } },
      { id: "p_tax", name: "Include Tax", type: "boolean", defaultValue: false },
    ];
    report.pages[0]!.widgets.push({
      id: "w_param",
      type: "parameter",
      dataSourceId: report.dataSources[0]!.id,
      layout: { x: 0, y: 20, w: 12, h: 3 },
      query: { dimensions: [], metrics: [], filters: [], sort: [] },
      style: { showTitle: true },
      parameterId: "p_discount",
    });
    return report;
  }

  function mutateParams(mutate: (raw: Record<string, unknown>) => void) {
    const raw = JSON.parse(serializeReport(reportWithParams())) as Record<string, unknown>;
    mutate(raw);
    return parseReport(JSON.stringify(raw));
  }

  it("round-trips parameters and parameter controls byte-identically without changing report version", () => {
    const report = reportWithParams();
    const saved = serializeReport(report);
    expect(JSON.parse(saved).version).toBe(3);
    const parsed = parseReport(saved);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report).toStrictEqual(report);
    expect(serializeReport(parsed.report)).toBe(saved);
  });

  it("keeps reports without parameters byte-identical", () => {
    const report = makeRichReport();
    const saved = serializeReport(report);
    expect(saved).not.toContain('"parameters"');
    const parsed = parseReport(saved);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(serializeReport(parsed.report)).toBe(saved);
  });

  it("rejects invalid parameter definitions and names/ids", () => {
    expect(
      mutateParams((r) => {
        ((r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[])[0]!.name = "   ";
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".name") });

    expect(
      mutateParams((r) => {
        const params = (r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[];
        params.push({ id: "p_other", name: " discount ", type: "number", defaultValue: 0 });
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("duplicate parameter name") });

    expect(
      mutateParams((r) => {
        const sources = r.dataSources as Record<string, unknown>[];
        sources.push({
          id: "ds_2",
          name: "Second",
          kind: "csv",
          fileName: "b.csv",
          fields: [],
          parameters: [{ id: "p_discount", name: "Discount", type: "number", defaultValue: 0 }],
        });
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("duplicate parameter id") });

    expect(
      mutateParams((r) => {
        const sources = r.dataSources as Record<string, unknown>[];
        sources.push({
          id: "ds_2",
          name: "Second",
          kind: "csv",
          fileName: "b.csv",
          fields: [],
          parameters: [{ id: "p_discount_2", name: "Discount", type: "number", defaultValue: 0 }],
        });
      }),
    ).toMatchObject({ ok: true });
  });

  it("rejects mismatched types, invalid range/list constraints, and disallowed defaults", () => {
    expect(
      mutateParams((r) => {
        ((r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[])[0]!.defaultValue = null;
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".defaultValue") });

    expect(
      mutateParams((r) => {
        ((r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[])[0]!.defaultValue = 2;
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("default value must be allowed") });

    expect(
      mutateParams((r) => {
        ((r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[])[1]!.defaultValue = "Platinum";
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("default value must be allowed") });

    expect(
      mutateParams((r) => {
        ((r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[])[1]!.allowed = { kind: "range", min: 0, max: 10 };
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('only allowed for "number"') });

    expect(
      mutateParams((r) => {
        ((r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[])[0]!.allowed = { kind: "range", min: 5, max: 5 };
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".allowed.max") });

    expect(
      mutateParams((r) => {
        ((r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[])[0]!.allowed = { kind: "range", min: 0, max: 1, step: 0 };
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".allowed.step") });

    expect(
      mutateParams((r) => {
        ((r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[])[1]!.allowed = { kind: "list", values: [] };
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("non-empty array") });

    expect(
      mutateParams((r) => {
        ((r.dataSources as Record<string, unknown>[])[0]!.parameters as Record<string, unknown>[])[1]!.allowed = {
          kind: "list",
          values: Array.from({ length: 101 }, (_, i) => `v${i}`),
        };
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("at most 100") });
  });

  it("rejects DataWidget.parameterId that does not belong to the widget's own data source", () => {
    expect(
      mutateParams((r) => {
        const pages = r.pages as { widgets: Record<string, unknown>[] }[];
        const w = pages[0]!.widgets.find((x) => x.id === "w_param")!;
        w.parameterId = "p_missing";
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('unknown parameter "p_missing"') });

    expect(
      mutateParams((r) => {
        const sources = r.dataSources as Record<string, unknown>[];
        sources.push({
          id: "ds_other",
          name: "Other",
          kind: "csv",
          fileName: "o.csv",
          fields: [],
          parameters: [{ id: "p_other_ds", name: "Other", type: "number", defaultValue: 1 }],
        });
        const pages = r.pages as { widgets: Record<string, unknown>[] }[];
        const w = pages[0]!.widgets.find((x) => x.id === "w_param")!;
        w.parameterId = "p_other_ds";
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('unknown parameter "p_other_ds"') });
  });
});

describe("optional metrics serialization and validation", () => {
  it("round-trips optionalMetrics on supporting chart types without bumping version", () => {
    const report = makeRichReport();
    const bar = report.pages.flatMap(dataWidgetsOf).find((w) => w.type === "bar")!;
    bar.optionalMetrics = [
      { fieldId: "revenue", agg: "avg", numberFormat: "currency", currency: "EUR" },
      { fieldId: "*", agg: "count" },
    ];
    const json = serializeReport(report);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(parsed.report.version).toBe(3);
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("serializes reports without optionalMetrics byte-identically without adding absent keys", () => {
    const report = makeRichReport();
    const json = serializeReport(report);
    expect(json).not.toContain('"optionalMetrics"');
    const parsed = parseReport(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("expected valid report");
    expect(parsed.report.pages[0]!.widgets[0]).not.toHaveProperty("optionalMetrics");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("accepts optionalMetrics on all seven supporting chart types and rejects unsupported types", () => {
    const mk = (type: string, optionalMetrics: unknown) =>
      parseReport(
        JSON.stringify({
          version: 3,
          id: "r",
          name: "R",
          dataSources: [],
          pages: [{
            id: "p1",
            name: "P",
            widgets: [{
              id: "w1",
              type,
              dataSourceId: "ds",
              layout: { x: 0, y: 0, w: 12, h: 8 },
              query: { dimensions: [], metrics: [], filters: [], sort: [] },
              style: {},
              optionalMetrics,
            }],
          }],
        }),
      );

    for (const supported of ["table", "bar", "line", "area", "combo", "pie", "scorecard"]) {
      expect(mk(supported, [{ fieldId: "rev", agg: "sum" }])).toMatchObject({ ok: true });
    }
    for (const unsupported of ["scatter", "funnel", "treemap", "waterfall", "gauge", "heatmap", "pivot", "filledMap", "bubbleMap", "dropdown", "parameter"]) {
      expect(mk(unsupported, [{ fieldId: "rev", agg: "sum" }])).toMatchObject({
        ok: false,
        error: expect.stringContaining("optionalMetrics"),
      });
    }
    const ten = Array.from({ length: 10 }, (_, i) => ({ fieldId: `f${i}`, agg: "sum" }));
    expect(mk("bar", ten)).toMatchObject({ ok: true });
    expect(mk("bar", [...ten, { fieldId: "f10", agg: "sum" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("at most 10"),
    });
    expect(mk("bar", [{ fieldId: "*", agg: "sum" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("optionalMetrics[0].agg"),
    });
    expect(mk("bar", [{ fieldId: "", agg: "sum" }])).toMatchObject({
      ok: false,
      error: expect.stringContaining("optionalMetrics[0].fieldId"),
    });
  });

  it("round-trips report named periods and named dateRange/defaultDateRange byte-identically", () => {
    const base = makeRichReport();
    const baseJson = serializeReport(base);
    expect(baseJson).not.toContain('"namedPeriods"');
    const parsedBase = parseReport(baseJson);
    expect(parsedBase.ok && serializeReport(parsedBase.report)).toBe(baseJson);

    const original = makeRichReport();
    original.namedPeriods = [
      { id: "p_promo", name: "Promo season", from: "2026-03-01", to: "2026-05-31" },
      { id: "p_day", name: "Launch day", from: "2026-06-15", to: "2026-06-15" },
    ];
    const widgets = dataWidgetsOf(original.pages[0]!);
    widgets[0]!.dateRange = { kind: "named", periodId: "p_promo" };
    widgets[0]!.style.periodAnnotations = "all";
    widgets[1]!.type = "daterange";
    widgets[1]!.defaultDateRange = { kind: "named", periodId: "p_day" };
    widgets[2]!.style.periodAnnotations = ["p_promo", "p_day"];

    const json = serializeReport(original);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report: original });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("rejects invalid named periods and dangling named period references", () => {
    const base = JSON.parse(serializeReport(makeRichReport())) as Record<string, unknown>;
    const parseWith = (patch: Record<string, unknown>) => parseReport(JSON.stringify({ ...base, ...patch }));

    expect(parseWith({ namedPeriods: [{ id: "p1", name: "  ", from: "2026-01-01", to: "2026-01-31" }] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("namedPeriods[0].name"),
    });
    expect(parseWith({ namedPeriods: [{ id: "p1", name: "Bad", from: "2026-02-30", to: "2026-03-01" }] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("namedPeriods[0].from"),
    });
    expect(parseWith({ namedPeriods: [{ id: "p1", name: "Bad", from: "2026-03-10", to: "2026-03-01" }] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("start date must be on or before end date"),
    });
    expect(
      parseWith({
        namedPeriods: [
          { id: "p1", name: "Spring", from: "2026-03-01", to: "2026-05-31" },
          { id: "p1", name: "Autumn", from: "2026-09-01", to: "2026-11-30" },
        ],
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("duplicate named period id") });
    expect(
      parseWith({
        namedPeriods: [
          { id: "p1", name: "Promo season", from: "2026-03-01", to: "2026-05-31" },
          { id: "p2", name: "  PROMO SEASON ", from: "2026-06-01", to: "2026-08-31" },
        ],
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("duplicate named period name") });
    const fifty = Array.from({ length: 50 }, (_, i) => ({
      id: `p_${i}`,
      name: `Period ${i}`,
      from: "2026-01-01",
      to: "2026-01-31",
    }));
    expect(parseWith({ namedPeriods: fifty })).toMatchObject({ ok: true });
    expect(
      parseWith({
        namedPeriods: [...fifty, { id: "p_50", name: "Period 50", from: "2026-02-01", to: "2026-02-28" }],
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining("at most 50") });

    const withDanglingChart = structuredClone(base) as {
      namedPeriods?: unknown;
      pages: { widgets: Record<string, unknown>[] }[];
    };
    withDanglingChart.namedPeriods = [{ id: "p1", name: "Spring", from: "2026-03-01", to: "2026-05-31" }];
    withDanglingChart.pages[0]!.widgets[0]!.dateRange = { kind: "named", periodId: "missing" };
    expect(parseReport(JSON.stringify(withDanglingChart))).toMatchObject({
      ok: false,
      error: expect.stringContaining('unknown named period "missing"'),
    });

    const withDanglingControl = structuredClone(base) as {
      pages: { widgets: Record<string, unknown>[] }[];
    };
    withDanglingControl.pages[0]!.widgets[0]!.defaultDateRange = { kind: "named", periodId: "missing" };
    expect(parseReport(JSON.stringify(withDanglingControl))).toMatchObject({
      ok: false,
      error: expect.stringContaining('unknown named period "missing"'),
    });

    const withBadAnnotations = structuredClone(base) as {
      namedPeriods?: unknown;
      pages: { widgets: { style: Record<string, unknown> }[] }[];
    };
    withBadAnnotations.namedPeriods = [{ id: "p1", name: "Spring", from: "2026-03-01", to: "2026-05-31" }];
    withBadAnnotations.pages[0]!.widgets[0]!.style.periodAnnotations = ["missing"];
    expect(parseReport(JSON.stringify(withBadAnnotations))).toMatchObject({
      ok: false,
      error: expect.stringContaining('unknown named period "missing"'),
    });
    withBadAnnotations.pages[0]!.widgets[0]!.style.periodAnnotations = ["p1", "p1"];
    expect(parseReport(JSON.stringify(withBadAnnotations))).toMatchObject({
      ok: false,
      error: expect.stringContaining('duplicate named period "p1"'),
    });
    withBadAnnotations.pages[0]!.widgets[0]!.style.periodAnnotations = "some";
    expect(parseReport(JSON.stringify(withBadAnnotations))).toMatchObject({
      ok: false,
      error: expect.stringContaining("periodAnnotations"),
    });
  });
});

describe("canvas tools document fields", () => {
  it("keeps reports without canvas-tool fields byte-identical and version 3", () => {
    const report = makeRichReport();
    const json = serializeReport(report);
    for (const key of ['"locked"', '"groupId"', '"reportControl"', '"hiddenPageIds"', '"pageLayouts"', '"navigation"', '"hidden"']) {
      expect(json).not.toContain(key);
    }
    const parsed = parseReport(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.version).toBe(3);
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("round-trips DecorationWidget.z, widget flags (locked, groupId, reportControl), ReportLayout.navigation and Page flags byte-identically", () => {
    const report = makeRichReport();
    report.layout = { width: "fixed", navigation: "left" };
    report.pages[1]!.hidden = true;
    const dropdown = report.pages[1]!.widgets.find((w) => w.id === "w_dropdown");
    if (dropdown && "type" in dropdown) {
      dropdown.reportControl = true;
      dropdown.hiddenPageIds = [report.pages[0]!.id];
      dropdown.pageLayouts = { [report.pages[1]!.id]: { x: 2, y: 30, w: 12, h: 3 } };
    }
    const widgets = report.pages[0]!.widgets;
    widgets[0]!.locked = true;
    widgets[0]!.groupId = "grp_1";
    widgets.push(
      { id: "deco_z", kind: "shape", layout: { x: 0, y: 0, w: 12, h: 6 }, z: -2, groupId: "grp_1", locked: true },
      { id: "deco_solo", kind: "text", layout: { x: 0, y: 10, w: 12, h: 4 }, z: 3, groupId: "grp_singleton" },
    );

    const json = serializeReport(report);
    const parsed = parseReport(json);
    expect(parsed).toStrictEqual({ ok: true, report });
    if (!parsed.ok) throw new Error("expected valid report");
    expect(parsed.report.version).toBe(3);
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("rejects invalid z, flags, navigation, hidden, and report controls on the wrong widget or in a group", () => {
    const base = JSON.parse(serializeReport(makeRichReport())) as Record<string, unknown>;
    const parseMut = (mutate: (doc: Record<string, unknown>) => void) => {
      const copy = structuredClone(base);
      mutate(copy);
      return parseReport(JSON.stringify(copy));
    };

    expect(parseMut((d) => { d.layout = { width: "fixed", navigation: "drawer" }; })).toMatchObject({
      ok: false,
      error: expect.stringContaining("layout.navigation"),
    });

    expect(parseMut((d) => { (d.pages as Record<string, unknown>[])[0]!.hidden = "yes"; })).toMatchObject({
      ok: false,
      error: expect.stringContaining("pages[0].hidden"),
    });

    expect(
      parseMut((d) => {
        ((d.pages as { widgets: Record<string, unknown>[] }[])[0]!.widgets).push({
          id: "d1",
          kind: "shape",
          layout: { x: 0, y: 0, w: 4, h: 4 },
          z: 1.5,
        });
      }),
    ).toMatchObject({ ok: false, error: expect.stringContaining(".z") });

    expect(parseMut((d) => { ((d.pages as { widgets: Record<string, unknown>[] }[])[0]!.widgets[0]!).locked = "true"; })).toMatchObject({
      ok: false,
      error: expect.stringContaining(".locked"),
    });
    expect(parseMut((d) => { ((d.pages as { widgets: Record<string, unknown>[] }[])[0]!.widgets[0]!).groupId = ""; })).toMatchObject({
      ok: false,
      error: expect.stringContaining(".groupId"),
    });

    const dropdownOf = (d: Record<string, unknown>) =>
      (d.pages as { widgets: Record<string, unknown>[] }[])[1]!.widgets.find((w) => w.id === "w_dropdown")!;
    expect(parseMut((d) => { dropdownOf(d).reportControl = 1; })).toMatchObject({ ok: false, error: expect.stringContaining(".reportControl") });
    expect(parseMut((d) => { ((d.pages as { widgets: Record<string, unknown>[] }[])[0]!.widgets[0]!).reportControl = true; })).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be a report control"),
    });
    expect(parseMut((d) => { Object.assign(dropdownOf(d), { type: "fixedlist", reportControl: true }); })).toMatchObject({
      ok: false,
      error: expect.stringContaining('"fixedlist" widget cannot be a report control'),
    });
    expect(parseMut((d) => { Object.assign(dropdownOf(d), { reportControl: true, groupId: "grp_x" }); })).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be in a group"),
    });
    const pageIdOf = (d: Record<string, unknown>, i: number) => (d.pages as { id: string }[])[i]!.id;
    expect(parseMut((d) => { dropdownOf(d).hiddenPageIds = [pageIdOf(d, 0)]; })).toMatchObject({
      ok: false,
      error: expect.stringContaining("only allowed on a report control"),
    });
    expect(parseMut((d) => { Object.assign(dropdownOf(d), { reportControl: true, hiddenPageIds: ["page_nope"] }); })).toMatchObject({
      ok: false,
      error: expect.stringContaining('unknown page "page_nope"'),
    });
    expect(parseMut((d) => { Object.assign(dropdownOf(d), { reportControl: true, hiddenPageIds: (d.pages as { id: string }[]).map((p) => p.id) }); })).toMatchObject({
      ok: false,
      error: expect.stringContaining("at least one page"),
    });
    expect(parseMut((d) => { Object.assign(dropdownOf(d), { reportControl: true, pageLayouts: { [pageIdOf(d, 0)]: { x: 0 } } }); })).toMatchObject({
      ok: false,
      error: expect.stringContaining(".pageLayouts"),
    });
    expect(parseMut((d) => { Object.assign(dropdownOf(d), { reportControl: true, pageLayouts: { page_nope: { x: 0, y: 0, w: 12, h: 3 } } }); })).toMatchObject({
      ok: false,
      error: expect.stringContaining('unknown page "page_nope"'),
    });

    // targetWidgetIds validation
    expect(parseMut((d) => { ((d.pages as { widgets: Record<string, unknown>[] }[])[0]!.widgets[0]!).targetWidgetIds = []; })).toMatchObject({
      ok: false,
      error: expect.stringContaining("only allowed on a filtering control"),
    });
    expect(parseMut((d) => { dropdownOf(d).targetWidgetIds = ["w_dropdown"]; })).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot target itself"),
    });
    expect(parseMut((d) => { dropdownOf(d).targetWidgetIds = ["w_missing"]; })).toMatchObject({
      ok: false,
      error: expect.stringContaining('unknown widget "w_missing"'),
    });
    expect(parseMut((d) => { dropdownOf(d).targetWidgetIds = ["w_bar", "w_bar"]; })).toMatchObject({
      ok: false,
      error: expect.stringContaining("duplicate widget id"),
    });
    expect(
      parseMut((d) => {
        ((d.pages as { widgets: Record<string, unknown>[] }[])[0]!.widgets).push({
          id: "w_deco",
          kind: "shape",
          layout: { x: 0, y: 0, w: 4, h: 4 },
        });
        dropdownOf(d).targetWidgetIds = ["w_deco"];
      }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be filtered by a control"),
    });
  });

  it("round-trips targetWidgetIds on filtering controls (including empty arrays) without a version bump", () => {
    const report = makeRichReport();
    const dd = report.pages[1]!.widgets.find((w) => w.id === "w_dropdown")!;
    if (!("type" in dd)) throw new Error("expected data widget");
    const chartId = report.pages[0]!.widgets[0]!.id;
    dd.targetWidgetIds = [chartId];
    const parsed = parseReport(serializeReport(report));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("expected valid report");
    const out = parsed.report.pages[1]!.widgets.find((w) => w.id === "w_dropdown");
    expect(out && "type" in out ? out.targetWidgetIds : undefined).toEqual([chartId]);

    dd.targetWidgetIds = [];
    const emptyParsed = parseReport(serializeReport(report));
    expect(emptyParsed.ok).toBe(true);
    if (!emptyParsed.ok) throw new Error("expected valid report");
    const emptyOut = emptyParsed.report.pages[1]!.widgets.find((w) => w.id === "w_dropdown");
    expect(emptyOut && "type" in emptyOut ? emptyOut.targetWidgetIds : undefined).toEqual([]);
  });

  it("preserves Field.nativeType and rejects invalid nativeType values", () => {
    const report = makeRichReport();
    report.dataSources[0]!.fields[0]!.nativeType = "TIMESTAMP";
    const parsed = parseReport(serializeReport(report));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("expected valid report");
    expect(parsed.report.dataSources[0]!.fields[0]!.nativeType).toBe("TIMESTAMP");

    const withEmpty = JSON.parse(serializeReport(report));
    withEmpty.dataSources[0].fields[0].nativeType = "";
    expect(parseReport(JSON.stringify(withEmpty))).toMatchObject({
      ok: false,
      error: expect.stringContaining("nativeType"),
    });

    const withNumber = JSON.parse(serializeReport(report));
    withNumber.dataSources[0].fields[0].nativeType = 42;
    expect(parseReport(JSON.stringify(withNumber))).toMatchObject({
      ok: false,
      error: expect.stringContaining("nativeType"),
    });
  });
});

describe("themes and ids", () => {
  it("provides built-in themes with 8-10 unique palette colours each", () => {
    expect(themes.length).toBeGreaterThanOrEqual(4);
    expect(defaultTheme).toBe(themes[0]);

    const ids = new Set(themes.map((t) => t.id));
    expect(ids.size).toBe(themes.length);

    for (const t of themes) {
      expect(t.palette.length).toBeGreaterThanOrEqual(8);
      expect(t.palette.length).toBeLessThanOrEqual(10);
      expect(new Set(t.palette).size).toBe(t.palette.length);
      expect(themeById(t.id)).toBe(t);
    }

    expect(themeById("nonexistent")).toBe(defaultTheme);
  });

  it("defines distinct, surface-legible semantic colours (positive, negative, warning) on every built-in theme", () => {
    for (const t of themes) {
      const semantic = [t.positive, t.negative, t.warning];
      for (const colour of semantic) {
        expect(colour).toMatch(/^#[0-9a-f]{6}$/i);
        const minContrast = t.id === "contrast" ? 7 : 4.5;
        expect(contrastRatio(colour, t.surface)).toBeGreaterThanOrEqual(minContrast);
      }
      expect(new Set(semantic).size).toBe(3);
    }
  });

  it("generates short, random, URL-safe ids with prefix", () => {
    const generated = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const id = newId("w");
      expect(id).toMatch(/^w_[0-9a-z]{10}$/);
      generated.add(id);
    }
    expect(generated.size).toBe(200);
    expect(newId("")).toMatch(/^[0-9a-z]{10}$/);
  });
});
