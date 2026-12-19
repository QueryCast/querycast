import { describe, expect, it } from "vitest";
import { defaultTheme } from "../../document/themes";
import type { DataWidget, Field, ScalarValue, WidgetStyle } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { buildBoxplotModel } from "./boxplot";

const region: Field = { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" };
const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", numberFormat: "currency" };

const COLS = ["__kind", "d0", "low", "q1", "median", "q3", "high", "min", "max", "n", "outlier", "__pos"];

function props(style: WidgetStyle, rows: unknown[][], selectedValues: ScalarValue[] = []): ChartRendererProps {
  const widget: DataWidget = {
    id: "w_box",
    type: "boxplot",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 24, h: 14 },
    query: { dimensions: [{ fieldId: "region" }, { fieldId: "revenue" }], metrics: [], filters: [], sort: [] },
    style,
  };
  return {
    widget,
    result: { columns: COLS, rows },
    dimensionFields: [region, revenue],
    metricFields: [],
    metricLabels: [],
    theme: defaultTheme,
    selectedValues,
    onElementClick: () => {},
    width: 600,
    height: 320,
  };
}

type AnyOption = Record<string, any>;
const opt = (o: unknown) => o as AnyOption;

const rows = [
  ["box", "West", 20, 50, 80, 110, 180, 20, 310, 40, null, 1],
  ["outlier", "West", null, null, null, null, null, null, null, null, 310, 1],
  ["box", "East", 10, 30, 55, 75, 130, 10, 130, 25, null, 2],
];

describe("buildBoxplotModel", () => {
  it("builds a boxplot series plus scatter outlier series with formatted tooltips", () => {
    const model = buildBoxplotModel(props({}, rows));
    const o = opt(model.option);
    expect(o.xAxis).toMatchObject({ type: "category", data: ["West", "East"] });
    expect(o.yAxis).toMatchObject({ type: "value", scale: true });
    expect(o.series).toHaveLength(2);
    expect(o.series[0].type).toBe("boxplot");
    expect(o.series[0].data.map((d: AnyOption) => d.value)).toEqual([
      [20, 50, 80, 110, 180],
      [10, 30, 55, 75, 130],
    ]);
    expect(o.series[1].type).toBe("scatter");
    expect(o.series[1].data.map((d: AnyOption) => d.value)).toEqual([[0, 310]]);

    const boxTip = o.tooltip.formatter({ seriesIndex: 0, dataIndex: 0 });
    expect(boxTip).toContain("West");
    expect(boxTip).toContain("Upper whisker");
    expect(boxTip).toContain("$180");
    expect(boxTip).toContain("$310");
    expect(boxTip).toContain("Median");
    expect(boxTip).toContain("Outlier values");

    const outTip = o.tooltip.formatter({ seriesIndex: 1, dataIndex: 0 });
    expect(outTip).toContain("West");
    expect(outTip).toContain("Outlier");
    expect(outTip).toContain("$310");
  });

  it("swaps axes and outlier coordinates in horizontal mode", () => {
    const o = opt(buildBoxplotModel(props({ horizontal: true }, rows)).option);
    expect(o.yAxis).toMatchObject({ type: "category", inverse: true, data: ["West", "East"] });
    expect(o.xAxis).toMatchObject({ type: "value" });
    expect(o.series[1].data[0].value).toEqual([310, 0]);
  });

  it("hit-tests both boxes and outlier points to their category and dims unselected boxes", () => {
    const model = buildBoxplotModel(props({}, rows, ["East"]));
    expect(model.hitTest!({ seriesIndex: 0, dataIndex: 0 })).toEqual({ category: "West" });
    expect(model.hitTest!({ seriesIndex: 1, dataIndex: 0 })).toEqual({ category: "West" });
    expect(model.hitTest!({ seriesIndex: 0, dataIndex: 9 })).toBeNull();

    const o = opt(model.option);
    expect(o.series[0].data[1].itemStyle.borderWidth).toBeGreaterThan(o.series[0].data[0].itemStyle.borderWidth);
  });

  it("omits the scatter series when there are no outliers and returns empty on no boxes", () => {
    const noOut = buildBoxplotModel(props({}, [rows[2]!]));
    expect(opt(noOut.option).series).toHaveLength(1);
    expect(buildBoxplotModel(props({}, [])).empty).toBe(true);
  });
});
