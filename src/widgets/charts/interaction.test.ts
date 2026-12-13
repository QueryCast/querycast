import { describe, expect, it, vi } from "vitest";
import { defaultTheme } from "../../document/themes";
import type { Field, DataWidget } from "../../document/types";
import type { ChartRendererProps } from "../types";
import {
  clampCategoryIndex,
  clampRowIndex,
  computeRowScrollTop,
  createEventDeduper,
  extractClientPoint,
  extractNativeEvent,
  isAdditiveModifier,
  isPointInPlotGrid,
  nextRowIndexForKey,
  preventNativeDefault,
  resolvePlotCategoryIndex,
  resolveRovingTabStopIndex,
  type PlotCoordinateChart,
} from "./interaction";
import { buildBarOption, buildLineOption, buildPieOption } from "./options";

describe("clampCategoryIndex", () => {
  it("rounds fractional values to the nearest category index", () => {
    expect(clampCategoryIndex(0.2, 5)).toBe(0);
    expect(clampCategoryIndex(0.5, 5)).toBe(1);
    expect(clampCategoryIndex(2.49, 5)).toBe(2);
    expect(clampCategoryIndex(2.51, 5)).toBe(3);
  });

  it("clamps out-of-range values to [0, categoryCount - 1]", () => {
    expect(clampCategoryIndex(-1, 5)).toBe(0);
    expect(clampCategoryIndex(-0.4, 5)).toBe(0);
    expect(clampCategoryIndex(5, 5)).toBe(4);
    expect(clampCategoryIndex(100, 5)).toBe(4);
    expect(clampCategoryIndex(0.8, 1)).toBe(0);
  });

  it("returns null for empty categories or non-finite values", () => {
    expect(clampCategoryIndex(0, 0)).toBeNull();
    expect(clampCategoryIndex(0, -2)).toBeNull();
    expect(clampCategoryIndex(Number.NaN, 5)).toBeNull();
    expect(clampCategoryIndex(Number.POSITIVE_INFINITY, 5)).toBeNull();
    expect(clampCategoryIndex(null, 5)).toBeNull();
    expect(clampCategoryIndex(undefined, 5)).toBeNull();
    expect(clampCategoryIndex("2", 5)).toBeNull();
  });
});

describe("resolvePlotCategoryIndex", () => {
  function makeMockChart(overrides: Partial<PlotCoordinateChart> = {}): PlotCoordinateChart {
    return {
      containPixel: vi.fn(() => true),
      convertFromPixel: vi.fn(() => 2),
      ...overrides,
    };
  }

  it("maps x-axis clicks inside the grid using xAxisIndex: 0 and point[0]", () => {
    const chart = makeMockChart({
      convertFromPixel: vi.fn(() => 3),
    });
    expect(resolvePlotCategoryIndex(chart, [145, 80], "x", 12)).toBe(3);
    expect(chart.containPixel).toHaveBeenCalledWith("grid", [145, 80]);
    expect(chart.convertFromPixel).toHaveBeenCalledWith({ xAxisIndex: 0 }, 145);
  });

  it("maps y-axis clicks inside the grid (horizontal bar) using yAxisIndex: 0 and point[1]", () => {
    const chart = makeMockChart({
      convertFromPixel: vi.fn(() => 4),
    });
    expect(resolvePlotCategoryIndex(chart, [220, 130], "y", 6)).toBe(4);
    expect(chart.containPixel).toHaveBeenCalledWith("grid", [220, 130]);
    expect(chart.convertFromPixel).toHaveBeenCalledWith({ yAxisIndex: 0 }, 130);
  });

  it("returns null when the click is outside the plot grid", () => {
    const chart = makeMockChart({
      containPixel: vi.fn(() => false),
    });
    expect(resolvePlotCategoryIndex(chart, [5, 5], "x", 12)).toBeNull();
    expect(chart.convertFromPixel).not.toHaveBeenCalled();
  });

  it("clamps edge coordinates returned by convertFromPixel and handles errors safely", () => {
    const edgeChart = makeMockChart({
      convertFromPixel: vi.fn(() => 12),
    });
    expect(resolvePlotCategoryIndex(edgeChart, [400, 100], "x", 12)).toBe(11);

    const brokenChart = makeMockChart({
      containPixel: vi.fn(() => {
        throw new Error("no grid");
      }),
    });
    expect(isPointInPlotGrid(brokenChart, [100, 100])).toBe(false);
    expect(resolvePlotCategoryIndex(brokenChart, [100, 100], "x", 12)).toBeNull();

    const convertErrorChart = makeMockChart({
      convertFromPixel: vi.fn(() => {
        throw new Error("axis missing");
      }),
    });
    expect(resolvePlotCategoryIndex(convertErrorChart, [100, 100], "x", 12)).toBeNull();
  });
});

