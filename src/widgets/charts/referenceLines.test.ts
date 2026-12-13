import { describe, expect, it } from "vitest";
import { defaultTheme } from "../../document/themes";
import type { ReferenceLine } from "../../document/types";
import type { ChartOption } from "./EChart";
import { addReferenceLines, percentile, referenceLineLabel, referenceLineValue, type ReferenceTarget } from "./referenceLines";

describe("percentile", () => {
  it("interpolates between the closest ranks (as PERCENTILE.INC does)", () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2.5);
    expect(percentile([4, 1, 3, 2], 0)).toBe(1);
    expect(percentile([4, 1, 3, 2], 100)).toBe(4);
    expect(percentile([10, 20, 30, 40, 50], 90)).toBeCloseTo(46);
    expect(percentile([7], 90)).toBe(7);
  });

  it("ignores blanks and is blank without values", () => {
    expect(percentile([null, 5, null, 15], 50)).toBe(10);
    expect(percentile([], 50)).toBeNull();
    expect(percentile([null, null], 50)).toBeNull();
  });
});

describe("referenceLineValue", () => {
  const values = [10, null, 30, 20, 40];
  it.each<[ReferenceLine, number | null]>([
    [{ kind: "average" }, 25],
    [{ kind: "median" }, 25],
    [{ kind: "min" }, 10],
    [{ kind: "max" }, 40],
    [{ kind: "percentile", value: 75 }, 32.5],
    [{ kind: "percentile" }, 37], // default p90
    [{ kind: "constant", value: 12.5 }, 12.5],
    [{ kind: "constant" }, null], // nothing to draw until a value is typed
  ])("%o", (line, expected) => {
    expect(referenceLineValue(line, values)).toBe(expected);
  });

  it("a statistic of no values is blank; a constant never depends on the values", () => {
    expect(referenceLineValue({ kind: "average" }, [null])).toBeNull();
    expect(referenceLineValue({ kind: "max" }, [])).toBeNull();
    expect(referenceLineValue({ kind: "constant", value: 0 }, [])).toBe(0);
  });

  it("zeros and negatives count", () => {
    expect(referenceLineValue({ kind: "average" }, [0, -10, 10, 4])).toBe(1);
    expect(referenceLineValue({ kind: "min" }, [0, -10, 10])).toBe(-10);
  });
});

describe("referenceLineLabel", () => {
  const fmt = (v: number) => `$${v.toLocaleString("en-US")}`;
  it("shows the text and the formatted value", () => {
    expect(referenceLineLabel({ kind: "constant", value: 5000, label: "Target" }, 5000, fmt)).toBe("Target · $5,000");
    expect(referenceLineLabel({ kind: "average", label: "  " }, 25, fmt)).toBe("Average · $25");
    expect(referenceLineLabel({ kind: "percentile", value: 95 }, 9, fmt)).toBe("95th percentile · $9");
    expect(referenceLineLabel({ kind: "percentile" }, 9, fmt)).toBe("90th percentile · $9");
    expect(referenceLineLabel({ kind: "percentile", value: 1 }, 9, fmt)).toBe("1st percentile · $9");
    expect(referenceLineLabel({ kind: "constant", value: 7 }, 7, fmt)).toBe("$7");
  });
});

type AnyOption = Record<string, any>;

