import { describe, expect, it } from "vitest";
import { defaultTheme } from "../../document/themes";
import type {
  CalendarSettings,
  DataWidget,
  Field,
  Granularity,
  NamedPeriod,
  ScalarValue,
  WidgetStyle,
} from "../../document/types";
import { projectWidgetForQuery } from "../../query/liveProtocol";
import { buildComboModel } from "./combo";
import { buildBarModel, buildLineModel, type CartesianChartType, type CartesianModelProps } from "./options";
import { formatPeriodDates, resolvePeriodAnnotations } from "./periodAnnotations";

const dateField: Field = { id: "dt", sourceName: "dt", name: "Date", type: "date", role: "dimension" };
const categoryField: Field = { id: "cat", sourceName: "cat", name: "Category", type: "text", role: "dimension" };
const revenueField: Field = { id: "rev", sourceName: "rev", name: "Revenue", type: "number", role: "metric" };
const marginField: Field = { id: "mgn", sourceName: "mgn", name: "Margin", type: "number", role: "metric" };

const PERIODS: NamedPeriod[] = [
  { id: "p_promo", name: "Promo season", from: "2026-03-05", to: "2026-03-18" },
  { id: "p_launch", name: "Launch day", from: "2026-03-25", to: "2026-03-25" },
  { id: "p_past", name: "Last year promo", from: "2025-03-05", to: "2025-03-18" },
];

type AnyOption = Record<string, any>;
const opt = (o: unknown) => o as AnyOption;

function makeProps(
  type: CartesianChartType,
  {
    rows,
    style = {},
    granularity = "day",
    dimensionField = dateField,
    metrics = [revenueField],
    namedPeriods = PERIODS,
    calendar,
    comparison,
    comparisonStatus,
    width = 640,
    height = 320,
  }: {
    rows: ScalarValue[][];
    style?: WidgetStyle;
    granularity?: Granularity;
    dimensionField?: Field;
    metrics?: Field[];
    namedPeriods?: readonly NamedPeriod[];
    calendar?: Partial<CalendarSettings>;
    comparison?: CartesianModelProps["comparison"];
    comparisonStatus?: CartesianModelProps["comparisonStatus"];
    width?: number;
    height?: number;
  },
): CartesianModelProps {
  const widget: DataWidget = {
    id: "w1",
    type,
    dataSourceId: "ds1",
    layout: { x: 0, y: 0, w: 24, h: 12 },
    query: {
      dimensions: [{ fieldId: dimensionField.id, ...(dimensionField.type === "date" && granularity ? { granularity } : {}) }],
      metrics: metrics.map((m) => ({ fieldId: m.id, agg: "sum" })),
      filters: [],
      sort: [],
    },
    style,
    ...(comparison ? { comparison: "previousYear" } : {}),
  };
  return {
    widget,
    result: { columns: ["d0", ...metrics.map((_, i) => `m${i}`)], rows },
    dimensionFields: [dimensionField],
    metricFields: metrics,
    metricLabels: metrics.map((m) => m.name),
    theme: defaultTheme,
    calendar,
    namedPeriods,
    comparison,
    comparisonStatus,
    selectedValues: [],
    clickable: true,
    contextMenuEnabled: true,
    width,
    height,
  };
}

