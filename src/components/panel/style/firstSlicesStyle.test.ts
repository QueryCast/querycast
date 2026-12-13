import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { axisRangeIssue } from "../../../document/chartStyle";
import type { DataWidget, WidgetStyle } from "../../../document/types";
import { setAreaStacking } from "../StyleTab";
import { applyAxisRangeEdit, axisSlotsFor, parseAxisDraft } from "./AxisRangeSection";
import { setComboSeries } from "./ComboSeriesSection";
import { parseReferenceValue, referenceAxisIsLog, referenceLineEdits, referenceLinesShifted } from "./ReferenceLinesSection";

const widget = (type: DataWidget["type"], style: WidgetStyle = {}, metrics = 2, dims = 1): DataWidget => ({
  id: "w",
  type,
  dataSourceId: "ds",
  layout: { x: 0, y: 0, w: 8, h: 6 },
  query: {
    dimensions: Array.from({ length: dims }, (_, i) => ({ fieldId: `d${i}` })),
    metrics: Array.from({ length: metrics }, (_, i) => ({ fieldId: `m${i}`, agg: "sum" as const })),
    filters: [],
    sort: [],
  },
  style,
});
const edit = (style: WidgetStyle, recipe: (s: WidgetStyle) => void) => produce(style, recipe);

describe("axis range rules", () => {
  it("min must be below max; empty ends are automatic", () => {
    expect(axisRangeIssue(undefined, undefined)).toBeNull();
    expect(axisRangeIssue(0, undefined)).toBeNull();
    expect(axisRangeIssue(5, 5)).toBe("Max must be above min.");
    expect(axisRangeIssue(6, 5)).toBe("Max must be above min.");
    expect(axisRangeIssue(-5, 5)).toBeNull();
  });

  it("on a log scale both ends must be above 0, and the message says so", () => {
    expect(axisRangeIssue(0, 100, true)).toBe("On a log scale, min and max must be above 0.");
    expect(axisRangeIssue(undefined, -1, true)).toMatch(/above 0/);
    expect(axisRangeIssue(1, 100, true)).toBeNull();
  });

  it("parses what was typed, never producing a range the validator would reject", () => {
    expect(parseAxisDraft({ min: "", max: "" }, false)).toEqual({ ok: true });
    expect(parseAxisDraft({ min: " 10 ", max: "1e3" }, false)).toEqual({ ok: true, min: 10, max: 1000 });
    expect(parseAxisDraft({ min: "abc", max: "" }, false)).toEqual({ ok: false, issue: "Min must be a number." });
    expect(parseAxisDraft({ min: "", max: "-" }, false)).toEqual({ ok: false, issue: "Max must be a number." });
    expect(parseAxisDraft({ min: "10", max: "5" }, false)).toMatchObject({ ok: false });
    expect(parseAxisDraft({ min: "0", max: "" }, true)).toMatchObject({ ok: false, issue: expect.stringMatching(/log scale/) });
  });

  it("writes a range, deleting the automatic ends", () => {
    const keys = { min: "axisMin2", max: "axisMax2" } as const;
    expect(edit({ axisMin2: 1, axisMax2: 9 }, (s) => applyAxisRangeEdit(s, keys, { max: 20 }))).toEqual({ axisMax2: 20 });
    expect(edit({}, (s) => applyAxisRangeEdit(s, keys, { min: -1, max: 1 }))).toEqual({ axisMin2: -1, axisMax2: 1 });
  });

  it("offers the right axes per chart", () => {
    expect(axisSlotsFor(widget("line")).map((s) => [s.label, s.min])).toEqual([["Y axis", "axisMin"]]);
    expect(axisSlotsFor(widget("bar", { horizontal: true })).map((s) => s.label)).toEqual(["X axis"]);
    expect(axisSlotsFor(widget("scatter", { logScale: true })).map((s) => [s.label, s.min, s.log])).toEqual([["Y axis", "axisMin", true], ["X axis", "axisMin2", false]]);
    expect(axisSlotsFor(widget("combo")).map((s) => s.label)).toEqual(["Left axis", "Right axis"]);
    expect(axisSlotsFor(widget("combo", {}, 1)).map((s) => s.label)).toEqual(["Left axis"]);
    // A stacked chart is never logarithmic, so its range is not held to the log rule.
    expect(axisSlotsFor(widget("area", { stacked: true, logScale: true }))[0]!.log).toBe(false);
    expect(axisSlotsFor(widget("area", { percentStacked: true, logScale: true }))[0]!.log).toBe(false);
    expect(axisSlotsFor(widget("bar", { logScale: true }, 1, 2))[0]!.log).toBe(false);
    // Combo and scatter charts never stack, so an imported `stacked` doesn't turn their log rule off.
    expect(axisSlotsFor(widget("combo", { stacked: true, logScale: true })).map((s) => s.log)).toEqual([true, true]);
    expect(axisSlotsFor(widget("scatter", { stacked: true, logScale: true }))[0]!.log).toBe(true);
    expect(axisSlotsFor(widget("pie"))).toEqual([]);
  });
});