describe("addReferenceLines", () => {
  const base = (): ChartOption => ({
    xAxis: { type: "category", data: ["a", "b", "c"] },
    yAxis: [{ type: "value" }, { type: "value" }],
    series: [
      { type: "bar", name: "Revenue", data: [10, 20, 30] },
      { type: "line", name: "Margin", yAxisIndex: 1, data: [0.1, 0.2, 0.6] },
    ],
  });
  const targets: ReferenceTarget[] = [
    { seriesIndex: 0, orientation: "horizontal", axis: { key: "yAxis", index: 0 }, values: [10, 20, 30], format: (v) => `${v}` },
    { seriesIndex: 1, orientation: "horizontal", axis: { key: "yAxis", index: 1 }, values: [0.1, 0.2, 0.6], format: (v) => `${Math.round(v * 100)}%` },
  ];

  it("draws each line as a markLine on its metric's series, with the label, colour and dash", () => {
    const option = base();
    addReferenceLines(option, [{ kind: "average", label: "Mean", color: "negative", dashed: true }, { kind: "max", metric: 1 }], defaultTheme, (m) => targets[m] ?? null);
    const series = (option as AnyOption).series as AnyOption[];
    const first = series[0]!.markLine;
    expect(first.silent).toBe(true);
    expect(first.symbol).toEqual(["none", "none"]);
    expect(first.data).toHaveLength(1);
    expect(first.data[0]).toMatchObject({ yAxis: 20, lineStyle: { type: "dashed", color: defaultTheme.negative } });
    expect(first.data[0].label.formatter).toBe("Mean · 20");
    // The label sits in a box in the card colour, so it reads cleanly where it crosses bars, points and grid lines.
    expect(first.data[0].label).toMatchObject({ backgroundColor: defaultTheme.surface, color: defaultTheme.negative });
    expect(first.data[0].label.padding).toBeDefined();
    expect(series[1]!.markLine.data[0]).toMatchObject({ yAxis: 0.6, lineStyle: { type: "solid" } });
    expect(series[1]!.markLine.data[0].label.formatter).toBe("Max · 60%");
  });

  it("puts a vertical line on the x axis (horizontal bars, a scatter's X)", () => {
    const option = base();
    addReferenceLines(option, [{ kind: "constant", value: 15 }], defaultTheme, () => ({ ...targets[0]!, orientation: "vertical", axis: { key: "xAxis", index: 0 } }));
    const line = ((option as AnyOption).series[0] as AnyOption).markLine.data[0];
    expect(line.xAxis).toBe(15);
    expect(line.yAxis).toBeUndefined();
    // Its label sits above the plot over the bare card: a halo, no box that could reach past the canvas or a top legend.
    expect(line.label.backgroundColor).toBeUndefined();
    expect(line.label.padding).toBeUndefined();
    expect(line.label.textBorderColor).toBe(defaultTheme.surface);
  });

  it("skips lines with nothing to draw, metrics that aren't there, and values a log axis can't show", () => {
    const option: ChartOption = { ...base(), yAxis: [{ type: "log" }, { type: "log" }] };
    addReferenceLines(option, [{ kind: "constant" }, { kind: "average", metric: 4 }, { kind: "constant", value: -1 }], defaultTheme, (m) => targets[m] ?? null, { logScale: true });
    const series = (option as AnyOption).series as AnyOption[];
    expect(series[0]!.markLine).toBeUndefined();
    expect(series[1]!.markLine).toBeUndefined();
  });

  it("stretches an automatic axis to reach a line above the data, and leaves it alone when the data reaches it", () => {
    const option = base();
    addReferenceLines(option, [{ kind: "constant", value: 4800 }, { kind: "constant", value: 0.5, metric: 1 }], defaultTheme, (m) => targets[m] ?? null);
    const [left, right] = (option as AnyOption).yAxis as AnyOption[];
    expect(left!.max({ min: 0, max: 30 })).toBe(5000);
    expect(left!.max({ min: 0, max: 6000 })).toBeUndefined();
    expect(right!.max({ min: 0, max: 0.6 })).toBeUndefined();
    // A line below the data: a negative line pulls the axis down; a positive one is already in view on a zero-based axis.
    const below = base();
    addReferenceLines(below, [{ kind: "constant", value: -120 }, { kind: "constant", value: 0.05, metric: 1 }], defaultTheme, (m) => targets[m] ?? null);
    const [l2, r2] = (below as AnyOption).yAxis as AnyOption[];
    expect(l2!.min({ min: 10, max: 30 })).toBe(-150);
    expect(r2!.min).toBeUndefined();
  });

  it("keeps a fixed axis range", () => {
    const option = base();
    ((option as AnyOption).yAxis as AnyOption[])[0]!.max = 25;
    addReferenceLines(option, [{ kind: "constant", value: 4800 }], defaultTheme, (m) => targets[m] ?? null);
    expect(((option as AnyOption).yAxis as AnyOption[])[0]!.max).toBe(25);
  });

  it("a scale axis (scatter) reaches down to a positive line below the data", () => {
    const option: ChartOption = { xAxis: { type: "value", scale: true }, yAxis: { type: "value", scale: true }, series: [{ type: "scatter", data: [[5, 50], [6, 60]] }] };
    addReferenceLines(option, [{ kind: "constant", value: 12, metric: 1 }], defaultTheme, () => ({ seriesIndex: 0, orientation: "horizontal", axis: { key: "yAxis", index: 0 }, values: [50, 60], format: String }));
    expect(((option as AnyOption).yAxis as AnyOption).min({ min: 50, max: 60 })).toBe(10);
  });

  it("a scale axis reaches a line at zero or below the data on either side", () => {
    const scatter = (): ChartOption => ({ xAxis: { type: "value", scale: true }, yAxis: { type: "value", scale: true }, series: [{ type: "scatter", data: [[5, 50]] }] });
    const onY = () => ({ seriesIndex: 0, orientation: "horizontal" as const, axis: { key: "yAxis" as const, index: 0 }, values: [50, 60], format: String });
    const zero = scatter();
    addReferenceLines(zero, [{ kind: "constant", value: 0, metric: 1 }], defaultTheme, onY);
    expect(((zero as AnyOption).yAxis as AnyOption).min({ min: 50, max: 60 })).toBe(0);
    // All-negative data and a line above it: the max is pulled up to a round number at or above the line.
    const negative = scatter();
    addReferenceLines(negative, [{ kind: "constant", value: -12, metric: 1 }], defaultTheme, onY);
    expect(((negative as AnyOption).yAxis as AnyOption).max({ min: -60, max: -50 })).toBe(-10);
    expect(((negative as AnyOption).yAxis as AnyOption).max({ min: -60, max: -5 })).toBeUndefined();
  });

  it("only the line's own axis decides whether it can be drawn on a log scale", () => {
    // A scatter with a logarithmic Y keeps a break-even line at X = 0 on its linear X axis.
    const option: ChartOption = { xAxis: { type: "value", scale: true }, yAxis: { type: "log" }, series: [{ type: "scatter", data: [[5, 50]] }] };
    addReferenceLines(option, [{ kind: "constant", value: 0 }, { kind: "constant", value: 0, metric: 1 }], defaultTheme, (m) =>
      m === 0
        ? { seriesIndex: 0, orientation: "vertical", axis: { key: "xAxis", index: 0 }, values: [5], format: String }
        : { seriesIndex: 0, orientation: "horizontal", axis: { key: "yAxis", index: 0 }, values: [50], format: String },
      { logScale: true },
    );
    const data = ((option as AnyOption).series[0] as AnyOption).markLine.data as AnyOption[];
    expect(data).toHaveLength(1);
    expect(data[0]!.xAxis).toBe(0);
  });

  it("rounds tiny and huge values up to a step just above them", () => {
    const stretch = (value: number) => {
      const option = base();
      addReferenceLines(option, [{ kind: "constant", value }], defaultTheme, (m) => targets[m] ?? null);
      return ((option as AnyOption).yAxis as AnyOption[])[0]!.max({ min: 0, max: value / 10 });
    };
    expect(stretch(0.0049)).toBe(0.005);
    expect(stretch(0.000098)).toBe(0.0001);
    expect(stretch(4.9e9)).toBe(5e9);
  });
});
