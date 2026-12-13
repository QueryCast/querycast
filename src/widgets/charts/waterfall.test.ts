import { describe, expect, it } from "vitest";
import { themeById, themes } from "../../document/themes";
import type { DataWidget, Field } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { DIMMED_OPACITY } from "./options";
import { buildWaterfallModel, stackPieces, waterfallSteps } from "./waterfall";

const month: Field = { id: "month", sourceName: "month", name: "Month", type: "text", role: "dimension" };
const profit: Field = { id: "profit", sourceName: "profit", name: "Profit", type: "number", role: "metric" };

function makeProps(overrides: Partial<ChartRendererProps> = {}, style: DataWidget["style"] = {}): ChartRendererProps {
  const widget: DataWidget = {
    id: "w1",
    type: "waterfall",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 9 },
    query: { dimensions: [{ fieldId: "month" }], metrics: [{ fieldId: "profit", agg: "sum" }], filters: [], sort: [] },
    style,
  };
  return {
    widget,
    result: {
      columns: ["d0", "m0"],
      rows: [
        ["Jan", 100],
        ["Feb", -30],
        ["Mar", null],
        ["Apr", 50],
      ],
    },
    dimensionFields: [month],
    metricFields: [profit],
    metricLabels: ["Profit"],
    theme: themeById("clean"),
    selectedValues: [],
    width: 480,
    height: 300,
    ...overrides,
  };
}

type Bar = { value: number | null; itemStyle: { color: string; opacity: number }; label: { show: boolean; formatter?: () => string } };
const seriesOf = (props: ChartRendererProps) =>
  buildWaterfallModel(props).option.series as { name: string; stack: string; silent?: boolean; itemStyle?: { color: string }; data: (Bar | number | null)[] }[];

describe("waterfallSteps", () => {
  it("starts each step where the previous one ended and ends with a total", () => {
    expect(waterfallSteps([100, -30, 50])).toEqual([
      { start: 0, end: 100, delta: 100, kind: "increase" },
      { start: 100, end: 70, delta: -30, kind: "decrease" },
      { start: 70, end: 120, delta: 50, kind: "increase" },
      { start: 0, end: 120, delta: 120, kind: "total" },
    ]);
  });

  it("treats a missing value as no change", () => {
    expect(waterfallSteps([10, null, 5])).toEqual([
      { start: 0, end: 10, delta: 10, kind: "increase" },
      { start: 10, end: 10, delta: 0, kind: "increase" },
      { start: 10, end: 15, delta: 5, kind: "increase" },
      { start: 0, end: 15, delta: 15, kind: "total" },
    ]);
  });

  it("handles all-negative values and a negative total", () => {
    expect(waterfallSteps([-10, -5])).toEqual([
      { start: 0, end: -10, delta: -10, kind: "decrease" },
      { start: -10, end: -15, delta: -5, kind: "decrease" },
      { start: 0, end: -15, delta: -15, kind: "total" },
    ]);
  });

  it("crosses zero", () => {
    const steps = waterfallSteps([20, -50, 40], { total: false });
    expect(steps.map((s) => [s.start, s.end])).toEqual([
      [0, 20],
      [20, -30],
      [-30, 10],
    ]);
  });

  it("leaves the total out when asked", () => {
    expect(waterfallSteps([1, 2], { total: false }).map((s) => s.kind)).toEqual(["increase", "increase"]);
    expect(waterfallSteps([], { total: false })).toEqual([]);
  });
});

describe("stackPieces", () => {
  it("floats a bar above zero on an invisible base", () => {
    expect(stackPieces(100, 70)).toEqual({ base: 70, up: 30, down: null });
    expect(stackPieces(0, 40)).toEqual({ base: null, up: 40, down: null });
  });
  it("hangs a bar below zero from an invisible base", () => {
    expect(stackPieces(-10, -15)).toEqual({ base: -10, up: null, down: -5 });
    expect(stackPieces(0, -15)).toEqual({ base: null, up: null, down: -15 });
  });
  it("splits a bar that crosses zero into the parts above and below", () => {
    expect(stackPieces(20, -30)).toEqual({ base: null, up: 20, down: -30 });
  });
});

