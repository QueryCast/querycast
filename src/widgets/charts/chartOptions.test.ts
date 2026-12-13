import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { defaultTheme } from "../../document/themes";
import type { DataWidget, Field, WidgetStyle } from "../../document/types";
import { chartOptionEdits, isValidPeriodText, missingDataOptions, periodAfterTyping, savedPeriodOf } from "../../components/panel/style/ChartOptionsSection";
import { keepDraft, type SavedDraft } from "../../components/panel/style/useSavedDraft";
import type { ChartRendererProps } from "../types";
import { missingDataPolicy } from "./missingData";
import { buildBarModel, buildLineModel, computePieLayout } from "./options";

const month: Field = { id: "date", sourceName: "date", name: "Month", type: "date", role: "dimension" };
const region: Field = { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" };
const revenue: Field = { id: "revenue", sourceName: "revenue", name: "Revenue", type: "number", role: "metric" };

type ModelProps = Parameters<typeof buildLineModel>[0];

function props(type: "bar" | "line", style: WidgetStyle, rows: unknown[][], opts: { date?: boolean; breakdown?: boolean } = {}): ModelProps {
  const widget: DataWidget = {
    id: "w",
    type,
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 8, h: 6 },
    query: {
      dimensions: opts.date ? [{ fieldId: "date", granularity: "month" }] : [{ fieldId: "region" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: opts.date ? [{ column: "d0", dir: "asc" }] : [],
    },
    style,
  };
  const base: ChartRendererProps = {
    widget,
    result: { columns: ["d0", "m0"], rows },
    dimensionFields: [opts.date ? month : region],
    metricFields: [revenue],
    metricLabels: ["Revenue"],
    theme: defaultTheme,
    selectedValues: [],
    width: 600,
    height: 320,
  };
  return { ...base, clickable: true, contextMenuEnabled: false };
}

type AnyOption = Record<string, any>;
const series = (option: unknown) => (option as AnyOption).series as AnyOption[];
const values = (s: AnyOption) => (s.data as AnyOption[]).map((d) => (d && typeof d === "object" ? d.value : d));

function withSecondMetric(p: ModelProps, label = "Avg Revenue"): ModelProps {
  p.widget.query.metrics.push({ fieldId: "revenue", agg: "avg" });
  p.metricFields.push(revenue);
  p.metricLabels.push(label);
  p.result.columns.push("m1");
  return p;
}

const sparse = [
  ["2024-01-01", 10],
  ["2024-03-01", 30],
  ["2024-04-01", 40],
];

describe("missing data", () => {
  it("fills missing months and breaks the line there by default", () => {
    for (const style of [{}, { missingData: "gap" }] satisfies WidgetStyle[]) {
      const model = buildLineModel(props("line", style, sparse, { date: true }));
      expect(model.categoryCount).toBe(4);
      expect(values(series(model.option)[0]!)).toEqual([10, null, 30, 40]);
      expect(series(model.option)[0]!.connectNulls).toBe(false);
      expect(model.hitTest(1)?.category).toBe("2024-02-01");
    }
  });

  it("draws missing bars as zero by default, or leaves them empty", () => {
    expect(values(series(buildBarModel(props("bar", {}, sparse, { date: true })).option)[0]!)).toEqual([10, 0, 30, 40]);
    expect(values(series(buildBarModel(props("bar", { missingData: "gap" }, sparse, { date: true })).option)[0]!)).toEqual([10, null, 30, 40]);
    // "Connect points" saved on a line chart switched to bars draws as empty slots.
    expect(values(series(buildBarModel(props("bar", { missingData: "connect" }, sparse, { date: true })).option)[0]!)).toEqual([10, null, 30, 40]);
  });

  it("leaves a breakdown value out of a bar's tooltip where it has no row, even drawn as zero", () => {
    const p = props("bar", {}, [["A", "x", 1], ["A", "y", 2], ["B", "x", 3]]);
    p.widget.query.dimensions.push({ fieldId: "region" });
    p.dimensionFields.push(region);
    p.result.columns = ["d0", "d1", "m0"];
    const model = buildBarModel(p);
    const all = series(model.option);
    const y = all.findIndex((s) => s.name === "y");
    expect(values(all[y]!)).toEqual([2, 0]);
    const html = (model.option as AnyOption).tooltip.formatter(all.map((s, i) => ({ seriesIndex: i, dataIndex: 1, value: values(s)[1], seriesName: s.name }))) as string;
    expect(html).toContain(">x<");
    expect(html).not.toContain(">y<");
  });

  it("connects across missing months, or draws them as zero", () => {
    const connected = buildLineModel(props("line", { missingData: "connect" }, sparse, { date: true }));
    expect(series(connected.option)[0]!.connectNulls).toBe(true);
    const zero = buildBarModel(props("bar", { missingData: "zero" }, sparse, { date: true }));
    expect(values(series(zero.option)[0]!)).toEqual([10, 0, 30, 40]);
  });

  it("treats blank values as zero on a non-date chart without adding categories", () => {
    const model = buildBarModel(props("bar", { missingData: "zero" }, [["East", 5], ["West", null]]));
    expect(model.categoryCount).toBe(2);
    expect(values(series(model.option)[0]!)).toEqual([5, 0]);
  });
});

describe("log scale", () => {
  it("makes the value axis logarithmic and blanks values of 0 or less, with a note", () => {
    const model = buildBarModel(props("bar", { logScale: true }, [["A", 100], ["B", 0], ["C", -5], ["D", 1000]]));
    expect((model.option as AnyOption).yAxis.type).toBe("log");
    expect(values(series(model.option)[0]!)).toEqual([100, null, null, 1000]);
    expect(model.note).toBe("2 values ≤ 0 hidden on a log scale");
  });

  it("uses the x axis for horizontal bars", () => {
    const model = buildBarModel(props("bar", { logScale: true, horizontal: true }, [["A", 100]]));
    expect((model.option as AnyOption).xAxis.type).toBe("log");
  });

  it("is ignored for stacked values", () => {
    for (const type of ["bar", "line"] as const) {
      const p = withSecondMetric(props(type, { logScale: true, stacked: true }, [["A", 100, 10]]));
      const model = type === "bar" ? buildBarModel(p) : buildLineModel(p);
      expect((model.option as AnyOption).yAxis.type).toBe("value");
      expect(model.note).toBeNull();
    }
  });

  it("applies when Stacked was saved but only one series is left to stack", () => {
    // Stacked turned on with two metrics, then the second metric removed: nothing stacks, so the log scale works.
    expect((buildBarModel(props("bar", { logScale: true, stacked: true }, [["A", 100]])).option as AnyOption).yAxis.type).toBe("log");
    expect((buildLineModel(props("line", { logScale: true, stacked: true }, [["A", 100]])).option as AnyOption).yAxis.type).toBe("log");
  });
});

describe("legend position", () => {
  const twoSeries = (style: WidgetStyle) => {
    const p = props("bar", { ...style, showLegend: true }, [["A", 1, 2]]);
    p.widget.query.metrics.push({ fieldId: "revenue", agg: "avg" });
    p.metricFields.push(revenue);
    p.metricLabels.push("Avg Revenue");
    p.result.columns.push("m1");
    return buildBarModel(p).option as AnyOption;
  };

  it("stays at the top by default", () => {
    const option = twoSeries({});
    expect(option.legend).toMatchObject({ top: 2, left: 8 });
  });

  it("moves to the bottom and makes room in the grid", () => {
    const option = twoSeries({ legendPosition: "bottom" });
    expect(option.legend).toMatchObject({ bottom: 2, left: "center" });
    expect(option.grid.top).toBe(16);
    expect(option.grid.bottom).toBeGreaterThan(28);
  });

  it("keeps a side legend within 40% of a narrow card and cuts long names", () => {
    const p = props("bar", { showLegend: true, legendPosition: "right" }, [["A", 1, 2]]);
    p.widget.query.metrics.push({ fieldId: "revenue", agg: "avg" });
    p.metricFields.push(revenue);
    p.metricLabels = ["Enterprise Cloud Infrastructure & Managed Hosting", "Avg"];
    p.result.columns.push("m1");
    const option = buildBarModel({ ...p, width: 220 }).option as AnyOption;
    expect(option.legend.width).toBeLessThanOrEqual(88);
    expect(option.legend.textStyle).toMatchObject({ overflow: "truncate" });
  });

  it("lays out a bar chart's category labels in the width a side legend leaves", () => {
    const rows = [["North East", 1, 2], ["South West", 3, 4], ["Central Hub", 5, 6], ["Far Islands", 7, 8]];
    const build = (style: WidgetStyle, width: number) => buildBarModel({ ...withSecondMetric(props("bar", { showLegend: true, ...style }, rows)), width }).option as AnyOption;
    const label = (o: AnyOption) => ({ rotate: o.xAxis.axisLabel.rotate, width: o.xAxis.axisLabel.width, text: o.xAxis.axisLabel.formatter("Central Hub") });
    const right = build({ legendPosition: "right" }, 320);
    // The labels are laid out as on a card without the legend's column (and the 8 px gap before it).
    const narrower = build({}, 320 - right.legend.width - 8);
    expect(label(right)).toEqual(label(narrower));
    expect(label(right)).not.toEqual(label(build({}, 320)));
  });

  it("becomes a column on the right or left", () => {
    const right = twoSeries({ legendPosition: "right" });
    expect(right.legend).toMatchObject({ orient: "vertical", right: 4, top: "middle" });
    expect(right.grid.right).toBeGreaterThan(60);
    const left = twoSeries({ legendPosition: "left" });
    expect(left.legend.left).toBe(4);
  });

  it("places a pie legend where asked", () => {
    const base = { width: 480, height: 300, sliceNames: ["A", "B", "C"], showLegendOption: true, donut: false, showLabels: false, totalText: "", hasPositiveTotal: true, fontFamily: "Inter" };
    expect(computePieLayout(base).legendPosition).toBe("right");
    expect(computePieLayout({ ...base, preferred: "bottom" }).legendPosition).toBe("bottom");
    const top = computePieLayout({ ...base, preferred: "top" });
    expect(top.legendPosition).toBe("top");
    expect(top.cy).toBeGreaterThan(computePieLayout({ ...base, preferred: "bottom" }).cy);
    const left = computePieLayout({ ...base, preferred: "left" });
    expect(left.legendPosition).toBe("left");
    expect(left.cx).toBeGreaterThan(computePieLayout(base).cx);
  });
});

describe("trend lines", () => {
  const rising = [["A", 1], ["B", 2], ["C", 3], ["D", 4]];

  it("adds a dashed, silent trend line per series in its colour", () => {
    const model = buildLineModel(props("line", { trendLine: { kind: "linear" } }, rising));
    const all = series(model.option);
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ type: "line", silent: true, lineStyle: { type: "dashed" } });
    expect(all[1]!.data.map((v: number) => Math.round(v * 1000) / 1000)).toEqual([1, 2, 3, 4]);
  });

  it("draws trend lines above bars, hidden and shown with their series' legend item", () => {
    const model = buildBarModel(props("bar", { trendLine: { kind: "linear" }, showLegend: true }, rising));
    const all = series(model.option);
    expect(all[1]!.z).toBeGreaterThan(2);
    // ECharts' legend toggles every series of a name: the trend shares its series' name, and has no legend item of its own.
    expect(all[1]!.name).toBe(all[0]!.name);
    expect((model.option as AnyOption).legend.data).toEqual(["Revenue"]);
  });

  it("keeps the category header in the tooltip when only trend rows are left", () => {
    const model = buildLineModel(props("line", { trendLine: { kind: "linear" } }, rising));
    const html = (model.option as AnyOption).tooltip.formatter([{ seriesIndex: 1, dataIndex: 1, value: 2, seriesName: "Revenue" }]) as string;
    expect(html).toContain(">B<");
    expect(html).toContain("linear trend");
  });

  it("counts left-out values across every series", () => {
    const p = props("bar", { trendLine: { kind: "exponential" } }, [["A", 1, 0], ["B", 0, 3], ["C", 4, 5]]);
    p.widget.query.metrics.push({ fieldId: "revenue", agg: "avg" });
    p.metricFields.push(revenue);
    p.metricLabels.push("Avg Revenue");
    p.result.columns.push("m1");
    expect(buildBarModel(p).note).toBe("The exponential trend leaves out 2 values ≤ 0");
  });

  it("lists the trend value in the tooltip after the series' own rows", () => {
    const model = buildLineModel(props("line", { trendLine: { kind: "linear" } }, rising));
    const html = (model.option as AnyOption).tooltip.formatter([
      { seriesIndex: 0, dataIndex: 1, value: 2, seriesName: "Revenue" },
      { seriesIndex: 1, dataIndex: 1, value: 2, seriesName: "Revenue" },
    ]) as string;
    expect(html).toContain("linear trend");
    expect(html.indexOf(">B<")).toBeLessThan(html.indexOf("linear trend"));
  });

  it("is not drawn with a breakdown", () => {
    const p = props("bar", { trendLine: { kind: "linear" } }, [["A", "x", 1], ["B", "x", 2]]);
    p.widget.query.dimensions.push({ fieldId: "region" });
    p.dimensionFields.push(region);
    p.result.columns = ["d0", "d1", "m0"];
    const model = buildBarModel(p);
    expect(series(model.option).some((s) => s.silent)).toBe(false);
  });

  it("says how many values an exponential trend left out", () => {
    const model = buildBarModel(props("bar", { trendLine: { kind: "exponential" } }, [["A", 1], ["B", 0], ["C", 4]]));
    expect(model.note).toBe("The exponential trend leaves out 1 value ≤ 0");
  });
});

