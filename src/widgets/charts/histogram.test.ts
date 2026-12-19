import { describe, expect, it } from "vitest";
import { defaultTheme } from "../../document/themes";
import type { DataWidget, Field, NumericRange, WidgetStyle } from "../../document/types";
import type { ChartRendererProps } from "../types";
import { buildHistogramModel } from "./histogram";

const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric", numberFormat: "currency" };
const region: Field = { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" };

const BASE_COLS = ["bin", "bin_start", "bin_end", "m0", "bin_step", "bin_origin", "bin_count", "null_count"];
const BD_COLS = ["bin", "bin_start", "bin_end", "d1", "m0", "bin_step", "bin_origin", "bin_count", "null_count"];

function props(
  style: WidgetStyle,
  rows: unknown[][],
  opts: { breakdown?: boolean; selectedRange?: NumericRange | null; otherCol?: boolean } = {},
): ChartRendererProps {
  const dims = opts.breakdown ? [revenue, region] : [revenue];
  const cols = opts.breakdown
    ? opts.otherCol
      ? ["bin", "bin_start", "bin_end", "d1", "m0", "other", "bin_step", "bin_origin", "bin_count", "null_count"]
      : BD_COLS
    : BASE_COLS;
  const widget: DataWidget = {
    id: "w_hist",
    type: "histogram",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 24, h: 14 },
    query: { dimensions: dims.map((d) => ({ fieldId: d.id })), metrics: [], filters: [], sort: [] },
    style,
  };
  return {
    widget,
    result: { columns: cols, rows },
    dimensionFields: dims,
    metricFields: [],
    metricLabels: [],
    theme: defaultTheme,
    selectedValues: [],
    selectedRange: opts.selectedRange ?? null,
    onElementRangeClick: () => {},
    width: 600,
    height: 320,
  };
}

type AnyOption = Record<string, any>;
const opt = (o: unknown) => o as AnyOption;