describe("buildWaterfallModel", () => {
  it("stacks an invisible base under the visible parts, with a total bar by default", () => {
    const [base, up, down] = seriesOf(makeProps());
    expect(base!.silent).toBe(true);
    expect(base!.itemStyle?.color).toBe("transparent");
    expect(base!.data).toEqual([null, 70, 70, 70, null]);
    expect((up!.data as Bar[]).map((d) => d.value)).toEqual([100, 30, 0, 50, 120]);
    expect((down!.data as Bar[]).map((d) => d.value)).toEqual([null, null, null, null, null]);
    expect(new Set([base!.stack, up!.stack, down!.stack]).size).toBe(1);
    const xAxis = buildWaterfallModel(makeProps()).option.xAxis as { data: string[] };
    expect(xAxis.data).toEqual(["Jan", "Feb", "Mar", "Apr", "Total"]);
  });

  it("colours increases, decreases and the total from the theme", () => {
    const theme = themeById("clean");
    const up = seriesOf(makeProps())[1]!.data as Bar[];
    expect(up.map((d) => d.itemStyle.color)).toEqual([theme.positive, theme.negative, theme.positive, theme.positive, theme.accent]);
  });

  it("leaves the total out when the style turns it off", () => {
    const model = buildWaterfallModel(makeProps({}, { waterfallTotal: false }));
    expect((model.option.xAxis as { data: string[] }).data).toEqual(["Jan", "Feb", "Mar", "Apr"]);
  });

  it("maps clicks on real bars only, not the base or the total", () => {
    const model = buildWaterfallModel(makeProps());
    expect(model.hitTest?.({ dataIndex: 1, seriesIndex: 1 })).toEqual({ category: "Feb" });
    expect(model.hitTest?.({ dataIndex: 1, seriesIndex: 2 })).toEqual({ category: "Feb" });
    expect(model.hitTest?.({ dataIndex: 1, seriesIndex: 0 })).toBeNull();
    expect(model.hitTest?.({ dataIndex: 4, seriesIndex: 1 })).toBeNull();
  });

  it("labels each bar's change at its far end, and the total with its value", () => {
    const [, up, down] = seriesOf(makeProps({ result: { columns: ["d0", "m0"], rows: [["A", 20], ["B", -50], ["C", null]] } }, { showLabels: true }));
    const upBars = up!.data as Bar[];
    const downBars = down!.data as Bar[];
    expect(upBars[0]!.label.formatter?.()).toBe("+20");
    // B runs from 20 to -30: its label sits on the part below zero.
    expect(upBars[1]!.label.show).toBe(false);
    expect(downBars[1]!.label.formatter?.()).toBe("−50");
    // A missing value has no label.
    expect(upBars[2]!.label.show).toBe(false);
    expect(downBars[3]!.label.formatter?.()).toBe("−30");
  });

  it("dims bars that are not selected", () => {
    const up = seriesOf(makeProps({ selectedValues: ["Feb"] }))[1]!.data as Bar[];
    expect(up.map((d) => d.itemStyle.opacity)).toEqual([DIMMED_OPACITY, 1, DIMMED_OPACITY, DIMMED_OPACITY, DIMMED_OPACITY]);
  });

  it("tooltip shows the change and the running total, HTML-escaped", () => {
    const props = makeProps({ result: { columns: ["d0", "m0"], rows: [["<b>", 100], ["Feb", -30]] } });
    const tooltip = buildWaterfallModel(props).option.tooltip as { formatter: (p: unknown) => string };
    const feb = tooltip.formatter([{ dataIndex: 1 }]);
    expect(feb).toContain("-30");
    expect(feb).toContain("Running total");
    expect(feb).toContain("70");
    expect(tooltip.formatter([{ dataIndex: 0 }])).toContain("&lt;b&gt;");
    expect(tooltip.formatter([{ dataIndex: 2 }])).toContain("Total");
  });

  it("is empty without rows", () => {
    expect(buildWaterfallModel(makeProps({ result: { columns: ["d0", "m0"], rows: [] } })).empty).toBe(true);
  });

  it("builds in every built-in theme", () => {
    for (const theme of themes) expect(buildWaterfallModel(makeProps({ theme })).empty).toBeFalsy();
  });
});
