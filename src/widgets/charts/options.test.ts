import { describe, expect, it } from "vitest";
import { defaultTheme, themeById } from "../../document/themes";
import type { Field, DataWidget } from "../../document/types";
import type { ChartRendererProps } from "../types";
import {
  buildBarModel,
  buildBarOption,
  buildLineModel,
  buildLineOption,
  buildPieOption,
  computeBarCategoryAxisLayout,
  computePieLayout,
  pieShareText,
  DIMMED_OPACITY,
  MAX_PIE_SLICES,
  PIE_LEGEND_MAX_CHARS,
  preparePieSlices,
} from "./options";
import { fitScorecardDisplay } from "./ScorecardRenderer";
import {
  computeTableColumnLayout,
  computeTableRowHeight,
  type TableColumnSpec,
} from "./TableRenderer";

const catField: Field = {
  id: "region",
  sourceName: "region",
  name: "Region",
  type: "text",
  role: "dimension",
};

const cityField: Field = {
  id: "city",
  sourceName: "city",
  name: "City",
  type: "text",
  role: "dimension",
};

const dateField: Field = {
  id: "date",
  sourceName: "order_date",
  name: "Order Date",
  type: "date",
  role: "dimension",
};

const revField: Field = {
  id: "revenue",
  sourceName: "revenue",
  name: "Revenue",
  type: "number",
  role: "metric",
};

const profitField: Field = {
  id: "profit",
  sourceName: "profit",
  name: "Profit",
  type: "number",
  role: "metric",
};

function makeProps(overrides: Partial<ChartRendererProps> = {}): ChartRendererProps {
  const widget: DataWidget = {
    id: "w1",
    type: "bar",
    dataSourceId: "ds1",
    layout: { x: 0, y: 0, w: 6, h: 4 },
    query: {
      dimensions: [{ fieldId: "region" }],
      metrics: [
        { fieldId: "revenue", agg: "sum" },
        { fieldId: "profit", agg: "sum" },
      ],
      filters: [],
      sort: [],
    },
    style: { numberFormat: "currency" },
  };
  return {
    widget,
    result: {
      columns: ["d0", "m0", "m1"],
      rows: [
        ["North America", 120000, 34000],
        ["Europe", 95000, 28000],
        ["Asia Pacific", 78000, 21000],
      ],
    },
    dimensionFields: [catField],
    metricFields: [revField, profitField],
    metricLabels: ["Revenue", "Profit"],
    theme: defaultTheme,
    selectedValues: [],
    width: 480,
    height: 300,
    ...overrides,
  };
}

describe("cartesian chart model hit testing", () => {
  const variants = [
    { name: "grouped vertical bar", type: "bar", build: buildBarModel, style: { stacked: false }, axis: "xAxis", plotAxis: "x", stack: undefined },
    { name: "stacked horizontal bar", type: "bar", build: buildBarModel, style: { horizontal: true, stacked: true }, axis: "yAxis", plotAxis: "y", stack: "m0" },
    { name: "stacked line", type: "line", build: buildLineModel, style: { stacked: true }, axis: "xAxis", plotAxis: "x", stack: "m0" },
  ] satisfies Array<{
    name: string;
    type: "bar" | "line";
    build: typeof buildBarModel;
    style: DataWidget["style"];
    axis: "xAxis" | "yAxis";
    plotAxis: "x" | "y";
    stack: string | undefined;
  }>;

  it.each(variants)("$name maps each breakdown series and metric", ({ type, build, style, axis, plotAxis, stack }) => {
    const base = makeProps();
    const model = build({
      ...base,
      widget: {
        ...base.widget,
        type,
        style,
        query: { ...base.widget.query, dimensions: [{ fieldId: "region" }, { fieldId: "city" }] },
      },
      dimensionFields: [catField, cityField],
      result: {
        columns: ["m0", "d1", "d0", "m1", "other"],
        rows: [
          [5, "Berlin", "Europe", 1, false],
          [40, "Paris", "Europe", 2, false],
          [20, "Paris", "Asia", 3, false],
          [7, null, "Asia", 4, false],
          [80, null, "Asia", 5, true],
        ],
      },
      clickable: true,
      contextMenuEnabled: true,
    });

    expect(model.categoryAxis).toBe(plotAxis);
    expect(model.categoryCount).toBe(2);
    expect(model.option[axis]).toMatchObject({ data: ["Europe", "Asia"] });
    // A breakdown value with no row in a category is missing data: drawn as zero on bars, a break on lines (the defaults).
    const blank = type === "bar" ? 0 : null;
    expect(model.option.series).toMatchObject([
      { type, name: "Paris · Revenue", stack, data: [{ value: 40 }, { value: 20 }] },
      { type, name: "Paris · Profit", data: [{ value: 2 }, { value: 3 }] },
      { type, name: "(null) · Revenue", data: [{ value: blank }, { value: 7 }] },
      { type, name: "(null) · Profit", data: [{ value: blank }, { value: 4 }] },
      { type, name: "Berlin · Revenue", data: [{ value: 5 }, { value: blank }] },
      { type, name: "Berlin · Profit", data: [{ value: 1 }, { value: blank }] },
      { type, name: "Others · Revenue", data: [{ value: blank }, { value: 80 }] },
      { type, name: "Others · Profit", data: [{ value: blank }, { value: 5 }] },
    ]);
    expect(model.hitTest(0, 0)).toEqual({ category: "Europe", breakdown: "Paris" });
    expect(model.hitTest(1, 1)).toEqual({ category: "Asia", breakdown: "Paris" });
    expect(model.hitTest(1, 2)).toEqual({ category: "Asia", breakdown: null });
    expect(model.hitTest(0, 5)).toEqual({ category: "Europe", breakdown: "Berlin" });
    expect(model.hitTest(1, 7)).toEqual({ category: "Asia" });
    expect(model.hitTest(1)).toEqual({ category: "Asia" });
  });

  it.each(variants)("$name maps metric series without a breakdown", ({ type, build, style, axis, plotAxis }) => {
    const base = makeProps();
    const model = build({
      ...base,
      widget: { ...base.widget, type, style },
      clickable: true,
      contextMenuEnabled: true,
    });

    expect(model.categoryAxis).toBe(plotAxis);
    expect(model.categoryCount).toBe(3);
    expect(model.option[axis]).toMatchObject({ data: ["North America", "Europe", "Asia Pacific"] });
    expect(model.option.series).toMatchObject([
      { type, name: "Revenue", data: [{ value: 120000 }, { value: 95000 }, { value: 78000 }] },
      { type, name: "Profit", data: [{ value: 34000 }, { value: 28000 }, { value: 21000 }] },
    ]);
    expect(model.hitTest(1, 0)).toEqual({ category: "Europe" });
    expect(model.hitTest(1, 1)).toEqual({ category: "Europe" });
    expect(model.hitTest(2)).toEqual({ category: "Asia Pacific" });
    expect(model.hitTest(-1, 0)).toBeNull();
    expect(model.hitTest(3, 0)).toBeNull();
  });
});

describe("buildBarOption with a breakdown", () => {
  const breakdownProps = (style: Partial<DataWidget["style"]> = {}, metrics = 1): ChartRendererProps => {
    const base = makeProps();
    const widget: DataWidget = {
      ...base.widget,
      query: {
        ...base.widget.query,
        dimensions: [{ fieldId: "region" }, { fieldId: "city" }],
        metrics: ([{ fieldId: "revenue", agg: "sum" }, { fieldId: "profit", agg: "sum" }] as const).slice(0, metrics).map((m) => ({ ...m })),
        breakdownOthers: true,
      },
      style: { numberFormat: "currency", ...style },
    };
    return {
      ...base,
      widget,
      dimensionFields: [catField, cityField],
      metricFields: [revField, profitField].slice(0, metrics),
      metricLabels: ["Revenue", "Profit"].slice(0, metrics),
      result: {
        columns: ["d0", "d1", "m0", "m1", "other"].filter((c) => c !== "m1" || metrics > 1),
        rows: [
          ["Europe", "Paris", 60, ...(metrics > 1 ? [6] : []), false],
          ["Europe", "Berlin", 40, ...(metrics > 1 ? [4] : []), false],
          ["Asia", "Paris", 30, ...(metrics > 1 ? [3] : []), false],
          ["Asia", null, 5, ...(metrics > 1 ? [1] : []), true],
        ],
      },
    };
  };
  type Bar = { name: string; stack?: string; data: Array<{ value: number | null }> };
  const barSeries = (props: ChartRendererProps) => buildBarOption(props).series as Bar[];

  it("leaves breakdown values with no value in the category out of the tooltip, keeping zeros", () => {
    for (const build of [buildBarOption, buildLineOption]) {
      const tooltip = build(breakdownProps()).tooltip as { formatter: (p: unknown) => string };
      const html = tooltip.formatter([
        { dataIndex: 1, seriesIndex: 0, seriesName: "Paris", value: 0, color: "#111111" },
        { dataIndex: 1, seriesIndex: 1, seriesName: "Berlin", value: null, color: "#222222" },
        { dataIndex: 1, seriesIndex: 2, seriesName: "Others", value: 5, color: "#333333" },
      ]);
      expect(html).toContain("Asia");
      expect(html).toContain("Paris");
      expect(html).toContain("Others");
      expect(html).not.toContain("Berlin");
    }
  });

  it("draws one series per breakdown value over the categories", () => {
    const series = barSeries(breakdownProps());
    expect(series.map((s) => s.name)).toEqual(["Paris", "Berlin", "Others"]);
    expect(series[0]!.data.map((d) => d.value)).toEqual([60, 30]);
    // Missing combinations are drawn as zero, the bar default.
    expect(series[1]!.data.map((d) => d.value)).toEqual([40, 0]);
    expect(series[2]!.data.map((d) => d.value)).toEqual([0, 5]);
    const axis = buildBarOption(breakdownProps()).xAxis as { data: string[] };
    expect(axis.data).toEqual(["Europe", "Asia"]);
  });

  it("stacks the breakdown values by default and groups them when Stacked is switched off", () => {
    expect(barSeries(breakdownProps()).every((s) => s.stack === "m0")).toBe(true);
    expect(barSeries(breakdownProps({ stacked: true })).every((s) => s.stack === "m0")).toBe(true);
    expect(barSeries(breakdownProps({ stacked: false })).every((s) => s.stack === undefined)).toBe(true);
  });

  it("stacks per metric and groups across metrics by default", () => {
    expect(barSeries(breakdownProps({}, 2)).map((s) => s.stack)).toEqual(["m0", "m1", "m0", "m1", "m0", "m1"]);
  });

  it("does not stack several metrics without a breakdown unless Stacked is on", () => {
    const base = makeProps();
    const two: ChartRendererProps = {
      ...base,
      widget: {
        ...base.widget,
        query: { ...base.widget.query, metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "profit", agg: "sum" }] },
      },
    };
    const stacks = (props: ChartRendererProps) => (buildBarOption(props).series as Array<{ stack?: string }>).map((s) => s.stack);
    expect(stacks(two).every((s) => s === undefined)).toBe(true);
    expect(stacks({ ...two, widget: { ...two.widget, style: { ...two.widget.style, stacked: true } } }).every((s) => s === "total")).toBe(true);
  });

  it("colours by breakdown value and stacks per metric when there are several metrics", () => {
    const series = barSeries(breakdownProps({ stacked: true }, 2));
    expect(series.map((s) => s.name)).toEqual(["Paris · Revenue", "Paris · Profit", "Berlin · Revenue", "Berlin · Profit", "Others · Revenue", "Others · Profit"]);
    expect(series.map((s) => s.stack)).toEqual(["m0", "m1", "m0", "m1", "m0", "m1"]);
  });

  it("selects the category whose segment was clicked", () => {
    const props = { ...breakdownProps(), selectedValues: ["Asia"] };
    const series = buildBarOption(props).series as Array<{ data: Array<{ itemStyle: { opacity: number } }> }>;
    expect(series[0]!.data.map((d) => d.itemStyle.opacity)).toEqual([DIMMED_OPACITY, 1]);
  });
});

