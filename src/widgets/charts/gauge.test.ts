import { describe, expect, it } from "vitest";
import { themeById, themes } from "../../document/themes";
import type { DataWidget, Field } from "../../document/types";
import type { ChartRendererProps } from "../types";
import {
  buildGaugeModel,
  computeDialLayout,
  gaugeBandRanges,
  gaugeColorStops,
  gaugeRange,
  gaugeTargetSource,
  gaugeValueColor,
  niceAxisInterval,
  niceCeil,
  niceGaugeMax,
} from "./gauge";

const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric" };
const quota: Field = { id: "quota", sourceName: "quota", name: "Quota", type: "number", role: "metric" };

function makeProps(overrides: Partial<ChartRendererProps> = {}, style: DataWidget["style"] = {}, withTarget = true): ChartRendererProps {
  const widget: DataWidget = {
    id: "g1",
    type: "gauge",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 6, h: 7 },
    query: {
      dimensions: [],
      metrics: withTarget ? [{ fieldId: "revenue", agg: "sum" }, { fieldId: "quota", agg: "sum" }] : [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
    },
    style,
  };
  return {
    widget,
    result: withTarget ? { columns: ["m0", "m1"], rows: [[73, 90]] } : { columns: ["m0"], rows: [[73]] },
    dimensionFields: [],
    metricFields: withTarget ? [revenue, quota] : [revenue],
    metricLabels: withTarget ? ["Revenue", "Quota"] : ["Revenue"],
    theme: themeById("clean"),
    selectedValues: [],
    width: 300,
    height: 220,
    ...overrides,
  };
}

type GaugeSeries = {
  type: string;
  min: number;
  max: number;
  radius: number;
  silent?: boolean;
  axisLine: { show?: boolean; lineStyle?: { color: [number, string][] } };
  progress: { show: boolean; itemStyle?: { color: string } };
  pointer: { show: boolean };
  data: { value: number }[];
};
type Title = { text: string };

describe("niceCeil", () => {
  it("rounds up to 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6 or 8 times a power of ten", () => {
    expect(niceCeil(73)).toBe(80);
    expect(niceCeil(1234)).toBe(1500);
    expect(niceCeil(81)).toBe(100);
    expect(niceCeil(100)).toBe(100);
    expect(niceCeil(0.73)).toBe(0.8);
    expect(niceCeil(2.2)).toBe(2.5);
    expect(niceCeil(9.1)).toBe(10);
    expect(niceCeil(0.0011)).toBe(0.0012);
  });
});

describe("niceGaugeMax", () => {
  it("is a round number at or above the largest value", () => {
    expect(niceGaugeMax(73)).toBe(80);
    expect(niceGaugeMax(1234)).toBe(1500);
    expect(niceGaugeMax(900000)).toBe(1000000);
  });
  it("rounds the span above a fixed min", () => {
    expect(niceGaugeMax(73, 50)).toBe(75);
  });
  it("never gives an empty range for a missing, zero, negative or below-min value", () => {
    expect(niceGaugeMax(null)).toBe(1);
    expect(niceGaugeMax(0)).toBe(1);
    expect(niceGaugeMax(-20)).toBe(1);
    expect(niceGaugeMax(10, 50)).toBe(100);
    expect(niceGaugeMax(-50, -40)).toBe(0);
  });
});

