import { describe, expect, it } from "vitest";
import { themeById, themes } from "../../document/themes";
import type { DataWidget, Field } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { buildFunnelModel, formatShare, labelColorOn, percentOfFirst, percentOfPrevious } from "./funnel";
import { DIMMED_OPACITY } from "./options";

const stage: Field = { id: "stage", sourceName: "stage", name: "Stage", type: "text", role: "dimension" };
const users: Field = { id: "users", sourceName: "users", name: "Users", type: "number", role: "metric" };

function makeProps(overrides: Partial<ChartRendererProps> = {}, style: DataWidget["style"] = {}): ChartRendererProps {
  const widget: DataWidget = {
    id: "f1",
    type: "funnel",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 8, h: 9 },
    query: { dimensions: [{ fieldId: "stage" }], metrics: [{ fieldId: "users", agg: "sum" }], filters: [], sort: [] },
    style,
  };
  return {
    widget,
    result: {
      columns: ["d0", "m0"],
      rows: [
        ["Visit", 1000],
        ["Sign up", 400],
        ["Pay", 50],
      ],
    },
    dimensionFields: [stage],
    metricFields: [users],
    metricLabels: ["Users"],
    theme: themeById("clean"),
    selectedValues: [],
    width: 480,
    height: 300,
    ...overrides,
  };
}

type FunnelData = { name: string; value: number; itemStyle: { color: string; opacity: number }; label: { show: boolean } };
const seriesOf = (props: ChartRendererProps) => {
  const series = (buildFunnelModel(props).option.series as Record<string, unknown>[])[0]!;
  return series as { type: string; sort: string; data: FunnelData[]; label: { formatter: (p: { dataIndex: number; name: string }) => string } };
};

describe("percentOfFirst", () => {
  it("divides each stage by the first", () => {
    expect(percentOfFirst([200, 100, 50, null])).toEqual([1, 0.5, 0.25, null]);
  });
  it("has no percentages when the first stage is 0 or missing", () => {
    expect(percentOfFirst([0, 10])).toEqual([null, null]);
    expect(percentOfFirst([null, 10])).toEqual([null, null]);
    expect(percentOfFirst([])).toEqual([]);
  });
});

describe("percentOfPrevious", () => {
  it("divides each stage by the one before; the first has none", () => {
    expect(percentOfPrevious([200, 100, 25])).toEqual([null, 0.5, 0.25]);
  });
  it("skips stages after a 0 or missing stage", () => {
    expect(percentOfPrevious([10, 0, 5, null, 3])).toEqual([null, 0, null, null, null]);
  });
});

describe("formatShare", () => {
  it("rounds to whole percents from 10% and keeps one decimal below", () => {
    expect(formatShare(1)).toBe("100%");
    expect(formatShare(0.274)).toBe("27%");
    expect(formatShare(0.069)).toBe("6.9%");
    expect(formatShare(0.05)).toBe("5%");
    expect(formatShare(0)).toBe("0%");
  });
});

describe("labelColorOn", () => {
  it("picks the theme's dark or light end, whichever contrasts with the fill", () => {
    const clean = themeById("clean");
    const midnight = themeById("midnight");
    expect(labelColorOn("#1d4ed8", clean)).toBe(clean.surface);
    expect(labelColorOn("#fde68a", clean)).toBe(clean.text);
    expect(labelColorOn("#1d4ed8", midnight)).toBe(midnight.text);
    expect(labelColorOn("#fde68a", midnight)).toBe(midnight.surface);
    // A mid-tone fill gets whichever end contrasts more: dark text on the contrast theme's pink.
    expect(labelColorOn("#cc79a7", themeById("contrast"))).toBe(themeById("contrast").text);
  });
});