describe("buildBarOption", () => {
  it("creates one series per metric with theme palette colors", () => {
    const props = makeProps();
    const opt = buildBarOption(props);
    const series = opt.series as Array<{ name: string; type: string; data: unknown[] }>;

    expect(series).toHaveLength(2);
    expect(series[0]!.name).toBe("Revenue");
    expect(series[1]!.name).toBe("Profit");
    expect(series[0]!.data).toHaveLength(3);
  });

  it("dims unselected bars and keeps selected bars at full opacity", () => {
    const props = makeProps({ selectedValues: ["Europe"] });
    const opt = buildBarOption(props);
    const series = opt.series as Array<{
      data: Array<{ value: number; itemStyle: { opacity: number } }>;
    }>;

    expect(series[0]!.data[0]!.itemStyle.opacity).toBe(DIMMED_OPACITY);
    expect(series[0]!.data[1]!.itemStyle.opacity).toBe(1);
    expect(series[0]!.data[2]!.itemStyle.opacity).toBe(DIMMED_OPACITY);
  });

  it("swaps category and value axes when style.horizontal is true", () => {
    const vertical = buildBarOption(makeProps());
    expect((vertical.xAxis as { type: string }).type).toBe("category");
    expect((vertical.yAxis as { type: string }).type).toBe("value");

    const props = makeProps();
    props.widget = { ...props.widget, style: { ...props.widget.style, horizontal: true } };
    const horizontal = buildBarOption(props);
    expect((horizontal.xAxis as { type: string }).type).toBe("value");
    expect((horizontal.yAxis as { type: string; inverse: boolean }).type).toBe("category");
    expect((horizontal.yAxis as { inverse: boolean }).inverse).toBe(true);
  });

  it("formats value axis ticks and tooltips via formatting hooks", () => {
    const props = makeProps();
    const opt = buildBarOption(props);
    const yAxis = opt.yAxis as { axisLabel: { formatter: (v: number) => string } };
    expect(yAxis.axisLabel.formatter(120000)).toBe("$120K");

    const tooltip = opt.tooltip as { formatter: (p: unknown) => string };
    const html = tooltip.formatter([
      { dataIndex: 0, seriesIndex: 0, seriesName: "Revenue", value: 120000, color: "#2563eb" },
    ]);
    expect(html).toContain("North America");
    expect(html).toContain("$120,000.00");
  });

  it("shows a NULL metric blank in the tooltip rather than (null)", () => {
    const opt = buildBarOption(makeProps());
    const html = (opt.tooltip as { formatter: (p: unknown) => string }).formatter([
      { dataIndex: 0, seriesIndex: 0, seriesName: "Revenue", value: null, color: "#2563eb" },
    ]);
    expect(html).toContain("North America");
    expect(html).not.toContain("(null)");
  });

  it("applies stacked mode and style.color override", () => {
    const props = makeProps();
    props.widget = {
      ...props.widget,
      style: { stacked: true, color: "#ff0055" },
    };
    const opt = buildBarOption(props);
    const series = opt.series as Array<{
      stack?: string;
      data: Array<{ itemStyle: { color: string } }>;
    }>;
    expect(series[0]!.stack).toBe("total");
    expect(series[1]!.stack).toBe("total");
    expect(series[0]!.data[0]!.itemStyle.color).toBe("#ff0055");
  });

  it("keeps full untruncated category labels in tooltips even when axis labels truncate or wrap", () => {
    const longCat = "Enterprise Cloud Infrastructure & Managed Hosting";
    const verticalProps = makeProps({
      width: 300,
      height: 240,
      result: {
        columns: ["d0", "m0"],
        rows: [
          ["Office", 100],
          ["Home", 90],
          ["Outdoor", 80],
          [longCat, 70],
        ],
      },
      metricFields: [revField],
      metricLabels: ["Revenue"],
    });
    verticalProps.widget = {
      ...verticalProps.widget,
      query: { ...verticalProps.widget.query, metrics: [{ fieldId: "revenue", agg: "sum" }] },
    };

    const vertOpt = buildBarOption(verticalProps);
    const vertAxis = vertOpt.xAxis as { axisLabel: { formatter: (v: string) => string } };
    expect(vertAxis.axisLabel.formatter(longCat)).not.toBe(longCat);
    const vertTooltip = vertOpt.tooltip as { formatter: (p: unknown) => string };
    const vertHtml = vertTooltip.formatter([
      { dataIndex: 3, seriesIndex: 0, seriesName: "Revenue", value: 70, color: "#2563eb" },
    ]);
    expect(vertHtml).toContain("Enterprise Cloud Infrastructure &amp; Managed Hosting");

    const horizProps = {
      ...verticalProps,
      widget: { ...verticalProps.widget, style: { ...verticalProps.widget.style, horizontal: true } },
    };
    const horizOpt = buildBarOption(horizProps);
    const horizAxis = horizOpt.yAxis as { axisLabel: { formatter: (v: string) => string } };
    const formattedHoriz = horizAxis.axisLabel.formatter(longCat);
    expect(formattedHoriz.endsWith("…")).toBe(true);
    expect(formattedHoriz).not.toContain("\n");
    const horizTooltip = horizOpt.tooltip as { formatter: (p: unknown) => string };
    const horizHtml = horizTooltip.formatter([
      { dataIndex: 3, seriesIndex: 0, seriesName: "Revenue", value: 70, color: "#2563eb" },
    ]);
    expect(horizHtml).toContain("Enterprise Cloud Infrastructure &amp; Managed Hosting");
  });
});