describe("style edits", () => {
  it("each option removes its key at the default", () => {
    const style: WidgetStyle = {};
    chartOptionEdits.legendPosition(style, "right");
    chartOptionEdits.logScale(style, true);
    chartOptionEdits.missingData(style, "line", "zero");
    chartOptionEdits.trendLine(style, "movingAverage");
    expect(style).toEqual({ legendPosition: "right", logScale: true, missingData: "zero", trendLine: { kind: "movingAverage" } });
    chartOptionEdits.legendPosition(style, "auto");
    chartOptionEdits.logScale(style, false);
    chartOptionEdits.missingData(style, "line", "gap");
    chartOptionEdits.trendLine(style, "none");
    expect(style).toEqual({});
  });

  it("saves a missing-data policy unless it is the chart type's default, and shows a saved one as the type draws it", () => {
    const style: WidgetStyle = {};
    chartOptionEdits.missingData(style, "bar", "zero");
    expect(style).toEqual({});
    chartOptionEdits.missingData(style, "bar", "gap");
    expect(style).toEqual({ missingData: "gap" });
    expect(missingDataPolicy("line", undefined)).toBe("gap");
    expect(missingDataPolicy("bar", undefined)).toBe("zero");
    expect(missingDataPolicy("area", undefined)).toBe("gap");
    expect(missingDataPolicy("combo", undefined)).toBe("gap");
    // Every policy shown is one of the type's choices, so the select never falls back to its placeholder.
    for (const type of ["bar", "line", "area", "combo"] as const) {
      for (const saved of [undefined, "gap", "zero", "connect"] as const) {
        expect(missingDataOptions(type).map((o) => o.value)).toContain(missingDataPolicy(type, saved));
      }
    }
  });

  describe("the Period box across typing, undo and redo", () => {
    function box(initial: WidgetStyle) {
      const history: WidgetStyle[] = [structuredClone(initial)];
      let at = 0;
      const scope = "w:trendPeriod";
      let draft: SavedDraft<string> | null = null;
      const render = () => {
        const saved = savedPeriodOf(history[at]!);
        draft = keepDraft(draft, scope, JSON.stringify(saved));
        return draft ? draft.value : (saved ?? "");
      };
      return {
        type(text: string) {
          draft = { scope, saved: JSON.stringify(periodAfterTyping(text, savedPeriodOf(history[at]!))), value: text };
          // As the document store does: an edit that assigns nothing returns the same object, and records no step.
          const next = produce(history[at]!, (st) => void chartOptionEdits.trendPeriod(st, text));
          if (next !== history[at]) history.splice(++at, Infinity, next);
          return render();
        },
        pick(kind: Parameters<typeof chartOptionEdits.trendLine>[1]) {
          const next = structuredClone(history[at]!);
          chartOptionEdits.trendLine(next, kind);
          history.splice(++at, Infinity, next);
          return render();
        },
        undo: () => ((at = Math.max(0, at - 1)), render()),
        redo: () => ((at = Math.min(history.length - 1, at + 1)), render()),
        steps: () => history.length - 1,
      };
    }

    it("default → 14 → undo → redo", () => {
      const b = box({ trendLine: { kind: "movingAverage" } });
      expect(b.type("14")).toBe("14");
      expect(b.undo()).toBe("");
      expect(b.redo()).toBe("14");
    });

    it("14 → 20 → undo → redo", () => {
      const b = box({ trendLine: { kind: "movingAverage", period: 14 } });
      expect(b.type("20")).toBe("20");
      expect(b.undo()).toBe("14");
      expect(b.redo()).toBe("20");
    });

    it("an invalid entry stays while typing, but never comes back after undo and redo", () => {
      const b = box({ trendLine: { kind: "movingAverage" } });
      b.type("14");
      expect(b.type("1")).toBe("1");
      expect(b.undo()).toBe("");
      expect(b.redo()).toBe("14");
    });

    it("an invalid entry is dropped when the trend line changes and comes back as a moving average", () => {
      const b = box({});
      expect(b.pick("movingAverage")).toBe("");
      expect(b.type("1")).toBe("1");
      expect(b.undo()).toBe("");
      expect(b.redo()).toBe("");
      expect(b.pick("linear")).toBe("");
      expect(b.pick("movingAverage")).toBe("");
    });

    it("records no undo step for invalid text, or for retyping the saved period", () => {
      const b = box({ trendLine: { kind: "movingAverage", period: 14 } });
      b.type("1");
      b.type("14");
      expect(b.steps()).toBe(0);
      const d = box({ trendLine: { kind: "movingAverage" } });
      d.type("1");
      d.type("");
      expect(d.steps()).toBe(0);
    });
  });

  it("flags period text that can't be saved, and says which period typing leaves saved", () => {
    expect(["", " ", "2", " 14 ", "365"].every(isValidPeriodText)).toBe(true);
    expect(["1", "366", "7.5", "abc"].some(isValidPeriodText)).toBe(false);
    expect(periodAfterTyping(" 14 ", "")).toBe("14");
    expect(periodAfterTyping("", "14")).toBe("");
    expect(periodAfterTyping("1", "14")).toBe("14");
    expect(periodAfterTyping("14", null)).toBeNull();
  });

  it("saves a moving average period only when it is valid", () => {
    const style: WidgetStyle = { trendLine: { kind: "movingAverage" } };
    expect(chartOptionEdits.trendPeriod(style, "14")).toBe(true);
    expect(style.trendLine).toEqual({ kind: "movingAverage", period: 14 });
    expect(chartOptionEdits.trendPeriod(style, "1")).toBe(false);
    expect(chartOptionEdits.trendPeriod(style, "abc")).toBe(false);
    expect(style.trendLine).toEqual({ kind: "movingAverage", period: 14 });
    expect(chartOptionEdits.trendPeriod(style, "")).toBe(true);
    expect(style.trendLine).toEqual({ kind: "movingAverage" });
  });
});