describe("buildFunnelModel", () => {
  it("names stages by their field's format (a percent dimension shows percents)", () => {
    const discount: Field = { id: "stage", sourceName: "discount", name: "Discount", type: "number", role: "dimension", semantic: "percent" };
    const props = makeProps({ dimensionFields: [discount], result: { columns: ["d0", "m0"], rows: [[0.05, 1000], [0.1, 400]] } });
    expect(seriesOf(props).data.map((d) => d.name)).toEqual(["5%", "10%"]);
  });

  it("draws stages in query order with palette colours", () => {
    const series = seriesOf(makeProps());
    expect(series.type).toBe("funnel");
    expect(series.sort).toBe("none");
    expect(series.data.map((d) => d.name)).toEqual(["Visit", "Sign up", "Pay"]);
    expect(series.data.map((d) => d.value)).toEqual([1000, 400, 50]);
    const palette = themeById("clean").palette;
    expect(series.data.map((d) => d.itemStyle.color)).toEqual(palette.slice(0, 3));
  });

  it("labels show the stage name, and with data labels on the value and share of the first stage", () => {
    expect(seriesOf(makeProps()).label.formatter({ dataIndex: 1, name: "Sign up" })).toBe("Sign up");
    const labelled = seriesOf(makeProps({}, { showLabels: true }));
    expect(labelled.label.formatter({ dataIndex: 1, name: "Sign up" })).toBe("{name|Sign up}\n400 · 40%");
    expect(labelled.label.formatter({ dataIndex: 2, name: "Pay" })).toBe("{name|Pay}\n50 · 5%");
  });

  it("puts the label on one line when stages are short, and hides labels when they would overlap", () => {
    const short = seriesOf(makeProps({ height: 90 }, { showLabels: true }));
    expect(short.label.formatter({ dataIndex: 0, name: "Visit" })).toBe("Visit · 1K · 100%");
    const tiny = seriesOf(makeProps({ height: 40 }, { showLabels: true }));
    expect(tiny.data.every((d) => !d.label.show)).toBe(true);
  });

  it("omits the share when the first stage is 0", () => {
    const series = seriesOf(makeProps({ result: { columns: ["d0", "m0"], rows: [["A", 0], ["B", 5]] } }, { showLabels: true }));
    expect(series.label.formatter({ dataIndex: 1, name: "B" })).toBe("{name|B}\n5");
  });

  it("dims stages that are not selected", () => {
    const series = seriesOf(makeProps({ selectedValues: ["Sign up"] }));
    expect(series.data.map((d) => d.itemStyle.opacity)).toEqual([DIMMED_OPACITY, 1, DIMMED_OPACITY]);
  });

  it("maps a click on a stage to its raw d0 value", () => {
    const model = buildFunnelModel(makeProps());
    expect(model.hitTest?.({ dataIndex: 2, seriesIndex: 0 })).toEqual({ category: "Pay" });
    expect(model.hitTest?.({ dataIndex: 5, seriesIndex: 0 })).toBeNull();
  });

  it("is empty without rows or a dimension", () => {
    expect(buildFunnelModel(makeProps({ result: { columns: ["d0", "m0"], rows: [] } })).empty).toBe(true);
  });

  it("tooltip shows the value, share of first and share of previous, HTML-escaped", () => {
    const props = makeProps({ result: { columns: ["d0", "m0"], rows: [["<b>Visit</b>", 1000], ["Sign up", 400]] } });
    const tooltip = buildFunnelModel(props).option.tooltip as { formatter: (p: unknown) => string };
    const first = tooltip.formatter({ dataIndex: 0, color: "#000" });
    expect(first).toContain("&lt;b&gt;Visit&lt;/b&gt;");
    expect(first).not.toContain("% of first");
    const second = tooltip.formatter({ dataIndex: 1, color: "#000" });
    expect(second).toContain("% of first");
    expect(second).toContain("40%");
    expect(second).toContain("% of previous");
  });

  it("builds in every built-in theme", () => {
    for (const theme of themes) expect(buildFunnelModel(makeProps({ theme })).empty).toBeFalsy();
  });
});