describe("computeBarCategoryAxisLayout", () => {
  const short4 = ["Office", "Home", "Outdoor", "Electronics"];

  it("keeps 4 short categories flat without truncation at 460px and 800px", () => {
    for (const width of [460, 800]) {
      const layout = computeBarCategoryAxisLayout({
        labels: short4,
        width,
        height: 240,
        horizontal: false,
        fontFamily: defaultTheme.fontFamily,
        yAxisLabelWidth: 34,
      });
      expect(layout.mode).toBe("flat");
      expect(layout.rotate).toBe(0);
      expect(layout.interval).toBe(0);
      expect(layout.overflow).toBe("none");
      for (const label of short4) {
        expect(layout.formatLabel(label)).toBe(label);
      }
    }
  });

  it("wraps multi-word labels onto 2 lines and truncates single long words flat", () => {
    const labels = ["Office", "Home", "Telecommunications", "Electronics & Accessories"];
    const layout = computeBarCategoryAxisLayout({
      labels,
      width: 460,
      height: 240,
      horizontal: false,
      fontFamily: defaultTheme.fontFamily,
      yAxisLabelWidth: 34,
    });
    expect(layout.mode).toBe("flat-wrap");
    expect(layout.rotate).toBe(0);
    expect(layout.interval).toBe(0);
    expect(layout.overflow).toBe("break");
    expect(layout.lineHeight).toBeGreaterThan(11);

    expect(layout.formatLabel("Office")).toBe("Office");
    const wrapped = layout.formatLabel("Electronics & Accessories");
    expect(wrapped.split("\n")).toHaveLength(2);
    expect(wrapped).not.toContain("…");
    const singleWord = layout.formatLabel("Telecommunications");
    expect(singleWord).not.toContain("\n");
    expect(singleWord.endsWith("…")).toBe(true);
    expect(singleWord.length).toBeGreaterThanOrEqual(8);
  });

  it("uses flat-truncate when only single long words overflow and >= 8 chars fit", () => {
    const labels = ["Office", "Home", "Outdoor", "Telecommunications"];
    const layout = computeBarCategoryAxisLayout({
      labels,
      width: 460,
      height: 240,
      horizontal: false,
      fontFamily: defaultTheme.fontFamily,
      yAxisLabelWidth: 34,
    });
    expect(layout.mode).toBe("flat-truncate");
    expect(layout.rotate).toBe(0);
    expect(layout.interval).toBe(0);
    expect(layout.overflow).toBe("truncate");
    const formatted = layout.formatLabel("Telecommunications");
    expect(formatted.endsWith("…")).toBe(true);
    expect(formatted.length).toBeGreaterThanOrEqual(8);
    expect(layout.formatLabel("Electronics")).toBe("Electronics");
  });

  it("rotates 45° with height-bounded truncation when 12 categories do not fit flat", () => {
    const labels12 = [
      "Electronics",
      "Furniture",
      "Appliances",
      "Clothing",
      "Footwear",
      "Accessories",
      "Sporting Goods",
      "Office Supplies",
      "Home Decor",
      "Garden Tools",
      "Automotive",
      "Pet Supplies",
    ];
    const layout460 = computeBarCategoryAxisLayout({
      labels: labels12,
      width: 460,
      height: 240,
      horizontal: false,
      fontFamily: defaultTheme.fontFamily,
      yAxisLabelWidth: 36,
    });
    expect(layout460.mode).toBe("rotate-45");
    expect(layout460.rotate).toBe(45);
    expect(layout460.interval).toBe(0);
    // Vertical height of rotated label + margin stays within 35% of chart height
    const projectedHeight = layout460.labelWidth * Math.SQRT1_2 + 11 * Math.SQRT1_2 + 10;
    expect(projectedHeight).toBeLessThanOrEqual(240 * 0.35 + 1);

    const veryLong = "Super Extraordinarily Long Category Name Beyond Height Budget";
    const truncated = layout460.formatLabel(veryLong);
    expect(truncated.endsWith("…")).toBe(true);
    expect(truncated.length).toBeLessThan(veryLong.length);

    const shorter = computeBarCategoryAxisLayout({
      labels: labels12,
      width: 460,
      height: 180,
      horizontal: false,
      fontFamily: defaultTheme.fontFamily,
      yAxisLabelWidth: 36,
    });
    expect(shorter.mode).toBe("rotate-45");
    expect(shorter.labelWidth).toBeLessThan(layout460.labelWidth);
  });

  it("thins dense 40-category labels via interval so rotated labels never overlap", () => {
    const labels40 = Array.from({ length: 40 }, (_, i) => `Category ${String(i + 1).padStart(2, "0")}`);
    const layout800 = computeBarCategoryAxisLayout({
      labels: labels40,
      width: 800,
      height: 240,
      horizontal: false,
      fontFamily: defaultTheme.fontFamily,
      yAxisLabelWidth: 36,
    });
    const layout460 = computeBarCategoryAxisLayout({
      labels: labels40,
      width: 460,
      height: 240,
      horizontal: false,
      fontFamily: defaultTheme.fontFamily,
      yAxisLabelWidth: 36,
    });
    const layout300 = computeBarCategoryAxisLayout({
      labels: labels40,
      width: 300,
      height: 240,
      horizontal: false,
      fontFamily: defaultTheme.fontFamily,
      yAxisLabelWidth: 36,
    });

    for (const layout of [layout800, layout460, layout300]) {
      expect(layout.mode).toBe("rotate-45");
      expect(layout.rotate).toBe(45);
      expect(layout.interval).toBeGreaterThan(0);
      // Effective horizontal pitch between shown labels gives >= 16px perpendicular spacing at 45°
      const shownPitch = (layout.interval + 1) * layout.bandWidth;
      expect(shownPitch * Math.SQRT1_2).toBeGreaterThanOrEqual(15.9);
    }
    expect(layout300.interval).toBeGreaterThan(layout460.interval);
    expect(layout460.interval).toBeGreaterThan(layout800.interval);
  });

  it("Horizontal bars: allocates ~35% width budget, truncates with ellipsis, and never wraps", () => {
    const longLabels = [
      "Enterprise Cloud Infrastructure & Managed Hosting",
      "Global Supply Chain Analytics & Forecasting",
      "Short",
      "Line1\nLine2 With Newline",
    ];
    const narrowEllipsized: boolean[] = [];
    for (const width of [300, 460, 800]) {
      const layout = computeBarCategoryAxisLayout({
        labels: longLabels,
        width,
        height: 240,
        horizontal: true,
        fontFamily: defaultTheme.fontFamily,
      });
      expect(layout.mode).toBe("horizontal-truncate");
      expect(layout.rotate).toBe(0);
      expect(layout.overflow).toBe("truncate");
      expect(layout.labelWidth).toBe(Math.floor(width * 0.35));
      expect(layout.formatLabel("Short")).toBe("Short");
      const formattedLong = layout.formatLabel(longLabels[0]!);
      expect(formattedLong).not.toContain("\n");
      if (width <= 460) narrowEllipsized.push(formattedLong.endsWith("…"));
      // Newlines in raw labels are collapsed so horizontal y-axis labels never wrap
      expect(layout.formatLabel(longLabels[3]!)).not.toContain("\n");
    }
    expect(narrowEllipsized).toEqual([true, true]);
  });

  it("handles empty and single-category edge cases safely", () => {
    const empty = computeBarCategoryAxisLayout({
      labels: [],
      width: 460,
      height: 240,
      horizontal: false,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(empty.mode).toBe("flat");
    expect(empty.rotate).toBe(0);
    expect(empty.interval).toBe(0);

    const single = computeBarCategoryAxisLayout({
      labels: ["Electronics"],
      width: 300,
      height: 240,
      horizontal: false,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(single.mode).toBe("flat");
    expect(single.rotate).toBe(0);
    expect(single.formatLabel("Electronics")).toBe("Electronics");
  });
});

describe("buildLineOption", () => {
  it("formats date axis categories and supports smooth, area, and selection dimming", () => {
    const base = makeProps({
      dimensionFields: [dateField],
      result: {
        columns: ["d0", "m0"],
        rows: [
          ["2024-01-01", 100],
          ["2024-02-01", 150],
          ["2024-03-01", 130],
        ],
      },
      metricFields: [revField],
      metricLabels: ["Revenue"],
      selectedValues: ["2024-02-01"],
      theme: themeById("midnight"),
    });
    base.widget = {
      ...base.widget,
      type: "line",
      query: {
        dimensions: [{ fieldId: "date", granularity: "month" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [],
      },
      style: { smooth: true, area: true },
    };

    const opt = buildLineOption(base);
    const xAxis = opt.xAxis as { data: string[] };
    expect(xAxis.data).toEqual(["Jan '24", "Feb '24", "Mar '24"]);

    const series = opt.series as Array<{
      smooth: number | boolean;
      areaStyle?: unknown;
      showSymbol: boolean;
      data: Array<{ symbolSize: number; itemStyle: { opacity: number } }>;
    }>;
    expect(series).toHaveLength(1);
    expect(series[0]!.smooth).toBeTruthy();
    expect(series[0]!.areaStyle).toBeDefined();
    expect(series[0]!.showSymbol).toBe(true);
    expect(series[0]!.data[0]!.itemStyle.opacity).toBe(DIMMED_OPACITY);
    expect(series[0]!.data[1]!.itemStyle.opacity).toBe(1);
    expect(series[0]!.data[1]!.symbolSize).toBeGreaterThan(series[0]!.data[0]!.symbolSize);
  });

  it("hides symbols by default when there are many points and no selection", () => {
    const rows = Array.from({ length: 30 }, (_, i) => [
      `2024-01-${String(i + 1).padStart(2, "0")}`,
      100 + i * 5,
    ]);
    const props = makeProps({
      dimensionFields: [dateField],
      metricFields: [revField],
      metricLabels: ["Revenue"],
      result: { columns: ["d0", "m0"], rows },
    });
    props.widget = {
      ...props.widget,
      type: "line",
      query: {
        dimensions: [{ fieldId: "date", granularity: "day" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [],
      },
    };
    const opt = buildLineOption(props);
    const series = opt.series as Array<{ showSymbol: boolean }>;
    expect(series[0]!.showSymbol).toBe(false);
  });
});

describe("buildLineOption with a breakdown", () => {
  const lineBreakdown = (metrics = 1, style: Partial<DataWidget["style"]> = {}): ChartRendererProps => {
    const base = makeProps();
    const two = metrics > 1;
    const widget: DataWidget = {
      ...base.widget,
      type: "line",
      query: {
        dimensions: [{ fieldId: "region" }, { fieldId: "city" }],
        metrics: ([{ fieldId: "revenue", agg: "sum" }, { fieldId: "profit", agg: "sum" }] as const).slice(0, metrics).map((m) => ({ ...m })),
        filters: [],
        sort: [],
        breakdownOthers: true,
      },
      style: { numberFormat: "currency", ...style },
    };
    return {
      ...base,
      widget,
      dimensionFields: [catField, cityField],
      metricFields: [revField, profitField].slice(0, metrics),
      metricLabels: ["Revenue", "Profit"].slice(0, metrics),
      result: {
        columns: ["d0", "d1", "m0", ...(two ? ["m1"] : []), "other"],
        rows: [
          ["Jan", "Paris", 60, ...(two ? [6] : []), false],
          ["Jan", "Berlin", 40, ...(two ? [4] : []), false],
          ["Feb", "Paris", 30, ...(two ? [3] : []), false],
          ["Feb", null, 5, ...(two ? [1] : []), true],
        ],
      },
    };
  };
  type Line = { name: string; stack?: string; lineStyle: { color: string; type?: unknown }; data: Array<{ value: number | null; itemStyle: { opacity: number } }> };
  const lines = (props: ChartRendererProps) => buildLineOption(props).series as unknown as Line[];

  it("draws one line per breakdown value over the categories", () => {
    const opt = buildLineOption(lineBreakdown());
    const series = lines(lineBreakdown());
    expect(series.map((s) => s.name)).toEqual(["Paris", "Berlin", "Others"]);
    expect(series[0]!.data.map((d) => d.value)).toEqual([60, 30]);
    expect(series[1]!.data.map((d) => d.value)).toEqual([40, null]);
    expect(series[2]!.data.map((d) => d.value)).toEqual([null, 5]);
    expect((opt.xAxis as { data: string[] }).data).toEqual(["Jan", "Feb"]);
    expect(new Set(series.map((s) => s.lineStyle.color)).size).toBe(3);
  });

  it("colours by breakdown value and dashes per metric with several metrics", () => {
    const series = lines(lineBreakdown(2));
    expect(series.map((s) => s.name)).toEqual([
      "Paris · Revenue", "Paris · Profit", "Berlin · Revenue", "Berlin · Profit", "Others · Revenue", "Others · Profit",
    ]);
    expect(series[0]!.lineStyle.color).toBe(series[1]!.lineStyle.color);
    expect(series[0]!.lineStyle.color).not.toBe(series[2]!.lineStyle.color);
    expect(series[0]!.lineStyle.type).toBe("solid");
    expect(series[1]!.lineStyle.type).not.toBe("solid");
    expect(series[1]!.lineStyle.type).toEqual(series[3]!.lineStyle.type);
  });

  it("keeps the colour of a breakdown value the same as in a bar chart", () => {
    const bar = buildBarOption({ ...lineBreakdown(), widget: { ...lineBreakdown().widget, type: "bar" } }).series as Array<{ name: string; data: Array<{ itemStyle: { color: string } }> }>;
    const line = lines(lineBreakdown());
    expect(line.map((s) => s.lineStyle.color)).toEqual(bar.map((s) => s.data[0]!.itemStyle.color));
  });

  it("stacks per metric only when Stacked is on", () => {
    expect(lines(lineBreakdown(2, { stacked: true })).map((s) => s.stack)).toEqual(["m0", "m1", "m0", "m1", "m0", "m1"]);
    expect(lines(lineBreakdown(2)).every((s) => s.stack === undefined)).toBe(true);
  });

  it("dims the points of unselected categories", () => {
    const series = lines({ ...lineBreakdown(), selectedValues: ["Feb"] });
    expect(series[0]!.data.map((d) => d.itemStyle.opacity)).toEqual([DIMMED_OPACITY, 1]);
  });

  it("still colours by metric without a breakdown", () => {
    const props = makeProps();
    props.widget = { ...props.widget, type: "line" };
    const series = lines(props);
    expect(series.map((s) => s.name)).toEqual(["Revenue", "Profit"]);
    expect(series[0]!.lineStyle.color).not.toBe(series[1]!.lineStyle.color);
    expect(series[1]!.lineStyle.type).toBeUndefined();
  });
});

describe("buildPieOption & preparePieSlices", () => {
  it("aggregates tail slices into Other when exceeding MAX_PIE_SLICES", () => {
    const rows = Array.from({ length: 14 }, (_, i) => [`Cat ${i + 1}`, (14 - i) * 10]);
    const props = makeProps({
      result: { columns: ["d0", "m0"], rows },
      metricFields: [revField],
      metricLabels: ["Revenue"],
    });
    props.widget = {
      ...props.widget,
      type: "pie",
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [],
      },
      style: { donut: true, numberFormat: "integer" },
    };

    const slices = preparePieSlices(props);
    expect(slices).toHaveLength(MAX_PIE_SLICES + 1);
    const other = slices[slices.length - 1]!;
    expect(other.name).toBe("Other");
    expect(other.isOther).toBe(true);
    // Tail values are 40 + 30 + 20 + 10 = 100
    expect(other.value).toBe(100);

    const opt = buildPieOption(props);
    const series = opt.series as Array<{
      radius: [number, number];
      data: Array<{ name: string; value: number }>;
    }>;
    expect(series[0]!.radius[0]).toBeGreaterThan(0);
    expect(series[0]!.data[series[0]!.data.length - 1]!.name).toBe("Other");
  });

  it("keeps the largest configured slices and combines the rest", () => {
    const props = makeProps({ result: { columns: ["d0", "m0"], rows: [["A", 2], ["B", 5], ["C", 1], ["D", 4], ["E", 3]] } });
    props.widget = { ...props.widget, type: "pie", query: { ...props.widget.query, limit: 3 } };
    expect(preparePieSlices(props).map(({ name, value }) => [name, value])).toEqual([["B", 5], ["D", 4], ["E", 3], ["Other", 3]]);
    props.widget.query.limit = 5;
    expect(preparePieSlices(props)).toHaveLength(5);
    expect(preparePieSlices(props).some((slice) => slice.isOther)).toBe(false);
    props.widget.query.limit = 1;
    expect(preparePieSlices(props)).toHaveLength(3);
  });

  it("places legend on the right when wide and wraps bottom plain legend at ~300px without pagination", () => {
    const channelNames = ["Marketplace", "Partner", "Retail", "Wholesale", "Online"];
    const wide = computePieLayout({
      width: 400,
      height: 240,
      sliceNames: channelNames,
      showLegendOption: undefined,
      donut: true,
      showLabels: false,
      totalText: "$61.6M",
      hasPositiveTotal: true,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(wide.legendPosition).toBe("right");
    expect(wide.legendScroll).toBe(false);

    const compact = computePieLayout({
      width: 280,
      height: 230,
      sliceNames: channelNames,
      showLegendOption: undefined,
      donut: true,
      showLabels: false,
      totalText: "$61.6M",
      hasPositiveTotal: true,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(compact.legendPosition).toBe("bottom");
    expect(compact.legendScroll).toBe(false);
    expect(compact.legendRows).toBeGreaterThanOrEqual(2);
    expect(compact.legendRows).toBeLessThanOrEqual(3);
    expect(compact.outerRadius).toBeLessThan(wide.outerRadius);

    const props = makeProps({
      width: 280,
      height: 230,
      result: {
        columns: ["d0", "m0"],
        rows: [
          ["Marketplace", 200],
          ["Very Long Channel Name Beyond Sixteen", 150],
          ["Retail", 120],
          ["Wholesale", 100],
          ["Online", 80],
        ],
      },
      metricFields: [revField],
      metricLabels: ["Revenue"],
    });
    props.widget = { ...props.widget, type: "pie", style: { donut: true, numberFormat: "currency" } };
    const opt = buildPieOption(props);
    const legend = opt.legend as { type: string; orient: string; formatter: (n: string) => string };
    expect(legend.type).toBe("plain");
    expect(legend.orient).toBe("horizontal");
    expect(legend.formatter("Marketplace")).toBe("Marketplace");
    expect(legend.formatter("Very Long Channel Name Beyond Sixteen").length).toBe(PIE_LEGEND_MAX_CHARS);
    expect(legend.formatter("Very Long Channel Name Beyond Sixteen").endsWith("…")).toBe(true);
  });

  it("scales donut centre value, subtext, and gap with the ring size", () => {
    const small = computePieLayout({
      width: 220,
      height: 200,
      sliceNames: ["A", "B", "C"],
      showLegendOption: false,
      donut: true,
      showLabels: false,
      totalText: "$61.6M",
      hasPositiveTotal: true,
      fontFamily: defaultTheme.fontFamily,
    });
    const large = computePieLayout({
      width: 460,
      height: 360,
      sliceNames: ["A", "B", "C"],
      showLegendOption: false,
      donut: true,
      showLabels: false,
      totalText: "$61.6M",
      hasPositiveTotal: true,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(small.showDonutTotal).toBe(true);
    expect(large.showDonutTotal).toBe(true);
    expect(large.innerRadius).toBeGreaterThan(small.innerRadius);
    expect(large.donutValueFontSize).toBeGreaterThan(small.donutValueFontSize);
    expect(large.donutSubFontSize).toBeGreaterThan(small.donutSubFontSize);
    expect(large.donutItemGap).toBeGreaterThan(small.donutItemGap);
    expect(small.donutItemGap).toBeGreaterThanOrEqual(6);
  });

  it("keeps data labels out of the legend: the series box excludes it and the pie leaves room for labels", () => {
    const names = ["02CWINE (02 Commercial Wine)", "03CASK (03 Cask Wine)", "04BOB (04 Buyers Own Brand)", "06OTH (06 Other)", "Other"];
    const base = {
      width: 700,
      height: 460,
      sliceNames: names,
      showLegendOption: undefined,
      donut: true,
      totalText: "$365.8M",
      hasPositiveTotal: true,
      fontFamily: defaultTheme.fontFamily,
    };
    const right = computePieLayout({ ...base, showLabels: true });
    expect(right.legendPosition).toBe("right");
    // The box ends before the legend column starts (legend is `legendWidth` wide, 8px from the right edge).
    expect(right.plotBox.left).toBe(0);
    expect(right.plotBox.left + right.plotBox.width).toBeLessThanOrEqual(700 - 8 - right.legendWidth);
    // Labels need room beside the ring, so the pie is smaller than it is without labels' extra width.
    expect(right.outerRadius).toBeLessThan(Math.floor(Math.min(right.plotBox.width, 460 - 12) * 0.34));
    const halfW = Math.min(right.cx - right.plotBox.left, right.plotBox.left + right.plotBox.width - right.cx);
    expect(halfW - right.outerRadius).toBeGreaterThan(80);

    const left = computePieLayout({ ...base, showLabels: true, preferred: "left" });
    expect(left.plotBox.left).toBeGreaterThanOrEqual(8 + left.legendWidth);
    expect(left.plotBox.left + left.plotBox.width).toBe(700);

    const bottom = computePieLayout({ ...base, width: 300, height: 360, showLabels: true, preferred: "bottom" });
    expect(bottom.legendPosition).toBe("bottom");
    expect(bottom.plotBox.top).toBe(0);
    expect(bottom.plotBox.height).toBeLessThan(360);
    const top = computePieLayout({ ...base, width: 300, height: 360, showLabels: true, preferred: "top" });
    expect(top.plotBox.top).toBeGreaterThan(0);
    expect(top.plotBox.top + top.plotBox.height).toBe(360);

    const props = makeProps({
      width: 700,
      height: 460,
      result: { columns: ["d0", "m0"], rows: names.slice(0, 4).map((n, i) => [n, 100 - i * 20]) },
      metricFields: [revField],
      metricLabels: ["Revenue"],
    });
    props.widget = { ...props.widget, type: "pie", style: { donut: true, showLabels: true, legendPosition: "left" } };
    const series = (buildPieOption(props).series as Array<Record<string, unknown>>)[0]!;
    const layout = computePieLayout({ ...base, sliceNames: names.slice(0, 4), showLabels: true, preferred: "left", totalText: "$280,000" });
    expect(series.left).toBe(layout.plotBox.left);
    expect(series.width).toBe(layout.plotBox.width);
    expect(series.center).toEqual([layout.cx - layout.plotBox.left, layout.cy - layout.plotBox.top]);
  });

  it("shows a slice's share as whole percents, with <1% for a sliver", () => {
    expect(pieShareText(44, 100)).toBe("44%");
    expect(pieShareText(0.3, 100)).toBe("<1%");
    expect(pieShareText(0, 100)).toBe("0%");
    expect(pieShareText(5, 0)).toBe("");
  });

  describe("inside labels and a table legend", () => {
    const names = ["02CWINE (02 Commercial Wine)", "06OTH (06 Other)", "03CASK (03 Cask Wine)", "04BOB (04 Buyers Own Brand)", "09EXP (09 Export)", "UNKNOWN (Unknown)"];
    const values = [1232000, 756000, 560000, 120000, 11000, 3000];
    const pieProps = (style: Partial<DataWidget["style"]>, size = { width: 780, height: 520 }) => {
      const props = makeProps({
        ...size,
        result: { columns: ["d0", "m0"], rows: names.map((n, i) => [n, values[i]!]) },
        metricFields: [revField],
        metricLabels: ["Carton Qty"],
      });
      props.widget = { ...props.widget, type: "pie", query: { ...props.widget.query, limit: 10 }, style: { donut: true, showLegend: true, ...style } };
      return props;
    };
    const base = { width: 780, height: 520, sliceNames: names, showLegendOption: true, donut: true, totalText: "2.7M", hasPositiveTotal: true, fontFamily: defaultTheme.fontFamily };
    const shares = values.map((v) => pieShareText(v, values.reduce((a, b) => a + b, 0)));

    it("lays the table out beside the pie: name, value and share columns that fit the legend column", () => {
      const layout = computePieLayout({ ...base, showLabels: false, legendTable: { values: values.map(String), shares } });
      expect(layout.legendPosition).toBe("right");
      const t = layout.legendTable!;
      expect(t.names).toHaveLength(names.length);
      // The columns (plus the icon and two gaps) are the legend column, and the plot box stops before it.
      expect(15 + t.nameWidth + 24 + t.valueWidth + t.shareWidth).toBe(layout.legendWidth);
      expect(layout.plotBox.left + layout.plotBox.width).toBeLessThanOrEqual(780 - 8 - layout.legendWidth);
      // A card too narrow for names that long cuts them to the name column instead of letting them run on.
      const narrow = computePieLayout({ ...base, width: 520, height: 300, showLabels: false, legendTable: { values: values.map(String), shares } });
      expect(narrow.legendTable).toBeDefined();
      expect(narrow.legendTable!.names.some((n) => n.endsWith("…"))).toBe(true);
    });

    it("draws no table when the legend sits above or below the pie", () => {
      const layout = computePieLayout({ ...base, showLabels: false, preferred: "bottom", legendTable: { values: values.map(String), shares } });
      expect(layout.legendPosition).toBe("bottom");
      expect(layout.legendTable).toBeUndefined();
    });

    it("gives the pie the room outside labels would have taken", () => {
      const outside = computePieLayout({ ...base, showLabels: true });
      const inside = computePieLayout({ ...base, showLabels: true, labelsInside: true });
      expect(inside.outerRadius).toBeGreaterThan(outside.outerRadius);
    });

    it("labels only the slices with room, in a colour that reads on the slice, and no label lines", () => {
      const series = (buildPieOption(pieProps({ showLabels: true, pieLabelPosition: "inside" })).series as Array<{
        label: { position?: string };
        labelLine: { show: boolean };
        data: Array<{ name: string; label?: { show: boolean; color?: string } }>;
      }>)[0]!;
      expect(series.label.position).toBe("inside");
      expect(series.labelLine.show).toBe(false);
      const shown = series.data.filter((d) => d.label?.show).map((d) => d.name);
      expect(shown).toContain(names[0]);
      expect(shown).not.toContain("UNKNOWN (Unknown)");
      for (const d of series.data.filter((d) => d.label?.show)) expect(["#ffffff", "#111827"]).toContain(d.label!.color);
    });

    it("formats each legend row as name, value and share runs", () => {
      const legend = buildPieOption(pieProps({ pieLegendTable: true })).legend as {
        formatter: (name: string) => string;
        textStyle: { rich: Record<string, { width: number }> };
      };
      expect(legend.formatter(names[0]!)).toBe(`{n|02CWINE (02 Commercial Wine)}{v|1.2M}{p|${shares[0]}}`);
      expect(legend.formatter("UNKNOWN (Unknown)")).toContain("{p|<1%}");
      expect(Object.keys(legend.textStyle.rich)).toEqual(["n", "v", "p"]);
      const plain = buildPieOption(pieProps({})).legend as { formatter: (name: string) => string };
      expect(plain.formatter(names[1]!)).toBe("06OTH (06 Other)");
    });
  });

  it("highlights selected slices via selected flag and dims unselected slices", () => {
    const props = makeProps({
      selectedValues: ["Europe"],
      result: {
        columns: ["d0", "m0"],
        rows: [
          ["North America", 100],
          ["Europe", 80],
          ["Asia", 60],
        ],
      },
      metricFields: [revField],
      metricLabels: ["Revenue"],
    });
    props.widget = {
      ...props.widget,
      type: "pie",
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [],
      },
    };
    const opt = buildPieOption(props);
    const series = opt.series as Array<{
      data: Array<{ name: string; selected: boolean; itemStyle: { opacity: number } }>;
    }>;
    expect(series[0]!.data[0]!.selected).toBe(false);
    expect(series[0]!.data[0]!.itemStyle.opacity).toBe(DIMMED_OPACITY);
    expect(series[0]!.data[1]!.selected).toBe(true);
    expect(series[0]!.data[1]!.itemStyle.opacity).toBe(1);
  });

  it("sets pointer cursor on clickable chart elements only when onElementClick is defined", () => {
    const click = () => {};

    const barClickable = buildBarOption(makeProps({ onElementClick: click }));
    const barStatic = buildBarOption(makeProps({ onElementClick: undefined }));
    expect((barClickable.series as Array<{ cursor: string }>)[0]!.cursor).toBe("pointer");
    expect((barStatic.series as Array<{ cursor: string }>)[0]!.cursor).toBe("default");

    const lineProps = makeProps({
      onElementClick: click,
      dimensionFields: [dateField],
      result: { columns: ["d0", "m0"], rows: [["2024-01-01", 10], ["2024-02-01", 20]] },
      metricFields: [revField],
      metricLabels: ["Revenue"],
    });
    lineProps.widget = { ...lineProps.widget, type: "line" };
    expect((buildLineOption(lineProps).series as Array<{ cursor: string }>)[0]!.cursor).toBe("pointer");
    expect(
      (buildLineOption({ ...lineProps, onElementClick: undefined }).series as Array<{ cursor: string }>)[0]!
        .cursor,
    ).toBe("default");

    const pieProps = makeProps({
      onElementClick: click,
      result: { columns: ["d0", "m0"], rows: [["A", 10], ["B", 20]] },
      metricFields: [revField],
      metricLabels: ["Revenue"],
    });
    pieProps.widget = { ...pieProps.widget, type: "pie" };
    const pieClickable = buildPieOption(pieProps).series as Array<{
      cursor: string;
      data: Array<{ cursor: string }>;
    }>;
    expect(pieClickable[0]!.cursor).toBe("pointer");
    expect(pieClickable[0]!.data[0]!.cursor).toBe("pointer");
    const pieStatic = buildPieOption({ ...pieProps, onElementClick: undefined }).series as Array<{
      cursor: string;
      data: Array<{ cursor: string }>;
    }>;
    expect(pieStatic[0]!.cursor).toBe("default");
    expect(pieStatic[0]!.data[0]!.cursor).toBe("default");
  });

  it("reserves extra right grid padding on multi-point line charts only when a last-point data label needs it", () => {
    const rows = Array.from({ length: 12 }, (_, i) => [`2024-${String(i + 1).padStart(2, "0")}-01`, i === 11 ? -999.99 : 100 + i * 25]);
    const base = makeProps({
      dimensionFields: [dateField],
      metricFields: [{ ...revField, numberFormat: "currency" }],
      metricLabels: ["Revenue"],
      result: { columns: ["d0", "m0"], rows },
    });
    const lineWidget = {
      ...base.widget,
      type: "line" as const,
      query: {
        dimensions: [{ fieldId: "date", granularity: "month" as const }],
        metrics: [{ fieldId: "revenue", agg: "sum" as const }],
        filters: [],
        sort: [],
      },
    };
    const withoutLabels = buildLineOption({ ...base, widget: { ...lineWidget, style: { ...lineWidget.style, showLabels: false } } });
    const withLabels = buildLineOption({ ...base, widget: { ...lineWidget, style: { ...lineWidget.style, showLabels: true, numberFormat: "currency" } } });
    const plainGrid = withoutLabels.grid as { right: number; outerBoundsMode: string };
    const labeledGrid = withLabels.grid as { right: number; outerBoundsMode: string };
    expect(plainGrid.outerBoundsMode).toBe("same");
    expect(plainGrid.right).toBe(16);
    expect(labeledGrid.outerBoundsMode).toBe("same");
    expect(labeledGrid.right).toBeGreaterThanOrEqual(24);
  });
});

describe("fitScorecardDisplay", () => {
  it("shows a NULL metric (division by zero) blank rather than as (null)", () => {
    for (const rawValue of [null, Number.NaN]) {
      const fit = fitScorecardDisplay({ hasRow: true, rawValue, field: revField, style: {}, availW: 140, availH: 72, fontFamily: defaultTheme.fontFamily });
      expect(fit.displayValue).toBe("");
      expect(fit.fullValue).toBe("");
    }
  });

  it("switches to compact format automatically in auto mode when value does not fit comfortably", () => {
    const fit = fitScorecardDisplay({
      hasRow: true,
      rawValue: 98765432109.45,
      field: revField,
      style: { numberFormat: "auto" },
      availW: 140,
      availH: 72,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(fit.usedCompact).toBe(true);
    expect(fit.displayValue).toBe("98.8B");
    expect(fit.fullValue).toBe("98,765,432,109.45");
    expect(fit.fontSize).toBeGreaterThanOrEqual(24);
  });

  it("falls back to compact currency, integer, and decimal variants when narrow while keeping fullValue", () => {
    const curNarrow = fitScorecardDisplay({
      hasRow: true,
      rawValue: 61618512.1,
      field: revField,
      style: { numberFormat: "currency" },
      availW: 140,
      availH: 72,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(curNarrow.usedCompact).toBe(true);
    expect(curNarrow.displayValue).toBe("$61.6M");
    expect(curNarrow.fullValue).toBe("$61,618,512.10");
    expect(curNarrow.fontSize).toBeGreaterThanOrEqual(20);

    const eurNarrow = fitScorecardDisplay({
      hasRow: true,
      rawValue: 61618512.1,
      field: revField,
      style: { numberFormat: "currency", currency: "EUR" },
      availW: 140,
      availH: 72,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(eurNarrow.usedCompact).toBe(true);
    expect(eurNarrow.displayValue).toBe("€61.6M");
    expect(eurNarrow.fullValue).toBe("€61,618,512.10");

    const intNarrow = fitScorecardDisplay({
      hasRow: true,
      rawValue: 61618512,
      field: revField,
      style: { numberFormat: "integer" },
      availW: 110,
      availH: 72,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(intNarrow.usedCompact).toBe(true);
    expect(intNarrow.displayValue).toBe("61.6M");
    expect(intNarrow.fullValue).toBe("61,618,512");

    const decNarrow = fitScorecardDisplay({
      hasRow: true,
      rawValue: 61618512.1,
      field: revField,
      style: { numberFormat: "decimal2" },
      availW: 130,
      availH: 72,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(decNarrow.usedCompact).toBe(true);
    expect(decNarrow.displayValue).toBe("61.6M");
    expect(decNarrow.fullValue).toBe("61,618,512.10");

    const curWide = fitScorecardDisplay({
      hasRow: true,
      rawValue: 61618512.1,
      field: revField,
      style: { numberFormat: "currency" },
      availW: 260,
      availH: 72,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(curWide.usedCompact).toBe(false);
    expect(curWide.displayValue).toBe("$61,618,512.10");
  });

  it("keeps percent format unchanged and shrinks font to fit", () => {
    const pct = fitScorecardDisplay({
      hasRow: true,
      rawValue: 12.5,
      field: revField,
      style: { numberFormat: "percent" },
      availW: 60,
      availH: 72,
      fontFamily: defaultTheme.fontFamily,
    });
    expect(pct.usedCompact).toBe(false);
    expect(pct.displayValue).toBe("1,250%");
    expect(pct.fullValue).toBe("1,250%");
    expect(pct.fontSize).toBeGreaterThanOrEqual(8);
  });
});

describe("computeTableRowHeight", () => {
  it("picks an integer row height in [30, 36] so visible rows never clip at the bottom edge", () => {
    for (const bodyH of [160, 180, 195, 198, 203, 210, 223, 238, 260, 310]) {
      const { rowHeight, visibleRows } = computeTableRowHeight(bodyH);
      expect(rowHeight).toBeGreaterThanOrEqual(30);
      expect(rowHeight).toBeLessThanOrEqual(36);
      expect(visibleRows).toBeGreaterThanOrEqual(1);
      expect(visibleRows * rowHeight).toBeLessThanOrEqual(bodyH);
      expect(bodyH - visibleRows * rowHeight).toBeLessThan(rowHeight);
    }
  });

  it("handles degenerate small heights safely", () => {
    expect(computeTableRowHeight(0)).toEqual({ rowHeight: 34, visibleRows: 0 });
    expect(computeTableRowHeight(20)).toEqual({ rowHeight: 34, visibleRows: 0 });
  });
});

describe("computeTableColumnLayout", () => {
  const dimSpecs: TableColumnSpec[] = [
    { id: "d0", colIdx: 0, label: "Region", kind: "dimension", field: catField, isNumeric: false, metricIndex: -1 },
    { id: "d1", colIdx: 1, label: "Country", kind: "dimension", field: catField, isNumeric: false, metricIndex: -1 },
  ];
  const metricSpecs: TableColumnSpec[] = [
    { id: "m0", colIdx: 2, label: "Units", kind: "metric", field: revField, isNumeric: true, metricIndex: 0 },
    { id: "m1", colIdx: 3, label: "Revenue", kind: "metric", field: revField, isNumeric: true, metricIndex: 1 },
  ];

  it("fits 4 columns without horizontal scroll inside a 410px card", () => {
    const layout = computeTableColumnLayout({
      columnSpecs: [...dimSpecs, ...metricSpecs],
      rows: [
        ["APAC", "India", 20804, 3522941.2],
        ["Americas", "South Korea", 20557, 3482254.8],
      ],
      style: { numberFormat: "auto" },
      theme: defaultTheme,
      width: 410,
      height: 240,
    });
    expect(layout.needsHorizontalScroll).toBe(false);
  });

  it("falls back to horizontal scroll when 5 columns cannot fit in a narrow 340px card", () => {
    const fiveSpecs: TableColumnSpec[] = [
      ...dimSpecs,
      { id: "d2", colIdx: 2, label: "Category", kind: "dimension", field: catField, isNumeric: false, metricIndex: -1 },
      { id: "m0", colIdx: 3, label: "Units", kind: "metric", field: revField, isNumeric: true, metricIndex: 0 },
      { id: "m1", colIdx: 4, label: "Revenue", kind: "metric", field: revField, isNumeric: true, metricIndex: 1 },
    ];
    const layout = computeTableColumnLayout({
      columnSpecs: fiveSpecs,
      rows: [["APAC", "India", "Cloud Infrastructure", 20804, 3522941.2]],
      style: { numberFormat: "auto" },
      theme: defaultTheme,
      width: 340,
      height: 240,
    });
    expect(layout.needsHorizontalScroll).toBe(true);
    expect(layout.totalScrollWidth).toBeGreaterThan(340);
  });

  it("widens metric columns to fit large totals row values without clipping", () => {
    const withoutTotals = computeTableColumnLayout({
      columnSpecs: [dimSpecs[0]!, metricSpecs[0]!],
      rows: [
        ["APAC", 12],
        ["EMEA", 18],
      ],
      style: { numberFormat: "integer" },
      theme: defaultTheme,
      width: 400,
      height: 240,
    });
    const withTotals = computeTableColumnLayout({
      columnSpecs: [dimSpecs[0]!, metricSpecs[0]!],
      rows: [
        ["APAC", 12],
        ["EMEA", 18],
      ],
      totalsRow: [1234567890],
      totalsColumns: ["m0"],
      style: { numberFormat: "integer" },
      theme: defaultTheme,
      width: 400,
      height: 240,
    });

    const metricWidth = (tracks: string) => Number.parseInt(tracks.split(" ").at(-1)!, 10);
    expect(metricWidth(withTotals.gridTemplateColumns)).toBeGreaterThan(
      metricWidth(withoutTotals.gridTemplateColumns),
    );
  });
});

describe("comparison series on line and bar charts", () => {
  const dated = (type: "bar" | "line", extra: Partial<ChartRendererProps> = {}, widget: Partial<DataWidget> = {}): ChartRendererProps => {
    const base = makeProps();
    return {
      ...base,
      widget: {
        ...base.widget,
        type,
        query: { dimensions: [{ fieldId: "date", granularity: "month" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
        comparison: "previousPeriod",
        ...widget,
      },
      dimensionFields: [dateField],
      metricFields: [revField],
      metricLabels: ["Revenue"],
      result: { columns: ["d0", "m0"], rows: [["2024-03-01", 100], ["2024-04-01", 200]] },
      comparison: { columns: ["d0", "m0"], rows: [["2024-02-01", 80], ["2024-03-01", 150]] },
      comparisonStatus: { state: "on", offset: { months: -1 }, dateFieldId: "date" },
      ...extra,
    };
  };
  type Drawn = {
    name: string;
    stack?: string;
    itemStyle?: { color?: string; opacity?: number };
    lineStyle?: { color?: string; type?: unknown; opacity?: number };
    data: Array<{ value: number | null; itemStyle: { color?: string; opacity?: number } }>;
  };
  const drawn = (opt: { series?: unknown }) => opt.series as Drawn[];
  const tooltip = (opt: ReturnType<typeof buildBarOption>, rows: Array<{ seriesIndex: number; value: number | null; seriesName: string }>, dataIndex: number) =>
    (opt.tooltip as { formatter: (p: unknown) => string }).formatter(rows.map((r) => ({ ...r, dataIndex })));

  it("adds a faded comparison bar next to each current bar, aligned by the offset", () => {
    const opt = buildBarOption(dated("bar"));
    const series = drawn(opt);
    expect(series.map((s) => s.name)).toEqual(["Revenue", "Revenue (previous period)"]);
    expect(series[0]!.data.map((d) => d.value)).toEqual([100, 200]);
    expect(series[1]!.data.map((d) => d.value)).toEqual([80, 150]);
    expect(series[1]!.data[0]!.itemStyle.opacity).toBeLessThan(series[0]!.data[0]!.itemStyle.opacity!);
    expect((opt.xAxis as { data: string[] }).data).toHaveLength(2);
  });

  it("draws missing comparison values as zero under Treat as zero, on the filled months, but holds a running total", () => {
    const gaps = {
      result: { columns: ["d0", "m0"], rows: [["2024-01-01", 100], ["2024-03-01", 200]] },
      comparison: { columns: ["d0", "m0"], rows: [["2023-12-01", 80]] },
    };
    const series = drawn(buildLineOption(dated("line", gaps, { style: { missingData: "zero" } })));
    expect(series[0]!.data.map((d) => d.value)).toEqual([100, 0, 200]);
    expect(series[1]!.data.map((d) => d.value)).toEqual([80, 0, 0]);

    const query = { dimensions: [{ fieldId: "date", granularity: "month" as const }], metrics: [{ fieldId: "revenue", agg: "sum" as const, showAs: "runningTotal" as const }], filters: [], sort: [] };
    const running = drawn(buildBarOption(dated("bar", gaps, { query })));
    expect(running[0]!.data.map((d) => d.value)).toEqual([100, 100, 200]);
    expect(running[1]!.data.map((d) => d.value)).toEqual([80, 80, 80]);
  });

  it("leaves a change the data leaves undefined blank under Treat as zero, so it never reads as no change", () => {
    const query = { dimensions: [{ fieldId: "date", granularity: "month" as const }], metrics: [{ fieldId: "revenue", agg: "sum" as const, showAs: "percentChange" as const }], filters: [], sort: [] };
    const series = drawn(buildBarOption(dated("bar", {
      result: { columns: ["d0", "m0"], rows: [["2024-01-01", null], ["2024-03-01", 0.5]] },
      comparison: { columns: ["d0", "m0"], rows: [["2023-12-01", null], ["2024-01-01", 0.25]] },
    }, { query })));
    expect(series[0]!.data.map((d) => d.value)).toEqual([null, null, 0.5]);
    expect(series[1]!.data.map((d) => d.value)).toEqual([null, 0.25, null]);
  });

  it("keeps the comparison bar faded on hover, so it stays distinct from the current bar", () => {
    const series = buildBarOption(dated("bar")).series as Array<{ emphasis?: { itemStyle?: { opacity?: number } } }>;
    const hovered = (s: (typeof series)[number]) => s.emphasis?.itemStyle?.opacity ?? 1;
    expect(hovered(series[1]!)).toBeLessThan(hovered(series[0]!));
  });

  it("fades the comparison row's colour dot in the tooltip, as on the chart", () => {
    const opt = buildBarOption(dated("bar"));
    const html = tooltip(opt, [{ seriesIndex: 0, value: 100, seriesName: "Revenue" }, { seriesIndex: 1, value: 80, seriesName: "Revenue (previous period)" }], 0);
    const dots = [...html.matchAll(/background:([^;]+);/g)].map((m) => m[1]);
    expect(dots).toHaveLength(2);
    expect(dots[1]).not.toBe(dots[0]);
  });

  it("fades the comparison row's colour dot in a line chart's tooltip too", () => {
    const opt = buildLineOption(dated("line"));
    const html = (opt.tooltip as { formatter: (p: unknown) => string }).formatter(
      [{ seriesIndex: 0, value: 100, seriesName: "Revenue" }, { seriesIndex: 1, value: 80, seriesName: "Revenue (previous period)" }].map((r) => ({ ...r, dataIndex: 0 })),
    );
    const dots = [...html.matchAll(/background:([^;]+);/g)].map((m) => m[1]);
    expect(dots).toHaveLength(2);
    expect(dots[1]).not.toBe(dots[0]);
  });

  it("draws a dashed comparison line with no area and its own stack", () => {
    const base = dated("line", {}, { style: { stacked: true, area: true } });
    const series = drawn(buildLineOption({
      ...base,
      widget: { ...base.widget, query: { ...base.widget.query, metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "profit", agg: "sum" }] } },
      metricFields: [revField, profitField],
      metricLabels: ["Revenue", "Profit"],
      result: { columns: ["d0", "m0", "m1"], rows: [["2024-03-01", 100, 10], ["2024-04-01", 200, 20]] },
      comparison: { columns: ["d0", "m0", "m1"], rows: [["2024-02-01", 80, 8], ["2024-03-01", 150, 15]] },
    }));
    expect(series.map((s) => s.name)).toEqual(["Revenue", "Profit", "Revenue (previous period)", "Profit (previous period)"]);
    expect(series[2]!.lineStyle?.type).toBe("dashed");
    expect(series[2]!.lineStyle!.opacity).toBeLessThan(1);
    expect(series[2]!.data.map((d) => d.value)).toEqual([80, 150]);
    expect(series[0]!.stack).toBeDefined();
    expect(series[2]!.stack).toBeDefined();
    expect(series[2]!.stack).not.toBe(series[0]!.stack);
    expect((series[2] as { areaStyle?: unknown }).areaStyle).toBeUndefined();
  });

  it("names the comparison after the chosen mode", () => {
    const series = drawn(buildLineOption(dated("line", {}, { comparison: "previousYear" })));
    expect(series[1]!.name).toBe("Revenue (previous year to date)");
    const full = drawn(buildLineOption(dated("line", {}, { comparison: "previousFullYear" })));
    expect(full[1]!.name).toBe("Revenue (previous full year)");
  });

  it("draws one comparison series per metric when there is no breakdown", () => {
    const base = dated("bar");
    const props: ChartRendererProps = {
      ...base,
      widget: { ...base.widget, query: { ...base.widget.query, metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "profit", agg: "sum" }] } },
      metricFields: [revField, profitField],
      metricLabels: ["Revenue", "Profit"],
      result: { columns: ["d0", "m0", "m1"], rows: [["2024-03-01", 100, 10], ["2024-04-01", 200, 20]] },
      comparison: { columns: ["d0", "m0", "m1"], rows: [["2024-02-01", 80, 8]] },
    };
    const series = drawn(buildBarOption(props));
    expect(series.map((s) => s.name)).toEqual(["Revenue", "Profit", "Revenue (previous period)", "Profit (previous period)"]);
    // The earlier period has no row for the last month: zero, the bar default.
    expect(series[3]!.data.map((d) => d.value)).toEqual([8, 0]);
  });

  it("draws the comparison of a breakdown chart for each current breakdown value, in the same colour", () => {
    const base = dated("line");
    const props: ChartRendererProps = {
      ...base,
      widget: { ...base.widget, query: { ...base.widget.query, dimensions: [{ fieldId: "date", granularity: "month" }, { fieldId: "city" }] } },
      dimensionFields: [dateField, cityField],
      result: { columns: ["d0", "d1", "m0"], rows: [["2024-03-01", "Paris", 60], ["2024-03-01", "Berlin", 40], ["2024-04-01", "Paris", 30]] },
      comparison: { columns: ["d0", "d1", "m0"], rows: [["2024-02-01", "Berlin", 7], ["2024-02-01", "Paris", 9], ["2024-03-01", "Paris", 5]] },
    };
    const series = drawn(buildLineOption(props)) as Array<Drawn & { lineStyle: { color: string } }>;
    expect(series.map((s) => s.name)).toEqual(["Paris", "Berlin", "Paris (previous period)", "Berlin (previous period)"]);
    expect(series[2]!.data.map((d) => d.value)).toEqual([9, 5]);
    expect(series[3]!.data.map((d) => d.value)).toEqual([7, null]);
    expect(series[2]!.lineStyle.color).toBe(series[0]!.lineStyle.color);
    expect(series[3]!.lineStyle.color).toBe(series[1]!.lineStyle.color);
  });

  it.each([
    { type: "bar", build: buildBarModel },
    { type: "line", build: buildLineModel },
  ] as const)("$type comparison series hit tests return the displayed category only", ({ type, build }) => {
    const base = dated(type);
    const model = build({
      ...base,
      widget: { ...base.widget, query: { ...base.widget.query, dimensions: [...base.widget.query.dimensions, { fieldId: "city" }] } },
      dimensionFields: [dateField, cityField],
      result: { columns: ["d0", "d1", "m0"], rows: [["2024-03-01", "Paris", 60]] },
      comparison: { columns: ["d0", "d1", "m0"], rows: [["2024-02-01", "Paris", 9]] },
      clickable: true,
      contextMenuEnabled: true,
    });

    expect(drawn(model.option).map((s) => s.name)).toEqual(["Paris", "Paris (previous period)"]);
    expect(model.hitTest(0, 0)).toEqual({ category: "2024-03-01", breakdown: "Paris" });
    expect(model.hitTest(0, 1)).toEqual({ category: "2024-03-01" });
  });

  it("draws nothing extra while the comparison is off, hidden or missing", () => {
    for (const comparisonStatus of [{ state: "off" }, { state: "suppressed", reason: "no-current-period", message: "x" }] as const) {
      expect(drawn(buildBarOption(dated("bar", { comparisonStatus }))).map((s) => s.name)).toEqual(["Revenue"]);
    }
    expect(drawn(buildLineOption(dated("line", { comparison: undefined }))).map((s) => s.name)).toEqual(["Revenue"]);
  });

  it("shows both periods in the tooltip, labelling the earlier one with its own period", () => {
    const html = tooltip(
      buildBarOption(dated("bar")),
      [
        { seriesIndex: 0, value: 100, seriesName: "Revenue" },
        { seriesIndex: 1, value: 80, seriesName: "Revenue (previous period)" },
      ],
      0,
    );
    expect(html).toContain("Revenue");
    expect(html).toContain("$100");
    expect(html).toContain("$80");
    expect(html).toMatch(/previous period[^<]*Feb/);
  });

  it("matches each comparison bar series' legend colour and opacity to its drawn bars", () => {
    const opt = buildBarOption(dated("bar", {}, { comparison: "previousYear" }));
    const series = drawn(opt);
    expect(series).toHaveLength(2);
    expect(series[0]!.itemStyle?.color).toBe(series[0]!.data[0]!.itemStyle.color);
    expect(series[0]!.itemStyle?.opacity).toBe(1);
    expect(series[1]!.itemStyle?.color).toBe(series[0]!.itemStyle?.color);
    expect(series[1]!.itemStyle?.color).toBe(series[1]!.data[0]!.itemStyle.color);
    expect(series[1]!.itemStyle?.opacity).toBe(series[1]!.data[0]!.itemStyle.opacity);
    expect(series[1]!.itemStyle?.opacity).toBeLessThan(1);

    const filtered = drawn(buildBarOption(dated("bar", { selectedValues: ["2024-03-01"] })));
    expect(filtered[1]!.itemStyle?.color).toBe(filtered[0]!.itemStyle?.color);
    expect(filtered[1]!.data[0]!.itemStyle.opacity).toBe(filtered[1]!.itemStyle?.opacity);
    expect(filtered[1]!.data[1]!.itemStyle.opacity).toBeCloseTo(filtered[1]!.itemStyle!.opacity! * DIMMED_OPACITY);
  });

  it("matches each comparison line series' legend colour, opacity, and dash style to its drawn line", () => {
    const opt = buildLineOption(dated("line", {}, { comparison: "previousYear" }));
    const series = drawn(opt);
    const legend = opt.legend as { show?: boolean; icon?: string };
    expect(legend.show).toBe(true);
    // Omitting `icon` lets ECharts' line legend icon inherit lineStyle (colour, opacity, dash).
    expect(legend.icon).toBeUndefined();
    expect(series[0]!.itemStyle?.color).toBe(series[0]!.lineStyle?.color);
    expect(series[0]!.itemStyle?.opacity).toBe(1);
    expect(series[1]!.itemStyle?.color).toBe(series[0]!.lineStyle?.color);
    expect(series[1]!.lineStyle?.color).toBe(series[0]!.lineStyle?.color);
    expect(series[1]!.itemStyle?.opacity).toBe(series[1]!.lineStyle?.opacity);
    expect(series[1]!.lineStyle?.opacity).toBeLessThan(1);
    expect(series[1]!.lineStyle?.type).toBe("dashed");

    const filtered = drawn(buildLineOption(dated("line", { selectedValues: ["2024-03-01"] })));
    expect(filtered[1]!.data[0]!.itemStyle.opacity).toBe(1);
    expect(filtered[1]!.data[1]!.itemStyle.opacity).toBe(DIMMED_OPACITY);
  });

  it("matches legend colours for multi-metric comparison series on both bar and line charts", () => {
    const multiProps = (type: "bar" | "line"): ChartRendererProps => {
      const base = dated(type);
      return {
        ...base,
        widget: {
          ...base.widget,
          query: { ...base.widget.query, metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "profit", agg: "sum" }] },
        },
        metricFields: [revField, profitField],
        metricLabels: ["Revenue", "Profit"],
        result: { columns: ["d0", "m0", "m1"], rows: [["2024-03-01", 100, 10], ["2024-04-01", 200, 20]] },
        comparison: { columns: ["d0", "m0", "m1"], rows: [["2024-02-01", 80, 8], ["2024-03-01", 150, 15]] },
      };
    };

    const barSeries = drawn(buildBarOption(multiProps("bar")));
    expect(barSeries.map((s) => s.name)).toEqual(["Revenue", "Profit", "Revenue (previous period)", "Profit (previous period)"]);
    for (let i = 0; i < 2; i++) {
      expect(barSeries[i + 2]!.itemStyle?.color).toBe(barSeries[i]!.itemStyle?.color);
      expect(barSeries[i + 2]!.itemStyle?.color).toBe(barSeries[i + 2]!.data[0]!.itemStyle.color);
      expect(barSeries[i + 2]!.itemStyle?.opacity).toBe(barSeries[i + 2]!.data[0]!.itemStyle.opacity);
    }

    const lineSeries = drawn(buildLineOption(multiProps("line")));
    expect(lineSeries.map((s) => s.name)).toEqual(["Revenue", "Profit", "Revenue (previous period)", "Profit (previous period)"]);
    for (let i = 0; i < 2; i++) {
      expect(lineSeries[i + 2]!.itemStyle?.color).toBe(lineSeries[i]!.lineStyle?.color);
      expect(lineSeries[i + 2]!.lineStyle?.color).toBe(lineSeries[i]!.lineStyle?.color);
      expect(lineSeries[i + 2]!.itemStyle?.opacity).toBe(lineSeries[i + 2]!.lineStyle?.opacity);
      expect(lineSeries[i + 2]!.lineStyle?.type).toBe("dashed");
    }
  });

  it("matches legend colours for breakdown comparison series on both bar and line charts", () => {
    const breakdownProps = (type: "bar" | "line"): ChartRendererProps => {
      const base = dated(type);
      return {
        ...base,
        widget: {
          ...base.widget,
          query: { ...base.widget.query, dimensions: [{ fieldId: "date", granularity: "month" }, { fieldId: "city" }], breakdownOthers: true },
        },
        dimensionFields: [dateField, cityField],
        result: {
          columns: ["d0", "d1", "m0", "other"],
          rows: [
            ["2024-03-01", "Paris", 60, false],
            ["2024-03-01", "Berlin", 40, false],
            ["2024-04-01", "Paris", 30, false],
            ["2024-04-01", null, 5, true],
          ],
        },
        comparison: {
          columns: ["d0", "d1", "m0", "other"],
          rows: [
            ["2024-02-01", "Berlin", 7, false],
            ["2024-02-01", "Paris", 9, false],
            ["2024-03-01", "Paris", 5, false],
            ["2024-03-01", null, 2, true],
          ],
        },
      };
    };

    const barSeries = drawn(buildBarOption(breakdownProps("bar")));
    expect(barSeries.map((s) => s.name)).toEqual([
      "Paris", "Berlin", "Others",
      "Paris (previous period)", "Berlin (previous period)", "Others (previous period)",
    ]);
    for (let i = 0; i < 3; i++) {
      expect(barSeries[i]!.itemStyle?.color).toBe(barSeries[i]!.data[0]!.itemStyle.color);
      expect(barSeries[i + 3]!.itemStyle?.color).toBe(barSeries[i]!.itemStyle?.color);
      expect(barSeries[i + 3]!.itemStyle?.color).toBe(barSeries[i + 3]!.data[0]!.itemStyle.color);
      expect(barSeries[i + 3]!.itemStyle?.opacity).toBe(barSeries[i + 3]!.data[0]!.itemStyle.opacity);
    }

    const lineSeries = drawn(buildLineOption(breakdownProps("line")));
    expect(lineSeries.map((s) => s.name)).toEqual([
      "Paris", "Berlin", "Others",
      "Paris (previous period)", "Berlin (previous period)", "Others (previous period)",
    ]);
    for (let i = 0; i < 3; i++) {
      expect(lineSeries[i]!.itemStyle?.color).toBe(lineSeries[i]!.lineStyle?.color);
      expect(lineSeries[i + 3]!.itemStyle?.color).toBe(lineSeries[i]!.lineStyle?.color);
      expect(lineSeries[i + 3]!.lineStyle?.color).toBe(lineSeries[i]!.lineStyle?.color);
      expect(lineSeries[i + 3]!.itemStyle?.opacity).toBe(lineSeries[i + 3]!.lineStyle?.opacity);
      expect(lineSeries[i + 3]!.lineStyle?.type).toBe("dashed");
    }
  });
});
