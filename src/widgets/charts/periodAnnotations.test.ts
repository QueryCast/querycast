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
import { buildBarModel, buildLineModel, type CartesianChartType, type CartesianModelProps } from "./options";
import * as echarts from "echarts";
import { fitPeriodLabels, formatPeriodDates, resolvePeriodAnnotations } from "./periodAnnotations";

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
const annotationSeries = (o: AnyOption) => (o.series as AnyOption[]).find((s) => s.id === "period-annotations");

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
      slotBands: false,
      theme: defaultTheme,
    });
    expect(mon.map((a) => ({ id: a.period.id, kind: a.kind, startIdx: a.startIdx, endIdx: a.endIdx }))).toEqual([
      { id: "p_promo", kind: "band", startIdx: 0, endIdx: 2 },
      { id: "p_launch", kind: "line", startIdx: 3, endIdx: 3 },
    ]);

    // Sunday-start week starting 2026-03-01 covers Mar 1..7; Mar 8 falls in week index 1 (Mar 8..14),
    // whereas under Monday-start weeks Mar 8 is still inside week index 0 (Mar 2..8).
    const sundayEvent: NamedPeriod[] = [{ id: "p_sun", name: "Sunday event", from: "2026-03-08", to: "2026-03-08" }];
    const onMonday = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: sundayEvent,
      rawCategories: ["2026-03-02", "2026-03-09"],
      isDateDimension: true,
      granularity: "week",
      calendar: { weekStart: "monday" },
      slotBands: false,
      theme: defaultTheme,
    });
    const onSunday = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: sundayEvent,
      rawCategories: ["2026-03-01", "2026-03-08"],
      isDateDimension: true,
      granularity: "week",
      calendar: { weekStart: "sunday" },
      slotBands: false,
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
      slotBands: false,
      theme: defaultTheme,
    });
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ kind: "band", startIdx: 2, endIdx: 3 });
  });

  it("falls back to a marker line on point axes when a multi-day period fits in one bucket, but keeps a band on slot axes", () => {
    const months: ScalarValue[] = ["2026-02-01", "2026-03-01", "2026-04-01"];
    const promoOnly = [PERIODS[0]!];
    const onPointAxis = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: promoOnly,
      rawCategories: months,
      isDateDimension: true,
      granularity: "month",
      calendar: undefined,
      slotBands: false,
      theme: defaultTheme,
    });
    const onSlotAxis = resolvePeriodAnnotations({
      setting: "all",
      namedPeriods: promoOnly,
      rawCategories: months,
      isDateDimension: true,
      granularity: "month",
      calendar: undefined,
      slotBands: true,
      theme: defaultTheme,
    });
    expect(onPointAxis[0]).toMatchObject({ kind: "line", startIdx: 1, endIdx: 1 });
    expect(onSlotAxis[0]).toMatchObject({ kind: "band", startIdx: 1, endIdx: 1 });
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
      slotBands: false,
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
      slotBands: true,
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
      slotBands: true,
      theme: defaultTheme,
    });
    expect(descending[0]).toMatchObject({ kind: "band", startIdx: 1, endIdx: 2 });

    // A blank date between dated ones (sorted by a metric) would otherwise sit inside a band.
    const withBlank = (rawCategories: ScalarValue[]) =>
      resolvePeriodAnnotations({
        setting: "all",
        namedPeriods: [PERIODS[0]!],
        rawCategories,
        isDateDimension: true,
        granularity: "day",
        calendar: undefined,
        slotBands: true,
        theme: defaultTheme,
      });
    expect(withBlank(["2026-03-05", null, "2026-03-18", "2026-03-25"])).toEqual([]);
    expect(withBlank(["2026-03-05", "2026-03-18", "2026-03-25", null])[0]).toMatchObject({ startIdx: 0, endIdx: 1 });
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

  it("draws annotations on a nameless helper series with its own hidden axis, independent of the legend", () => {
    const rows = marchWeeks.map(([d, v]) => [d!, v!, Number(v) * 0.2]);
    const metrics = [revenueField, marginField];
    const p = makeProps("line", { rows, metrics, granularity: "week", style: { showLegend: true, periodAnnotations: "all" } });
    const option = opt(buildLineModel(p).option);
    const helper = annotationSeries(option);

    expect(helper).toBeDefined();
    expect(helper!.name).toBeUndefined();
    expect(helper!.xAxisIndex).toBe(1);
    expect(option.xAxis[1]).toMatchObject({ type: "value", show: false, min: 0, max: 4, axisPointer: { show: false } });
    expect(option.series[0].markArea).toBeUndefined();
    expect(option.series[0].markLine).toBeUndefined();
    expect(option.legend.data).toEqual(["Revenue", "Margin"]);

    expect(helper!.markArea.data[0][0]).toMatchObject({ xAxis: 0, name: "Promo season" });
    expect(helper!.markArea.data[0][1]).toMatchObject({ xAxis: 2 });
    expect(helper!.markLine.data[0]).toMatchObject({ xAxis: 3, name: "Launch day" });
    expect(helper!.markLine.data[0].label.formatter()).toBe("Launch day");

    const tip = (dataIndex: number) =>
      option.tooltip.formatter([{ dataIndex, seriesIndex: 0, seriesName: "Revenue", value: 1, color: "#2563eb" }]);
    expect(tip(1)).toContain(formatPeriodDates("2026-03-05", "2026-03-18"));
    expect(tip(3)).toContain("Launch day");
    expect(tip(4)).not.toContain("Promo season");
  });

  it("aligns bands and markers to bar slot edges", () => {
    const option = opt(buildBarModel(makeProps("bar", { rows: marchWeeks, granularity: "week", style: { periodAnnotations: "all" } })).option);
    const helper = annotationSeries(option);
    expect(option.xAxis[1]).toMatchObject({ min: 0, max: 5 });
    expect(helper!.markArea.data[0][1]).toMatchObject({ xAxis: 3 });
    expect(helper!.markLine.data[0]).toMatchObject({ xAxis: 3.5 });
  });

  it("respects none, all, and chosen period subsets", () => {
    const noneOpt = opt(buildLineModel(makeProps("line", { rows: marchWeeks, granularity: "week", style: {} })).option);
    expect(annotationSeries(noneOpt)).toBeUndefined();

    const chosenOpt = opt(
      buildLineModel(makeProps("line", { rows: marchWeeks, granularity: "week", style: { periodAnnotations: ["p_launch"] } })).option,
    );
    const chosenHelper = annotationSeries(chosenOpt);
    expect(chosenHelper?.markArea).toBeUndefined();
    expect(chosenHelper?.markLine.data).toHaveLength(1);
    expect(chosenHelper?.markLine.data[0].name).toBe("Launch day");

    const emptyChosenOpt = opt(
      buildLineModel(makeProps("line", { rows: marchWeeks, granularity: "week", style: { periodAnnotations: [] } })).option,
    );
    expect(annotationSeries(emptyChosenOpt)).toBeUndefined();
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
    const helper = annotationSeries(option);
    // Only current-year periods appear (p_past from 2025 is excluded).
    expect(helper?.markArea.data).toHaveLength(1);
    expect(helper?.markArea.data[0][0].name).toBe("Promo season");
    // Comparison series never receives markArea or markLine.
    expect(option.series[1].markArea).toBeUndefined();
    expect(option.series[1].markLine).toBeUndefined();
  });

  it("supports horizontal bar charts via a hidden inverted value yAxis", () => {
    const p = makeProps("bar", {
      rows: marchWeeks,
      granularity: "week",
      style: { horizontal: true, periodAnnotations: "all" },
    });
    const option = opt(buildBarModel(p).option);
    const helper = annotationSeries(option);
    expect(helper).toBeDefined();
    expect(helper!.yAxisIndex).toBe(1);
    // Paired with the helper axis, the real value axis would otherwise add the bar nearest by value to the tooltip.
    expect(option.xAxis[0]).toMatchObject({ type: "value", axisPointer: { show: false } });
    expect(helper!.markArea.data[0][0]).toMatchObject({ yAxis: 0, label: { position: "right" } });
    expect(helper!.markArea.data[0][1]).toMatchObject({ yAxis: 3 });
    expect(helper!.markLine.data[0]).toMatchObject({ yAxis: 3.5, label: { position: "end" } });
    expect(option.yAxis[1]).toMatchObject({ type: "value", show: false, inverse: true, min: 0, max: 5 });
  });

  it("hides canvas labels and gives their strip back when ECharts' layout leaves less than 80px of plot", () => {
    const plotHeight = (style: WidgetStyle, height: number, fit: boolean) => {
      const option = buildBarModel(makeProps("bar", { rows: marchWeeks, granularity: "week", style, width: 320, height })).option;
      const chart = echarts.init(null, null, { renderer: "svg", ssr: true, width: 320, height });
      chart.setOption(option);
      const fitted = fit && fitPeriodLabels(chart, option);
      // The same hidden 0..1 axis fitPeriodLabels reads.
      const size = chart.convertToPixel({ yAxisIndex: 1 }, 0) - chart.convertToPixel({ yAxisIndex: 1 }, 1);
      const helper = (chart.getOption() as AnyOption).series.find((s: AnyOption) => s.id === "period-annotations");
      chart.dispose();
      return { fitted, size, helper };
    };
    const style: WidgetStyle = { showLegend: true, periodAnnotations: "all" };

    const squeezed = plotHeight(style, 180, false);
    const small = plotHeight(style, 180, true);
    expect(squeezed.size).toBeLessThan(80);
    expect(small.fitted).toBe(true);
    expect(small.size).toBeGreaterThan(squeezed.size);
    expect(small.helper.markArea.data[0][0].label.show).toBe(false);
    expect(small.helper.markLine.data[0].label.show).toBe(false);

    const large = plotHeight(style, 260, true);
    expect(large.fitted).toBe(false);
    expect(large.size).toBeGreaterThanOrEqual(80);
    expect(large.helper.markArea.data[0][0].label.show).toBe(true);
  });

  it("coexists with horizontal reference lines without merging into the data series markLine", () => {
    const option = opt(
      buildBarModel(
        makeProps("bar", {
          rows: marchWeeks,
          granularity: "week",
          style: {
            periodAnnotations: "all",
            referenceLines: [{ kind: "constant", value: 150, label: "Target" }],
          },
        }),
      ).option,
    );
    expect(option.series[0].markLine.data).toHaveLength(1);
    expect(option.series[0].markLine.data[0]).toMatchObject({ yAxis: 150 });
    expect(annotationSeries(option)?.markLine.data).toHaveLength(1);
    expect(annotationSeries(option)?.markLine.data[0]).toMatchObject({ xAxis: 3.5, name: "Launch day" });
  });

  it("adapts when granularity changes or dimension switches to a non-date field", () => {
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
    expect(annotationSeries(monthOpt)?.markLine.data[0]).toMatchObject({ xAxis: 1, name: "Promo season" });

    const weekOpt = opt(
      buildLineModel(makeProps("line", { rows: marchWeeks, granularity: "week", style: { periodAnnotations: ["p_promo"] } })).option,
    );
    expect(annotationSeries(weekOpt)?.markArea.data[0][0]).toMatchObject({ xAxis: 0, name: "Promo season" });
    expect(annotationSeries(weekOpt)?.markArea.data[0][1]).toMatchObject({ xAxis: 2 });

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
    expect(annotationSeries(catOpt)).toBeUndefined();
  });
});
