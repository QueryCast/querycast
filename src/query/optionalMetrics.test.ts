import { describe, expect, it } from "vitest";
import type { DataWidget, MetricRef, WidgetType } from "../document/types";
import {
  activeMetricKeys,
  availableMetrics,
  defaultMetricKeys,
  hasOptionalMetrics,
  isSingleMetricChart,
  MAX_OPTIONAL_METRICS,
  maxShownMetrics,
  parseMetricKey,
  pruneMetricChoice,
  remapSortForMetricChoice,
  shownMetrics,
  supportsOptionalMetrics,
  toggleMetric,
} from "./optionalMetrics";

const m = (fieldId: string, agg: MetricRef["agg"] = "sum"): MetricRef => ({ fieldId, agg });

function makeWidget(type: DataWidget["type"], metrics: MetricRef[], optionalMetrics?: MetricRef[]): DataWidget {
  return {
    id: "w1",
    type,
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: { dimensions: [{ fieldId: "region" }], metrics, filters: [], sort: [] },
    style: {},
    ...(optionalMetrics ? { optionalMetrics } : {}),
  };
}

describe("supportsOptionalMetrics and CHART_META flags", () => {
  it("enables optional metrics only on table, bar, line, area, combo, pie and scorecard", () => {
    const supported: WidgetType[] = ["table", "bar", "line", "area", "combo", "pie", "scorecard"];
    const unsupported: WidgetType[] = [
      "scatter",
      "funnel",
      "treemap",
      "waterfall",
      "gauge",
      "heatmap",
      "pivot",
      "filledMap",
      "bubbleMap",
      "dropdown",
      "multiselect",
      "daterange",
      "parameter",
    ];
    for (const t of supported) expect(supportsOptionalMetrics(t)).toBe(true);
    for (const t of unsupported) expect(supportsOptionalMetrics(t)).toBe(false);
  });

  it("identifies single-metric charts (pie, scorecard) and maxShownMetrics", () => {
    expect(isSingleMetricChart({ type: "pie" })).toBe(true);
    expect(isSingleMetricChart({ type: "scorecard" })).toBe(true);
    expect(isSingleMetricChart({ type: "bar" })).toBe(false);
    expect(isSingleMetricChart({ type: "table" })).toBe(false);
    expect(maxShownMetrics({ type: "bar" })).toBe(6);
    expect(maxShownMetrics({ type: "table" })).toBe(10);
    expect(maxShownMetrics({ type: "scorecard" })).toBe(1);
    expect(MAX_OPTIONAL_METRICS).toBe(10);
  });
});

describe("parseMetricKey and availableMetrics", () => {
  it("parses valid keys and rejects malformed or zero-padded keys", () => {
    expect(parseMetricKey("m0")).toEqual({ kind: "m", index: 0 });
    expect(parseMetricKey("o9")).toEqual({ kind: "o", index: 9 });
    expect(parseMetricKey("m01")).toBeNull();
    expect(parseMetricKey("d0")).toBeNull();
    expect(parseMetricKey("m-1")).toBeNull();
    expect(parseMetricKey("")).toBeNull();
  });

  it("lists own metrics followed by optional metrics", () => {
    const w = makeWidget("bar", [m("rev")], [m("cost"), m("profit", "avg")]);
    expect(hasOptionalMetrics(w)).toBe(true);
    expect(defaultMetricKeys(w)).toEqual(["m0"]);
    expect(availableMetrics(w)).toEqual([
      { key: "m0", metric: m("rev"), optional: false },
      { key: "o0", metric: m("cost"), optional: true },
      { key: "o1", metric: m("profit", "avg"), optional: true },
    ]);
  });
});