describe("gaugeRange", () => {
  it("defaults to 0 up to a round number above value and target", () => {
    expect(gaugeRange({}, 73, 90)).toEqual({ min: 0, max: 100 });
    expect(gaugeRange({}, 120, 90)).toEqual({ min: 0, max: 120 });
    expect(gaugeRange({}, 73, null)).toEqual({ min: 0, max: 80 });
    expect(gaugeRange({}, null, null)).toEqual({ min: 0, max: 1 });
  });
  it("uses the fixed min and max", () => {
    expect(gaugeRange({ gaugeMin: 50, gaugeMax: 200 }, 73, 90)).toEqual({ min: 50, max: 200 });
    // The span above the fixed min is rounded: 90 - 50 = 40.
    expect(gaugeRange({ gaugeMin: 50 }, 73, 90)).toEqual({ min: 50, max: 90 });
    expect(gaugeRange({ gaugeMin: 50 }, 73, 91)).toEqual({ min: 50, max: 100 });
    expect(gaugeRange({ gaugeMax: 60 }, 73, 90)).toEqual({ min: 0, max: 60 });
  });
  it("moves the default min below a fixed max at or under zero", () => {
    expect(gaugeRange({ gaugeMax: -10 }, -5, null)).toEqual({ min: -20, max: -10 });
    expect(gaugeRange({ gaugeMax: 0 }, -5, null)).toEqual({ min: -1, max: 0 });
  });
});

describe("gaugeTargetSource", () => {
  it("is the second metric when there is one, else the fixed number, else none", () => {
    const one = [{ fieldId: "revenue", agg: "sum" as const }];
    const two = [...one, { fieldId: "quota", agg: "sum" as const }];
    expect(gaugeTargetSource({ metrics: two }, { gaugeTarget: 5 })).toBe("metric");
    expect(gaugeTargetSource({ metrics: two }, {})).toBe("metric");
    expect(gaugeTargetSource({ metrics: one }, { gaugeTarget: 0 })).toBe("fixed");
    expect(gaugeTargetSource({ metrics: one }, {})).toBeNull();
  });
});

describe("gaugeBandRanges", () => {
  it("covers the range with each band from where the last ended, then the plain track", () => {
    expect(gaugeBandRanges([{ to: 50, color: "red" }, { to: 80, color: "amber" }], 0, 100)).toEqual([
      { from: 0, to: 50, color: "red" },
      { from: 50, to: 80, color: "amber" },
      { from: 80, to: 100, color: null },
    ]);
  });
  it("clamps bands to the range and drops empty ones", () => {
    expect(gaugeBandRanges([{ to: -5, color: "red" }, { to: 150, color: "amber" }], 0, 100)).toEqual([{ from: 0, to: 100, color: "amber" }]);
    expect(gaugeBandRanges([], 10, 20)).toEqual([{ from: 10, to: 20, color: null }]);
  });
  it("works below zero", () => {
    expect(gaugeBandRanges([{ to: -10, color: "red" }], -40, 10)).toEqual([
      { from: -40, to: -10, color: "red" },
      { from: -10, to: 10, color: null },
    ]);
  });
});

describe("gaugeColorStops and gaugeValueColor", () => {
  const ranges = gaugeBandRanges([{ to: 50, color: "red" }, { to: 80, color: "amber" }], 0, 100);
  it("turns ranges into ECharts colour stops", () => {
    expect(gaugeColorStops(ranges, 0, 100, "track")).toEqual([
      [0.5, "red"],
      [0.8, "amber"],
      [1, "track"],
    ]);
  });
  it("colours the value by the band it falls in, else the accent", () => {
    expect(gaugeValueColor(ranges, 30, "accent")).toBe("red");
    expect(gaugeValueColor(ranges, 50, "accent")).toBe("red");
    expect(gaugeValueColor(ranges, 73, "accent")).toBe("amber");
    expect(gaugeValueColor(ranges, 95, "accent")).toBe("accent");
    expect(gaugeValueColor([], 95, "accent")).toBe("accent");
  });
});

describe("niceAxisInterval", () => {
  it("picks equal steps that land on round numbers", () => {
    expect(niceAxisInterval(0, 1000000)).toBe(250000);
    expect(niceAxisInterval(0, 1500)).toBe(300);
    expect(niceAxisInterval(0, 80)).toBe(20);
    expect(niceAxisInterval(0, 7)).toBe(1.75);
  });
});