describe("resolvePeriodAnnotations", () => {
  it("aligns multi-day periods to week buckets respecting calendar weekStart", () => {
    const mondayWeeks: ScalarValue[] = ["2026-03-02", "2026-03-09", "2026-03-16", "2026-03-23", "2026-03-30"];
    const mon = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: PERIODS,
      rawCategories: mondayWeeks,
      isDateDimension: true,
      granularity: "week",
      calendar: { weekStart: "monday" },
      barBands: false,
      theme: defaultTheme,
    });
    expect(mon.map((a) => ({ id: a.period.id, kind: a.kind, startIdx: a.startIdx, endIdx: a.endIdx }))).toEqual([
      { id: "p_promo", kind: "band", startIdx: 0, endIdx: 2 },
      { id: "p_launch", kind: "line", startIdx: 3, endIdx: 3 },
    ]);

    // Sunday-start week starting 2026-03-01 covers Mar 1..7; a period on Mar 8..8 falls in week index 1 (Mar 8..14),
    // whereas under Monday-start weeks Mar 8 is still inside week index 0 (Mar 2..8).
    const sundayEvent: NamedPeriod[] = [{ id: "p_sun", name: "Sunday event", from: "2026-03-08", to: "2026-03-08" }];
    const onMonday = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: sundayEvent,
      rawCategories: ["2026-03-02", "2026-03-09"],
      isDateDimension: true,
      granularity: "week",
      calendar: { weekStart: "monday" },
      barBands: false,
      theme: defaultTheme,
    });
    const onSunday = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: sundayEvent,
      rawCategories: ["2026-03-01", "2026-03-08"],
      isDateDimension: true,
      granularity: "week",
      calendar: { weekStart: "sunday" },
      barBands: false,
      theme: defaultTheme,
    });
    expect(onMonday[0]?.startIdx).toBe(0);
    expect(onSunday[0]?.startIdx).toBe(1);
  });

  it("aligns to fiscalQuarter respecting fiscalYearStartMonth", () => {
    const quarters: ScalarValue[] = ["2025-07-01", "2025-10-01", "2026-01-01", "2026-04-01"];
    const res = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: [{ id: "p1", name: "Fiscal Q3-Q4", from: "2026-02-15", to: "2026-04-10" }],
      rawCategories: quarters,
      isDateDimension: true,
      granularity: "fiscalQuarter",
      calendar: { fiscalYearStartMonth: 7 },
      barBands: false,
      theme: defaultTheme,
    });
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ kind: "band", startIdx: 2, endIdx: 3 });
  });

  it("falls back to a marker line on line/area when a multi-day period fits in one bucket, but keeps a band on bar", () => {
    const months: ScalarValue[] = ["2026-02-01", "2026-03-01", "2026-04-01"];
    const promoOnly = [PERIODS[0]!]; // Mar 5..18 — entirely within March
    const onLine = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: promoOnly,
      rawCategories: months,
      isDateDimension: true,
      granularity: "month",
      calendar: undefined,
      barBands: false,
      theme: defaultTheme,
    });
    const onBar = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: promoOnly,
      rawCategories: months,
      isDateDimension: true,
      granularity: "month",
      calendar: undefined,
      barBands: true,
      theme: defaultTheme,
    });
    expect(onLine[0]).toMatchObject({ kind: "line", startIdx: 1, endIdx: 1 });
    expect(onBar[0]).toMatchObject({ kind: "band", startIdx: 1, endIdx: 1 });
  });

  it("clamps partially overlapping periods, ignores out-of-range periods, and skips non-monotonic date axes", () => {
    const days: ScalarValue[] = ["2026-03-10", "2026-03-11", "2026-03-12", "2026-03-13"];
    const res = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: [
        { id: "p_before", name: "Before", from: "2026-02-01", to: "2026-03-09" },
        { id: "p_partial_left", name: "Overlap left", from: "2026-03-01", to: "2026-03-11" },
        { id: "p_after", name: "After", from: "2026-03-14", to: "2026-03-20" },
      ],
      rawCategories: days,
      isDateDimension: true,
      granularity: "day",
      calendar: undefined,
      barBands: false,
      theme: defaultTheme,
    });
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ period: { id: "p_partial_left" }, kind: "band", startIdx: 0, endIdx: 1 });

    // Non-monotonic (e.g. sorted by metric value) must not shade unrelated dates in between.
    const scrambled = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: [PERIODS[0]!],
      rawCategories: ["2026-03-10", "2026-01-05", "2026-03-15"],
      isDateDimension: true,
      granularity: "day",
      calendar: undefined,
      barBands: true,
      theme: defaultTheme,
    });
    expect(scrambled).toEqual([]);

    // Descending date order is still a valid time axis.
    const descending = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: [{ id: "p_sub", name: "Two days", from: "2026-03-11", to: "2026-03-12" }],
      rawCategories: ["2026-03-13", "2026-03-12", "2026-03-11", "2026-03-10"],
      isDateDimension: true,
      granularity: "day",
      calendar: undefined,
      barBands: true,
      theme: defaultTheme,
    });
    expect(descending[0]).toMatchObject({ kind: "band", startIdx: 1, endIdx: 2 });
  });
});