describe("combo series edits", () => {
  it("sets one metric's look, keeping the list aligned with the metrics", () => {
    expect(edit({}, (s) => setComboSeries(s, 2, { axis: "left" }))).toEqual({ comboSeries: [{}, {}, { type: "line", axis: "left" }] });
    expect(edit({ comboSeries: [{ axis: "right" }] }, (s) => setComboSeries(s, 0, { type: "line" }))).toEqual({ comboSeries: [{ type: "line", axis: "right" }] });
  });

  it("picking the look already in effect leaves the style untouched (no undo step)", () => {
    const style: WidgetStyle = {};
    expect(edit(style, (s) => setComboSeries(s, 0, { type: "bar" }))).toBe(style);
    expect(edit(style, (s) => setComboSeries(s, 1, { axis: "right" }))).toBe(style);
  });
});

describe("area stacking", () => {
  it("100% stacked implies stacked; None clears both", () => {
    expect(edit({}, (s) => setAreaStacking(s, "percent"))).toEqual({ stacked: true, percentStacked: true });
    expect(edit({ stacked: true, percentStacked: true }, (s) => setAreaStacking(s, "stacked"))).toEqual({ stacked: true });
    expect(edit({ stacked: true, percentStacked: true }, (s) => setAreaStacking(s, "none"))).toEqual({});
  });
});