describe("extractNativeEvent & isAdditiveModifier", () => {
  it("extracts native DOM events from ECharts/ZRender wrappers and checks modifier flags", () => {
    const nativeShift = { shiftKey: true, ctrlKey: false, metaKey: false, button: 0 };
    expect(extractNativeEvent({ event: { event: nativeShift } })).toBe(nativeShift);
    expect(isAdditiveModifier({ event: { event: nativeShift } })).toBe(true);
    expect(isAdditiveModifier({ event: { ctrlKey: true } })).toBe(true);
    expect(isAdditiveModifier({ metaKey: true })).toBe(true);
    expect(isAdditiveModifier({ shiftKey: false, ctrlKey: false, metaKey: false })).toBe(false);
    expect(isAdditiveModifier(undefined)).toBe(false);
  });

  it("extracts viewport clientX/clientY coordinates from nested ECharts/ZRender events", () => {
    expect(extractClientPoint({ event: { event: { clientX: 245, clientY: 312 } } })).toEqual({
      clientX: 245,
      clientY: 312,
    });
    expect(extractClientPoint({ event: { clientX: 10, clientY: 20 } })).toEqual({
      clientX: 10,
      clientY: 20,
    });
    expect(extractClientPoint({ clientX: 0, clientY: 0 })).toEqual({ clientX: 0, clientY: 0 });
    expect(extractClientPoint({ event: { clientX: Number.NaN, clientY: 10 } })).toBeNull();
    expect(extractClientPoint({})).toBeNull();
    expect(extractClientPoint(null)).toBeNull();
  });

  it("calls preventDefault on the underlying native event only when present", () => {
    const prevent = vi.fn();
    expect(preventNativeDefault({ event: { event: { preventDefault: prevent } } })).toBe(true);
    expect(prevent).toHaveBeenCalledTimes(1);

    const preventZr = vi.fn();
    expect(preventNativeDefault({ event: { preventDefault: preventZr } })).toBe(true);
    expect(preventZr).toHaveBeenCalledTimes(1);

    expect(preventNativeDefault({ event: {} })).toBe(false);
    expect(preventNativeDefault(undefined)).toBe(false);
  });

  it("deduplicates element and zrender events from the same interaction within a tick", async () => {
    const deduper = createEventDeduper();
    const nativeEv = { type: "contextmenu" };
    expect(deduper.isHandled(nativeEv)).toBe(false);
    deduper.markHandled(nativeEv);
    expect(deduper.isHandled(nativeEv)).toBe(true);
    expect(deduper.isHandled({ type: "other" })).toBe(true);

    await Promise.resolve();
    expect(deduper.isHandled(nativeEv)).toBe(false);
  });
});

describe("table keyboard helpers", () => {
  it("clamps row indices safely", () => {
    expect(clampRowIndex(0, 0)).toBe(-1);
    expect(clampRowIndex(3, 0)).toBe(-1);
    expect(clampRowIndex(-5, 10)).toBe(0);
    expect(clampRowIndex(4.9, 10)).toBe(4);
    expect(clampRowIndex(99, 10)).toBe(9);
    expect(clampRowIndex(Number.NaN, 10)).toBe(0);
  });

  it("computes next row index for Up/Down/Home/End/PageUp/PageDown and ignores other keys", () => {
    expect(nextRowIndexForKey(0, "ArrowDown", 10)).toBe(1);
    expect(nextRowIndexForKey(9, "ArrowDown", 10)).toBe(9);
    expect(nextRowIndexForKey(0, "ArrowUp", 10)).toBe(0);
    expect(nextRowIndexForKey(5, "ArrowUp", 10)).toBe(4);
    expect(nextRowIndexForKey(5, "Home", 10)).toBe(0);
    expect(nextRowIndexForKey(2, "End", 10)).toBe(9);
    expect(nextRowIndexForKey(2, "PageDown", 100, 8)).toBe(10);
    expect(nextRowIndexForKey(95, "PageDown", 100, 8)).toBe(99);
    expect(nextRowIndexForKey(12, "PageUp", 100, 8)).toBe(4);
    expect(nextRowIndexForKey(3, "PageUp", 100, 8)).toBe(0);
    expect(nextRowIndexForKey(3, "Enter", 10)).toBeNull();
    expect(nextRowIndexForKey(3, " ", 10)).toBeNull();
    expect(nextRowIndexForKey(3, "Tab", 10)).toBeNull();
    expect(nextRowIndexForKey(0, "ArrowDown", 0)).toBeNull();
  });

  it("resolves a single roving tab stop even when the active row is scrolled out of view", () => {
    expect(resolveRovingTabStopIndex(2, [0, 1, 2, 3, 4], 100)).toBe(2);
    expect(resolveRovingTabStopIndex(2, [40, 41, 42, 43], 100, 42)).toBe(42);
    expect(resolveRovingTabStopIndex(2, [40, 41, 42], 100)).toBe(40);
    expect(resolveRovingTabStopIndex(50, [0, 1, 2, 3, 4], 5)).toBe(4);
    expect(resolveRovingTabStopIndex(0, [], 10)).toBe(-1);
    expect(resolveRovingTabStopIndex(0, [0], 0)).toBe(-1);
  });

  it("computes scrollTop accounting for sticky header height and viewport bottom", () => {
    // Viewport 260px, header 36px -> visible body height 224px, rowHeight 34px.
    expect(
      computeRowScrollTop({
        rowIndex: 0,
        rowHeight: 34,
        headerHeight: 36,
        viewportHeight: 260,
        currentScrollTop: 0,
      }),
    ).toBe(0);

    // Row 6 ends at 7 * 34 = 238 > 224 -> must scroll down to 238 - 224 = 14.
    expect(
      computeRowScrollTop({
        rowIndex: 6,
        rowHeight: 34,
        headerHeight: 36,
        viewportHeight: 260,
        currentScrollTop: 0,
      }),
    ).toBe(14);

    // Jumping to row 9999 -> bottom 340000 - 224 = 339776.
    expect(
      computeRowScrollTop({
        rowIndex: 9999,
        rowHeight: 34,
        headerHeight: 36,
        viewportHeight: 260,
        currentScrollTop: 0,
      }),
    ).toBe(339776);

    // Scrolling up to row 5 when currentScrollTop is 500 -> aligns row 5 top right below header (5 * 34 = 170).
    expect(
      computeRowScrollTop({
        rowIndex: 5,
        rowHeight: 34,
        headerHeight: 36,
        viewportHeight: 260,
        currentScrollTop: 500,
      }),
    ).toBe(170);

    // With a 35px pinned totals footer: visibleBodyHeight = 260 - 36 - 35 = 189.
    // Row 5 ends at 6 * 34 = 204 > 189 -> must scroll down to 204 - 189 = 15 so it stays above the footer.
    expect(
      computeRowScrollTop({
        rowIndex: 5,
        rowHeight: 34,
        headerHeight: 36,
        totalsRowHeight: 35,
        viewportHeight: 260,
        currentScrollTop: 0,
      }),
    ).toBe(15);
  });
});