describe("pruneMetricChoice and shownMetrics", () => {
  const bar = makeWidget("bar", [m("rev"), m("units")], [m("cost"), m("profit")]);

  it("returns the widget's own metrics by reference when choice is absent or matches default", () => {
    expect(shownMetrics(bar, undefined)).toBe(bar.query.metrics);
    expect(shownMetrics(bar, ["m0", "m1"])).toBe(bar.query.metrics);
    expect(activeMetricKeys(bar, undefined)).toEqual(["m0", "m1"]);
  });

  it("resolves chosen keys in order and ignores unknown or duplicate keys", () => {
    expect(pruneMetricChoice(bar, ["o0", "m1", "o0", "o99", "bad"])).toEqual(["o0", "m1"]);
    expect(shownMetrics(bar, ["o0", "m1", "o99"])).toEqual([m("cost"), m("units")]);
  });

  it("returns undefined when all keys are invalid or the widget has no optional metrics", () => {
    expect(pruneMetricChoice(bar, ["o9", "m9"])).toBeUndefined();
    expect(shownMetrics(bar, ["o9"])).toBe(bar.query.metrics);

    const plain = makeWidget("bar", [m("rev")]);
    expect(hasOptionalMetrics(plain)).toBe(false);
    expect(pruneMetricChoice(plain, ["m0"])).toBeUndefined();
    expect(shownMetrics(plain, ["o0"])).toBe(plain.query.metrics);
  });

  it("caps choice length to CHART_META[type].maxMetrics", () => {
    const pie = makeWidget("pie", [m("rev")], [m("cost"), m("profit")]);
    expect(pruneMetricChoice(pie, ["o0", "o1"])).toEqual(["o0"]);
    expect(shownMetrics(pie, ["o0", "o1"])).toEqual([m("cost")]);
  });
});

describe("toggleMetric", () => {
  it("toggles metrics on multi-metric charts and normalises default back to undefined", () => {
    const bar = makeWidget("bar", [m("rev")], [m("cost"), m("profit")]);
    const c1 = toggleMetric(bar, undefined, "o0");
    expect(c1).toEqual(["m0", "o0"]);
    const c2 = toggleMetric(bar, c1, "m0");
    expect(c2).toEqual(["o0"]);
    expect(toggleMetric(bar, c2, "o0")).toEqual(["o0"]);
    const c3 = toggleMetric(bar, c2, "m0");
    expect(c3).toEqual(["o0", "m0"]);
    expect(toggleMetric(bar, c3, "o0")).toBeUndefined();
  });

  it("enforces maxMetrics on multi-metric charts (bar max 6)", () => {
    const bar = makeWidget(
      "bar",
      [m("a"), m("b")],
      [m("c"), m("d"), m("e"), m("f"), m("g")],
    );
    const full = ["m0", "m1", "o0", "o1", "o2", "o3"];
    expect(toggleMetric(bar, full, "o4")).toEqual(full);
    const afterRemove = toggleMetric(bar, full, "m0");
    expect(afterRemove).toEqual(["m1", "o0", "o1", "o2", "o3"]);
    expect(toggleMetric(bar, afterRemove, "o4")).toEqual(["m1", "o0", "o1", "o2", "o3", "o4"]);
  });

  it("replaces the metric on single-metric charts (scorecard, pie)", () => {
    const card = makeWidget("scorecard", [m("rev")], [m("cost")]);
    expect(toggleMetric(card, undefined, "o0")).toEqual(["o0"]);
    expect(toggleMetric(card, ["o0"], "o0")).toEqual(["o0"]);
    expect(toggleMetric(card, ["o0"], "m0")).toBeUndefined();
  });
});

describe("remapSortForMetricChoice", () => {
  it("remaps metric sorts to their shown index, preserves dimensions, and drops hidden metrics", () => {
    const sort = [
      { column: "m1", dir: "desc" as const },
      { column: "d0", dir: "asc" as const },
      { column: "m0", dir: "asc" as const },
      { column: "m1_pct", dir: "desc" as const },
    ];
    expect(remapSortForMetricChoice(sort, ["m1", "o0"])).toEqual([
      { column: "m0", dir: "desc" },
      { column: "d0", dir: "asc" },
      { column: "m0_pct", dir: "desc" },
    ]);
  });

  it("drops all metric sorts when none of the sorted metrics are shown", () => {
    expect(remapSortForMetricChoice([{ column: "m0", dir: "desc" }], ["o0"])).toEqual([]);
  });

  it("returns the original sort array reference when nothing changes", () => {
    const sort = [{ column: "m0", dir: "desc" as const }, { column: "d0", dir: "asc" as const }];
    expect(remapSortForMetricChoice(sort, ["m0", "o0"])).toBe(sort);
  });
});