describe("buildHistogramModel", () => {
  it("fills empty interior bins with zero and produces exact half-open ranges except the last bin", () => {
    const model = buildHistogramModel(
      props({}, [
        [0, 0, 10, 5, 10, 0, 4, 2],
        [2, 20, 30, 8, 10, 0, 4, 2],
        [3, 30, 40, 3, 10, 0, 4, 2],
      ]),
    );
    const o = opt(model.option);
    expect(o.xAxis.data).toEqual(["$0–$10", "$10–$20", "$20–$30", "$30–$40"]);
    expect(o.series[0].data.map((d: AnyOption) => d.value)).toEqual([5, 0, 8, 3]);
    expect(model.note).toBe("2 blank values left out");
    expect(model.hitTest!({ seriesIndex: 0, dataIndex: 0 })).toEqual({
      category: null,
      range: { from: 0, to: 10, toExclusive: true },
    });
    expect(model.hitTest!({ seriesIndex: 0, dataIndex: 3 })).toEqual({
      category: null,
      range: { from: 30, to: 40 },
    });
  });

  it("handles constant single-value data cleanly", () => {
    const model = buildHistogramModel(props({}, [[0, 42, 42, 7, 0, 42, 1, 0]]));
    const o = opt(model.option);
    expect(o.xAxis.data).toEqual(["$42"]);
    expect(model.hitTest!({ seriesIndex: 0, dataIndex: 0 })).toEqual({
      category: null,
      range: { from: 42, to: 42 },
    });
  });

  it("highlights only the bin whose edges match the range filter, and dims nothing once bins have moved", () => {
    const rows = [
      [0, 0, 10, 5, 10, 0, 3, 0],
      [1, 10, 20, 9, 10, 0, 3, 0],
      [2, 20, 30, 4, 10, 0, 3, 0],
    ];
    const exact = buildHistogramModel(props({}, rows, { selectedRange: { from: 10, to: 20, toExclusive: true } }));
    expect(opt(exact.option).series[0].data.map((d: AnyOption) => d.itemStyle.opacity)).toEqual([0.25, 1, 0.25]);

    const shifted = buildHistogramModel(props({}, rows, { selectedRange: { from: 10, to: 18, toExclusive: true } }));
    expect(opt(shifted.option).series[0].data.map((d: AnyOption) => d.itemStyle.opacity)).toEqual([0.92, 0.92, 0.92]);
  });

  it("keeps exact unrounded SQL bounds for filters, distinct labels near 1e15, and worded empty notes", () => {
    const nonRound = buildHistogramModel({
      ...props({}, []),
      result: {
        columns: ["bin", "bin_start", "bin_end", "m0", "bin_step", "bin_origin", "bin_count", "null_count", "bin_min", "bin_max"],
        rows: [
          [0, 0.12345678901276, 0.41152263304132, 1, 0.28806584402856, 0.12345678901276, 3, 0, 0.12345678901276, 0.98765432109844],
          [1, 0.41152263304132, 0.69958847706988, 1, 0.28806584402856, 0.12345678901276, 3, 0, 0.12345678901276, 0.98765432109844],
          [2, 0.69958847706988, 0.98765432109844, 1, 0.28806584402856, 0.12345678901276, 3, 0, 0.12345678901276, 0.98765432109844],
        ],
      },
    });
    expect(nonRound.hitTest!({ seriesIndex: 0, dataIndex: 0 })!.range).toEqual({
      from: 0.12345678901276,
      to: 0.41152263304132,
      toExclusive: true,
    });
    expect(nonRound.hitTest!({ seriesIndex: 0, dataIndex: 2 })!.range).toEqual({
      from: 0.69958847706988,
      to: 0.98765432109844,
    });

    const hugeVals = buildHistogramModel(
      props({}, [
        [0, 1e15, 1e15 + 10, 1, 10, 1e15, 2, 0],
        [1, 1e15 + 10, 1e15 + 20, 1, 10, 1e15, 2, 0],
      ]),
    );
    expect(opt(hugeVals.option).xAxis.data[0]).not.toBe(opt(hugeVals.option).xAxis.data[1]);

    const allNull = buildHistogramModel(props({}, [[null, null, null, null, 0, 0, 0, 7]]));
    expect(allNull.empty).toBe(true);
    expect(allNull.note).toBe("All 7 values are blank");

    const tooMany = buildHistogramModel(props({}, [[null, null, null, null, 1e-9, 0, 10001, 0]]));
    expect(tooMany.empty).toBe(true);
    expect(tooMany.note).toContain("over 10,000 bins");
  });

  it("renders stacked or overlaid series with a breakdown dimension and preserves Others", () => {
    const rows = [
      [0, 0, 50, "West", 10, false, 50, 0, 2, 0],
      [0, 0, 50, "East", 6, false, 50, 0, 2, 0],
      [1, 50, 100, null, 4, true, 50, 0, 2, 0],
    ];
    const stacked = buildHistogramModel(props({ showLegend: true }, rows, { breakdown: true, otherCol: true }));
    const so = opt(stacked.option);
    expect(so.series.map((s: AnyOption) => s.name)).toEqual(["West", "East", "Others"]);
    expect(so.series.every((s: AnyOption) => s.stack === "hist")).toBe(true);
    expect(so.legend.show).toBe(true);
    expect(stacked.hitTest!({ seriesIndex: 0, dataIndex: 0 })).toEqual({
      category: null,
      range: { from: 0, to: 50, toExclusive: true },
      breakdown: "West",
    });
    // Others has no breakdown value for filtering.
    expect(stacked.hitTest!({ seriesIndex: 2, dataIndex: 1 })).toEqual({
      category: null,
      range: { from: 50, to: 100 },
    });

    const overlaid = buildHistogramModel(
      props({ showLegend: true, histogramDisplay: "overlaid" }, rows, { breakdown: true, otherCol: true }),
    );
    const oo = opt(overlaid.option);
    expect(oo.series.every((s: AnyOption) => s.stack === undefined && s.barGap === "-100%")).toBe(true);
  });

  it("shows a bin cap note when totalBins exceeds MAX_HISTOGRAM_BINS and returns empty for 0 rows", () => {
    const capped = buildHistogramModel(props({}, [[0, 0, 1, 2, 1, 0, 350, 0]]));
    expect(capped.note).toContain("Showing first 200 of 350 bins");
    expect(buildHistogramModel(props({}, [])).empty).toBe(true);
  });
});