describe("computeDialLayout", () => {
  const base = { valueText: "73", compactValueText: "73", hasTarget: true, fontFamily: "sans-serif" };
  it("fits the arc, its labels and the text inside the card", () => {
    const l = computeDialLayout({ ...base, width: 300, height: 220 });
    expect(l.cx).toBe(150);
    expect(l.cy - l.r).toBeGreaterThanOrEqual(8);
    expect(l.cy + l.r * 0.5 + 16).toBeLessThanOrEqual(220 - 8 + 0.001);
    expect(l.r * 2).toBeLessThanOrEqual(300 - 16);
    expect(l.showTarget && l.showAxisLabels).toBe(true);
  });
  it("hides min/max labels and the target on small cards", () => {
    const l = computeDialLayout({ ...base, width: 100, height: 80 });
    expect(l.showAxisLabels).toBe(false);
    expect(l.showTarget).toBe(false);
  });
  it("shrinks the value font, then switches to the compact text, when the value is too wide", () => {
    const l = computeDialLayout({ ...base, width: 140, height: 120, valueText: "$734,000,000.00", compactValueText: "$734M" });
    expect(l.valueText).toBe("$734M");
    const roomy = computeDialLayout({ ...base, width: 600, height: 400, valueText: "$734,000.00", compactValueText: "$734K" });
    expect(roomy.valueText).toBe("$734,000.00");
  });
});