describe("reference line edits", () => {
  it("adds dashed average lines up to five (a scatter's on Y)", () => {
    let style: WidgetStyle = {};
    for (let i = 0; i < 7; i++) style = edit(style, (s) => referenceLineEdits.add(s));
    expect(style.referenceLines).toHaveLength(5);
    expect(style.referenceLines![0]).toEqual({ kind: "average", dashed: true });
    expect(edit({}, (s) => referenceLineEdits.add(s, 1)).referenceLines).toEqual([{ kind: "average", dashed: true, metric: 1 }]);
  });

  it("removes, reorders and edits one line at a time", () => {
    const style: WidgetStyle = { referenceLines: [{ kind: "average" }, { kind: "constant", value: 5 }] };
    expect(edit(style, (s) => referenceLineEdits.move(s, 1, -1)).referenceLines).toEqual([{ kind: "constant", value: 5 }, { kind: "average" }]);
    expect(edit(style, (s) => referenceLineEdits.move(s, 1, 1))).toBe(style);
    expect(edit(style, (s) => referenceLineEdits.remove(s, 0)).referenceLines).toEqual([{ kind: "constant", value: 5 }]);
    expect(edit({ referenceLines: [{ kind: "max" }] }, (s) => referenceLineEdits.remove(s, 0))).toEqual({});
    const edited = edit(style, (s) =>
      referenceLineEdits.update(s, 1, (l) => {
        referenceLineEdits.label(l, "Target");
        referenceLineEdits.color(l, "negative");
        referenceLineEdits.dashed(l, true);
        referenceLineEdits.metric(l, 1);
      }),
    );
    expect(edited.referenceLines![1]).toEqual({ kind: "constant", value: 5, label: "Target", color: "negative", dashed: true, metric: 1 });
    const cleared = edit(edited, (s) =>
      referenceLineEdits.update(s, 1, (l) => {
        referenceLineEdits.label(l, "");
        referenceLineEdits.dashed(l, false);
        referenceLineEdits.metric(l, 0);
        referenceLineEdits.value(l, undefined);
      }),
    );
    expect(cleared.referenceLines![1]).toEqual({ kind: "constant", color: "negative" });
  });

  it("a new kind drops the old value; the same kind keeps it", () => {
    const style: WidgetStyle = { referenceLines: [{ kind: "constant", value: 5000 }] };
    expect(edit(style, (s) => referenceLineEdits.update(s, 0, (l) => referenceLineEdits.kind(l, "percentile"))).referenceLines).toEqual([{ kind: "percentile" }]);
    expect(edit(style, (s) => referenceLineEdits.update(s, 0, (l) => referenceLineEdits.kind(l, "constant")))).toBe(style);
  });

  it("validates a typed value: any number for a constant, 0–100 for a percentile", () => {
    expect(parseReferenceValue("constant", "")).toEqual({ ok: true, value: undefined });
    expect(parseReferenceValue("constant", "-12.5")).toEqual({ ok: true, value: -12.5 });
    expect(parseReferenceValue("constant", "12x")).toEqual({ ok: false, issue: "Enter a number." });
    expect(parseReferenceValue("percentile", "95")).toEqual({ ok: true, value: 95 });
    expect(parseReferenceValue("percentile", "101")).toEqual({ ok: false, issue: "A percentile is from 0 to 100." });
  });

  it("on a log axis a constant must be above 0; empty and percentiles are unaffected", () => {
    const issue = { ok: false, issue: "On a log scale the value must be above 0." };
    expect(parseReferenceValue("constant", "0", true)).toEqual(issue);
    expect(parseReferenceValue("constant", "-5", true)).toEqual(issue);
    expect(parseReferenceValue("constant", "0.5", true)).toEqual({ ok: true, value: 0.5 });
    expect(parseReferenceValue("constant", "", true)).toEqual({ ok: true, value: undefined });
    expect(parseReferenceValue("percentile", "0", true)).toEqual({ ok: true, value: 0 });
    expect(parseReferenceValue("constant", "-5", false)).toEqual({ ok: true, value: -5 });
  });

  it("knows which lines sit on a log axis", () => {
    expect(referenceAxisIsLog(widget("line", { logScale: true }), 0)).toBe(true);
    expect(referenceAxisIsLog(widget("line"), 0)).toBe(false);
    expect(referenceAxisIsLog(widget("area", { logScale: true, stacked: true }), 0)).toBe(false);
    expect(referenceAxisIsLog(widget("bar", { logScale: true }, 1, 2), 0)).toBe(false);
    // A combo's log scale is on both axes; a scatter's on Y (metric 1) only.
    expect(referenceAxisIsLog(widget("combo", { logScale: true, stacked: true }), 1)).toBe(true);
    expect(referenceAxisIsLog(widget("scatter", { logScale: true }), 1)).toBe(true);
    expect(referenceAxisIsLog(widget("scatter", { logScale: true }), 0)).toBe(false);
  });

  it("tells a shift of lines (remove, reorder, or undoing one) from an edit of one line or an added line", () => {
    const style: WidgetStyle = { referenceLines: [{ kind: "constant", label: "Low" }, { kind: "constant", label: "High" }, { kind: "max" }] };
    const lines = style.referenceLines!;
    const after = (recipe: (s: WidgetStyle) => void) => edit(style, recipe).referenceLines ?? [];
    expect(referenceLinesShifted(lines, after((s) => referenceLineEdits.update(s, 1, (l) => referenceLineEdits.label(l, "Top"))))).toBe(false);
    expect(referenceLinesShifted(lines, after((s) => referenceLineEdits.add(s)))).toBe(false);
    const removed = after((s) => referenceLineEdits.remove(s, 0));
    expect(referenceLinesShifted(lines, removed)).toBe(true);
    expect(referenceLinesShifted(removed, lines)).toBe(true);
    expect(referenceLinesShifted(lines, after((s) => referenceLineEdits.remove(s, 2)))).toBe(true);
    const moved = after((s) => referenceLineEdits.move(s, 1, -1));
    expect(referenceLinesShifted(lines, moved)).toBe(true);
    expect(referenceLinesShifted(moved, lines)).toBe(true);
  });

  it("caps a label at 80 characters", () => {
    const style = edit({ referenceLines: [{ kind: "average" }] }, (s) => referenceLineEdits.update(s, 0, (l) => referenceLineEdits.label(l, "x".repeat(100))));
    expect(style.referenceLines![0]!.label).toHaveLength(80);
  });
});
