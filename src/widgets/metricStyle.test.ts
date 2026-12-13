import { describe, expect, it } from "vitest";
import type { DataWidget, WidgetStyle } from "../document/types";
import { moveMetricStyle, removeMetricStyle } from "./metricStyle";

const widget = (type: DataWidget["type"], style: WidgetStyle): DataWidget => ({
  id: "w",
  type,
  dataSourceId: "ds",
  layout: { x: 0, y: 0, w: 8, h: 6 },
  query: { dimensions: [], metrics: [], filters: [], sort: [] },
  style,
});

describe("metric-indexed style follows the metrics", () => {
  it("removing a combo metric keeps every other metric's bars or line and axis", () => {
    // Default look: 0 bars/left, 1 and 2 lines/right. Removing metric 0 would otherwise turn metric 1 into bars.
    const w = widget("combo", {});
    removeMetricStyle(w, 0, 3);
    expect(w.style.comboSeries).toEqual([{ type: "line", axis: "right" }, { type: "line", axis: "right" }]);
    // Removing the last one leaves the defaults, so nothing is stored.
    const plain = widget("combo", {});
    removeMetricStyle(plain, 2, 3);
    expect(plain.style.comboSeries).toBeUndefined();
  });

  it("moving a combo metric moves its settings", () => {
    const w = widget("combo", { comboSeries: [{}, { type: "bar", axis: "left" }, { axis: "left" }] });
    moveMetricStyle(w, 2, 0, 3);
    expect(w.style.comboSeries).toEqual([
      { type: "line", axis: "left" },
      { type: "bar", axis: "left" },
      { type: "bar", axis: "left" },
    ]);
  });

  it("reference lines follow their metric and are dropped with it", () => {
    const w = widget("bar", { referenceLines: [{ kind: "average" }, { kind: "max", metric: 2 }, { kind: "min", metric: 1 }] });
    removeMetricStyle(w, 1, 3);
    expect(w.style.referenceLines).toEqual([{ kind: "average" }, { kind: "max", metric: 1 }]);
    moveMetricStyle(w, 0, 1, 2);
    expect(w.style.referenceLines).toEqual([{ kind: "average", metric: 1 }, { kind: "max" }]);
    removeMetricStyle(w, 0, 2);
    removeMetricStyle(w, 0, 1);
    expect(w.style.referenceLines).toBeUndefined();
  });

  it("a scatter's line goes when its metric moves into the Size slot (it can only measure X or Y)", () => {
    const w = widget("scatter", { referenceLines: [{ kind: "average", metric: 1 }, { kind: "max" }] });
    moveMetricStyle(w, 1, 2, 3);
    expect(w.style.referenceLines).toEqual([{ kind: "max" }]);
    // A bar chart keeps a line on its third metric.
    const bar = widget("bar", { referenceLines: [{ kind: "average", metric: 1 }] });
    moveMetricStyle(bar, 1, 2, 3);
    expect(bar.style.referenceLines).toEqual([{ kind: "average", metric: 2 }]);
  });

  it("leaves non-combo charts without combo series", () => {
    const w = widget("line", {});
    removeMetricStyle(w, 0, 2);
    expect(w.style).toEqual({});
  });
});