describe("renderer cursor defaults when dimensions are absent or onElementClick is undefined", () => {
  const revField: Field = {
    id: "revenue",
    sourceName: "revenue",
    name: "Revenue",
    type: "number",
    role: "metric",
  };
  const dimField: Field = {
    id: "region",
    sourceName: "region",
    name: "Region",
    type: "text",
    role: "dimension",
  };

  function makeNoDimProps(type: DataWidget["type"], withClick: boolean): ChartRendererProps {
    return {
      widget: {
        id: "w-nodim",
        type,
        dataSourceId: "ds",
        layout: { x: 0, y: 0, w: 6, h: 4 },
        query: {
          dimensions: [],
          metrics: [{ fieldId: "revenue", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: {},
      },
      result: { columns: ["m0"], rows: [[100]] },
      dimensionFields: [],
      metricFields: [revField],
      metricLabels: ["Revenue"],
      theme: defaultTheme,
      selectedValues: [],
      onElementClick: withClick ? () => {} : undefined,
      width: 400,
      height: 260,
    };
  }

  it("uses default cursor on bar, line, and pie when dimensions are empty even if onElementClick is passed", () => {
    expect((buildBarOption(makeNoDimProps("bar", true)).series as Array<{ cursor: string }>)[0]!.cursor).toBe("default");
    expect((buildLineOption(makeNoDimProps("line", true)).series as Array<{ cursor: string }>)[0]!.cursor).toBe("default");
    const pieSeries = buildPieOption(makeNoDimProps("pie", true)).series as Array<{
      cursor: string;
      data: Array<{ cursor: string }>;
    }>;
    expect(pieSeries[0]!.cursor).toBe("default");
    expect(pieSeries[0]!.data[0]!.cursor).toBe("default");
  });

  it("keeps Other slice in pie chart as default cursor even when onElementClick is set", () => {
    const rows = Array.from({ length: 12 }, (_, i) => [`Cat ${i + 1}`, (12 - i) * 10]);
    const props: ChartRendererProps = {
      widget: {
        id: "w-pie-other",
        type: "pie",
        dataSourceId: "ds",
        layout: { x: 0, y: 0, w: 6, h: 4 },
        query: {
          dimensions: [{ fieldId: "region" }],
          metrics: [{ fieldId: "revenue", agg: "sum" }],
          filters: [],
          sort: [],
        },
        style: {},
      },
      result: { columns: ["d0", "m0"], rows },
      dimensionFields: [dimField],
      metricFields: [revField],
      metricLabels: ["Revenue"],
      theme: defaultTheme,
      selectedValues: [],
      onElementClick: () => {},
      width: 400,
      height: 260,
    };
    const pieSeries = buildPieOption(props).series as Array<{
      data: Array<{ name: string; cursor: string }>;
    }>;
    const data = pieSeries[0]!.data;
    expect(data[0]!.cursor).toBe("pointer");
    expect(data[data.length - 1]!.name).toBe("Other");
    expect(data[data.length - 1]!.cursor).toBe("default");
  });
});