describe("buildGaugeModel", () => {
  it("draws an accent progress arc with a target tick, the value and target as text", () => {
    const model = buildGaugeModel(makeProps());
    const series = model.option.series as GaugeSeries[];
    expect(series).toHaveLength(2);
    const [main, target] = series;
    expect(main!.type).toBe("gauge");
    expect([main!.min, main!.max]).toEqual([0, 100]);
    expect(main!.progress.show).toBe(true);
    expect(main!.progress.itemStyle?.color).toBe(themeById("clean").accent);
    expect(main!.data[0]!.value).toBe(73);
    expect(target!.pointer.show).toBe(true);
    expect(target!.silent).toBe(true);
    expect(target!.data[0]!.value).toBe(90);
    const titles = (model.option.title as Title[]).map((t) => t.text);
    expect(titles).toEqual(["73", "Target 90", "0", "100"]);
    expect(model.hitTest).toBeUndefined();
  });

  it("has no target tick or text without a target metric", () => {
    const model = buildGaugeModel(makeProps({}, {}, false));
    expect(model.option.series as GaugeSeries[]).toHaveLength(1);
    expect((model.option.title as Title[]).map((t) => t.text)).toEqual(["73", "0", "80"]);
  });

  it("draws bands as a ring and colours the value by its band", () => {
    const theme = themeById("clean");
    const style: DataWidget["style"] = { gaugeBands: [{ to: 50, color: "negative" }, { to: 80, color: "warning" }] };
    const series = buildGaugeModel(makeProps({}, style)).option.series as GaugeSeries[];
    const [main, ring] = series;
    expect(main!.progress.itemStyle?.color).toBe(theme.warning);
    expect(ring!.axisLine.lineStyle?.color.map(([f, c]) => [f, c])).toEqual([
      [0.5, theme.negative],
      [0.8, theme.warning],
      [1, expect.any(String)],
    ]);
    expect(ring!.radius).toBeGreaterThan(main!.radius);
  });

  it("clamps the drawn value and target to the range but shows the real value", () => {
    const model = buildGaugeModel(makeProps({ result: { columns: ["m0", "m1"], rows: [[150, -10]] } }, { gaugeMin: 0, gaugeMax: 100 }));
    const [main, target] = model.option.series as GaugeSeries[];
    expect(main!.data[0]!.value).toBe(100);
    expect(target!.data[0]!.value).toBe(0);
    expect((model.option.title as Title[])[0]!.text).toBe("150");
  });

  it("formats with the metric's format", () => {
    const model = buildGaugeModel(makeProps({ result: { columns: ["m0", "m1"], rows: [[0.734, 0.9]] } }, { numberFormat: "percent" }));
    expect((model.option.title as Title[]).map((t) => t.text).slice(0, 2)).toEqual(["73.4%", "Target 90%"]);
  });

  it("is empty without a row or with a missing value", () => {
    expect(buildGaugeModel(makeProps({ result: { columns: ["m0", "m1"], rows: [] } })).empty).toBe(true);
    expect(buildGaugeModel(makeProps({ result: { columns: ["m0", "m1"], rows: [[null, 5]] } })).empty).toBe(true);
  });

  it("draws a bullet: band ranges behind a value bar, with a target line", () => {
    const style: DataWidget["style"] = { gaugeDisplay: "bullet", gaugeBands: [{ to: 50, color: "negative" }] };
    const option = buildGaugeModel(makeProps({ width: 380, height: 150 }, style)).option;
    const series = option.series as { type: string; stack: string; yAxisIndex: number; data: (number | null)[]; markLine?: { data: { xAxis: number }[] } }[];
    expect(series.every((s) => s.type === "bar")).toBe(true);
    const bands = series.filter((s) => s.yAxisIndex === 0);
    expect(new Set(bands.map((s) => s.stack))).toEqual(new Set(["band0", "band1"]));
    expect(bands.filter((s) => s.stack === "band0").map((s) => s.data[0])).toEqual([null, 50, null]);
    expect(bands.filter((s) => s.stack === "band1").map((s) => s.data[0])).toEqual([50, 50, null]);
    const value = series.filter((s) => s.yAxisIndex === 1);
    expect(value.map((s) => s.data[0])).toEqual([null, 73, null]);
    expect(value[1]!.markLine?.data).toEqual([{ xAxis: 90 }]);
    expect(option.xAxis).toMatchObject({ min: 0, max: 100 });
    expect((option.title as Title).text).toBe("73");
  });

  it("tooltip lists value, target and share of target", () => {
    const tooltip = buildGaugeModel(makeProps()).option.tooltip as { formatter: () => string };
    const html = tooltip.formatter();
    expect(html).toContain("Revenue");
    expect(html).toContain("Quota");
    expect(html).toContain("81%");
  });

  it("uses a fixed target when there is no target metric, in the value's format", () => {
    const model = buildGaugeModel(makeProps({}, { gaugeTarget: 130, numberFormat: "currency", currency: "USD" }, false));
    const [, target] = model.option.series as GaugeSeries[];
    expect(target!.data[0]!.value).toBe(130);
    // The range reaches a round number above value and target (73 and 130 -> 150).
    expect(target!.max).toBe(150);
    expect((model.option.title as Title[]).map((t) => t.text)).toEqual(["$73.00", "Target $130.00", "$0", "$150"]);
    const html = (model.option.tooltip as { formatter: () => string }).formatter();
    expect(html).toContain("Target");
    expect(html).toContain("56%");
  });

  it("a target metric beats the fixed target", () => {
    const model = buildGaugeModel(makeProps({}, { gaugeTarget: 500 }));
    const [, target] = model.option.series as GaugeSeries[];
    expect(target!.data[0]!.value).toBe(90);
    expect([target!.min, target!.max]).toEqual([0, 100]);
  });

  it("draws a fixed target on the bullet as its target line", () => {
    const option = buildGaugeModel(makeProps({ width: 380, height: 150 }, { gaugeDisplay: "bullet", gaugeTarget: 60 }, false)).option;
    const series = option.series as { yAxisIndex: number; markLine?: { data: { xAxis: number }[] } }[];
    expect(series.filter((s) => s.yAxisIndex === 1)[1]!.markLine?.data).toEqual([{ xAxis: 60 }]);
    expect((option.title as { subtext: string }).subtext).toBe("Target 60");
  });

  it("builds in every built-in theme, both displays", () => {
    for (const theme of themes) {
      expect(buildGaugeModel(makeProps({ theme })).empty).toBeFalsy();
      expect(buildGaugeModel(makeProps({ theme }, { gaugeDisplay: "bullet" })).empty).toBeFalsy();
    }
  });
});