describe("time-series chart annotations integration", () => {
  const marchWeeks: ScalarValue[][] = [
    ["2026-03-02", 100],
    ["2026-03-09", 140],
    ["2026-03-16", 180],
    ["2026-03-23", 120],
    ["2026-03-30", 150],
  ];

  it("renders bands (markArea), single-day markers (markLine), and tooltips across line, area, bar, and combo", () => {
    for (const type of ["line", "area", "bar", "combo"] as const) {
      const rows = type === "combo" ? marchWeeks.map(([d, v]) => [d!, v!, Number(v) * 0.2]) : marchWeeks;
      const metrics = type === "combo" ? [revenueField, marginField] : [revenueField];
      const p = makeProps(type, { rows, metrics, granularity: "week", style: { periodAnnotations: "all" } });
      const option = opt(type === "bar" ? buildBarModel(p).option : type === "combo" ? buildComboModel(p).option : buildLineModel(p).option);
      const targetSeries = option.series[0];

      expect(targetSeries.markArea.silent).toBe(true);
      expect(targetSeries.markArea.data).toHaveLength(1);
      expect(targetSeries.markArea.data[0][0]).toMatchObject({ xAxis: 0, name: "Promo season" });
      expect(targetSeries.markArea.data[0][1]).toMatchObject({ xAxis: 2 });

      expect(targetSeries.markLine.silent).toBe(true);
      expect(targetSeries.markLine.data).toHaveLength(1);
      expect(targetSeries.markLine.data[0]).toMatchObject({ xAxis: 3, name: "Launch day" });

      // Grid top reserves room for the annotation label strip.
      expect(option.grid.top).toBeGreaterThan(16);

      // Tooltip includes matching period on touched buckets and omits it on untouched buckets.
      const tipPromo = option.tooltip.formatter([{ dataIndex: 1, seriesIndex: 0, seriesName: "Revenue", value: 140, color: "#2563eb" }]);
      expect(tipPromo).toContain("Promo season");
      expect(tipPromo).toContain(formatPeriodDates("2026-03-05", "2026-03-18"));

      const tipLaunch = option.tooltip.formatter([{ dataIndex: 3, seriesIndex: 0, seriesName: "Revenue", value: 120, color: "#2563eb" }]);
      expect(tipLaunch).toContain("Launch day");

      const tipNone = option.tooltip.formatter([{ dataIndex: 4, seriesIndex: 0, seriesName: "Revenue", value: 150, color: "#2563eb" }]);
      expect(tipNone).not.toContain("Promo season");
      expect(tipNone).not.toContain("Launch day");
    }
  });

  it("respects none, all, and chosen period subsets", () => {
    const noneOpt = opt(buildLineModel(makeProps("line", { rows: marchWeeks, granularity: "week", style: {} })).option);
    expect(noneOpt.series[0].markArea).toBeUndefined();
    expect(noneOpt.series[0].markLine).toBeUndefined();

    const chosenOpt = opt(
      buildLineModel(makeProps("line", { rows: marchWeeks, granularity: "week", style: { periodAnnotations: ["p_launch"] } })).option,
    );
    expect(chosenOpt.series[0].markArea).toBeUndefined();
    expect(chosenOpt.series[0].markLine.data).toHaveLength(1);
    expect(chosenOpt.series[0].markLine.data[0].name).toBe("Launch day");

    const emptyChosenOpt = opt(
      buildLineModel(makeProps("line", { rows: marchWeeks, granularity: "week", style: { periodAnnotations: [] } })).option,
    );
    expect(emptyChosenOpt.series[0].markArea).toBeUndefined();
    expect(emptyChosenOpt.series[0].markLine).toBeUndefined();
  });

  it("does not shade faded comparison series or match previous-year periods", () => {
    const p = makeProps("line", {
      rows: marchWeeks,
      granularity: "week",
      style: { periodAnnotations: "all" },
      comparison: {
        columns: ["d0", "m0"],
        rows: [
          ["2025-03-03", 90],
          ["2025-03-10", 110],
          ["2025-03-17", 130],
          ["2025-03-24", 100],
          ["2025-03-31", 120],
        ],
      },
      comparisonStatus: { state: "on", offset: { months: -12 }, dateFieldId: "dt" },
    });
    const option = opt(buildLineModel(p).option);
    expect(option.series).toHaveLength(2);
    // Current series carries current-year annotations only (p_past from 2025 is excluded).
    expect(option.series[0].markArea.data).toHaveLength(1);
    expect(option.series[0].markArea.data[0][0].name).toBe("Promo season");
    // Comparison series never receives markArea or markLine.
    expect(option.series[1].markArea).toBeUndefined();
    expect(option.series[1].markLine).toBeUndefined();
  });

  it("supports horizontal bar charts via a hidden inverted value yAxis with right-strip labels", () => {
    const p = makeProps("bar", {
      rows: marchWeeks,
      granularity: "week",
      style: { horizontal: true, periodAnnotations: "all" },
    });
    const option = opt(buildBarModel(p).option);
    const annSeries = option.series.find((s: AnyOption) => s.id === "period-annotations");
    expect(annSeries).toBeDefined();
    expect(annSeries.yAxisIndex).toBe(1);
    expect(annSeries.markArea.data[0][0]).toMatchObject({ yAxis: 0, label: { position: "right" } });
    expect(annSeries.markArea.data[0][1]).toMatchObject({ yAxis: 3 });
    expect(annSeries.markLine.data[0]).toMatchObject({ yAxis: 3.5, label: { position: "end" } });
    expect(option.yAxis[1]).toMatchObject({ type: "value", show: false, inverse: true, min: 0, max: 5 });
    // Horizontal labels sit in a dedicated right strip, leaving grid.top untouched and expanding grid.right.
    expect(option.grid.top).toBe(16);
    expect(option.grid.right).toBeGreaterThan(24);
  });

  it("prefers the bar series on combo charts even when series 0 is a line", () => {
    const rows = marchWeeks.map(([d, v]) => [d!, v!, Number(v) * 0.2]);
    const p = makeProps("combo", {
      rows,
      metrics: [revenueField, marginField],
      granularity: "week",
      style: {
        periodAnnotations: "all",
        comboSeries: [{ type: "line" }, { type: "bar", axis: "right" }],
      },
    });
    const option = opt(buildComboModel(p).option);
    expect(option.series[0].type).toBe("line");
    expect(option.series[1].type).toBe("bar");
    expect(option.series[0].markArea).toBeUndefined();
    expect(option.series[1].markArea.data).toHaveLength(1);
  });

  it("coexists with horizontal reference lines and avoids colliding with top legend or data labels", () => {
    const withLabels = opt(
      buildBarModel(
        makeProps("bar", {
          rows: marchWeeks,
          granularity: "week",
          style: {
            showLegend: true,
            showLabels: true,
            periodAnnotations: "all",
            referenceLines: [{ kind: "constant", value: 150, label: "Target" }],
          },
        }),
      ).option,
    );
    // Both the reference line (yAxis: 150) and the single-day marker (xAxis: 3) sit in markLine.data.
    expect(withLabels.series[0].markLine.data).toHaveLength(2);
    expect(withLabels.series[0].markLine.data[0]).toMatchObject({ yAxis: 150 });
    expect(withLabels.series[0].markLine.data[1]).toMatchObject({ xAxis: 3, name: "Launch day" });
    // Top legend (36) + data-label clearance (28) = 64.
    expect(withLabels.grid.top).toBe(64);
    expect(withLabels.series[0].markArea.data[0][0].label.distance).toBe(14);
  });

  it("hides overlapping canvas labels while keeping all periods in the hover tooltip", () => {
    const overlapping: NamedPeriod[] = [
      { id: "p1", name: "Very long spring campaign", from: "2026-03-09", to: "2026-03-16" },
      { id: "p2", name: "Another overlapping promo", from: "2026-03-09", to: "2026-03-16" },
    ];
    const option = opt(
      buildLineModel(
        makeProps("line", {
          rows: marchWeeks,
          granularity: "week",
          namedPeriods: overlapping,
          style: { periodAnnotations: "all" },
          width: 320,
        }),
      ).option,
    );
    expect(option.series[0].markArea.data).toHaveLength(2);
    expect(option.series[0].markArea.data[0][0].label.show).toBe(true);
    expect(option.series[0].markArea.data[1][0].label.show).toBe(false);

    const tip = option.tooltip.formatter([{ dataIndex: 1, seriesIndex: 0, seriesName: "Revenue", value: 140, color: "#2563eb" }]);
    expect(tip).toContain("Very long spring campaign");
    expect(tip).toContain("Another overlapping promo");
  });

  it("re-aligns on drill-down and hides when drilled onto a non-date dimension", () => {
    const monthOpt = opt(
      buildLineModel(
        makeProps("line", {
          rows: [
            ["2026-02-01", 100],
            ["2026-03-01", 200],
            ["2026-04-01", 150],
          ],
          granularity: "month",
          style: { periodAnnotations: ["p_promo"] },
        }),
      ).option,
    );
    // At month granularity on a line chart, Mar 5..18 fits in one bucket -> line marker at index 1.
    expect(monthOpt.series[0].markLine.data[0]).toMatchObject({ xAxis: 1, name: "Promo season" });

    // Drilled to week granularity -> expands to a band across weeks 0..2.
    const weekOpt = opt(
      buildLineModel(makeProps("line", { rows: marchWeeks, granularity: "week", style: { periodAnnotations: ["p_promo"] } })).option,
    );
    expect(weekOpt.series[0].markArea.data[0][0]).toMatchObject({ xAxis: 0, name: "Promo season" });
    expect(weekOpt.series[0].markArea.data[0][1]).toMatchObject({ xAxis: 2 });

    // Drilled to a non-date dimension -> annotations hide cleanly.
    const catOpt = opt(
      buildBarModel(
        makeProps("bar", {
          rows: [
            ["North", 100],
            ["South", 200],
          ],
          dimensionField: categoryField,
          style: { periodAnnotations: "all" },
        }),
      ).option,
    );
    expect(catOpt.series[0].markArea).toBeUndefined();
    expect(catOpt.series[0].markLine).toBeUndefined();
  });

  it("is purely presentational: toggling periodAnnotations does not change live query projection", () => {
    const baseWidget = makeProps("line", { rows: marchWeeks, style: {} }).widget;
    const annotatedWidget = makeProps("line", { rows: marchWeeks, style: { periodAnnotations: "all" } }).widget;
    expect(projectWidgetForQuery(annotatedWidget)).toEqual(projectWidgetForQuery(baseWidget));
  });
});
