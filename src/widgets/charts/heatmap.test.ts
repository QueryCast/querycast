import { describe, expect, it } from "vitest";
import { themes } from "../../document/themes";
import type { ColumnHeatmap, QuerySpec } from "../../document/types";
import { relativeLuminance } from "./color";
import { compileHeatmaps, paintOverHeat } from "./heatmap";

describe("paintOverHeat", () => {
  const darkBlue = { background: "#2563eb", color: "#fff" };
  const paleBlue = { background: "#dbeafe", color: "#000" };

  it("keeps a rule's text colour that reads on the heatmap background", () => {
    expect(paintOverHeat(paleBlue, { color: "#15803d" })).toEqual({ background: "#dbeafe", color: "#15803d" });
    expect(paintOverHeat(darkBlue, { color: "#ffffff" })).toEqual({ background: "#2563eb", color: "#ffffff" });
  });

  it("falls back to the scale's black or white when the rule's colour would be unreadable", () => {
    // Green text on the darkest blue cell (the pivot screenshot): about 1.1:1.
    expect(paintOverHeat(darkBlue, { color: "#15803d" })).toEqual({ background: "#2563eb", color: "#fff" });
    expect(paintOverHeat(paleBlue, { color: "#eff6ff" })).toEqual({ background: "#dbeafe", color: "#000" });
  });

  it("uses the scale's colour without a rule, and keeps a colour it can't measure", () => {
    expect(paintOverHeat(darkBlue, undefined)).toEqual(darkBlue);
    expect(paintOverHeat(darkBlue, { background: undefined })).toEqual(darkBlue);
    expect(paintOverHeat({ background: "transparent" }, { color: "#15803d" })).toEqual({ background: "transparent", color: "#15803d" });
  });
});

const theme = themes[0]!;
const query: QuerySpec = {
  dimensions: [{ fieldId: "region" }],
  metrics: [{ fieldId: "revenue", agg: "sum" }, { fieldId: "revenue", agg: "sum" }, { fieldId: "units", agg: "sum" }],
  filters: [],
  sort: [],
};
const columns = [
  { id: "d0", colIdx: 0 },
  { id: "m0", colIdx: 1 },
  { id: "m1", colIdx: 2 },
  { id: "m2", colIdx: 3 },
];
const rows: unknown[][] = [
  ["A", 0, 10, 5],
  ["B", 50, 20, null],
  ["C", 100, 30, 7],
];
const twoStop: ColumnHeatmap = { field: { fieldId: "revenue", agg: "sum" }, low: "#ffffff", high: "#000000" };

describe("compileHeatmaps", () => {
  it("returns nothing when there are no heatmaps", () => {
    expect(compileHeatmaps(undefined, query, columns, rows, theme)).toBeUndefined();
    expect(compileHeatmaps([], query, columns, rows, theme)).toBeUndefined();
  });

  it("blends a two-stop scale between the column minimum and maximum", () => {
    const heat = compileHeatmaps([twoStop], query, columns, rows, theme)!;
    expect(heat.paint("m0", rows[0]!)?.background).toBe("#ffffff");
    expect(heat.paint("m0", rows[1]!)?.background).toBe("#808080");
    expect(heat.paint("m0", rows[2]!)?.background).toBe("#000000");
  });

  it("picks readable text for light and dark cells", () => {
    const heat = compileHeatmaps([twoStop], query, columns, rows, theme)!;
    expect(heat.paint("m0", rows[0]!)?.color).toBe("#000");
    expect(heat.paint("m0", rows[2]!)?.color).toBe("#fff");
  });

  it("only paints the configured column and flags it so the inline bar can be dropped", () => {
    const heat = compileHeatmaps([twoStop], query, columns, rows, theme)!;
    expect(heat.hasColumn("m0")).toBe(true);
    expect(heat.hasColumn("m1")).toBe(false);
    expect(heat.paint("m1", rows[1]!)).toBeUndefined();
    expect(heat.paint("d0", rows[1]!)).toBeUndefined();
  });

  it("targets the occurrence when the same metric appears twice", () => {
    const heat = compileHeatmaps([{ ...twoStop, occurrence: 1 }], query, columns, rows, theme)!;
    expect(heat.hasColumn("m0")).toBe(false);
    expect(heat.paint("m1", rows[0]!)?.background).toBe("#ffffff");
    expect(heat.paint("m1", rows[2]!)?.background).toBe("#000000");
  });

  it("skips empty cells and leaves a column with a single distinct value readable", () => {
    const heat = compileHeatmaps(
      [{ field: { fieldId: "units", agg: "sum" }, low: "#ffffff", high: "#000000" }], query, columns, rows, theme)!;
    expect(heat.paint("m2", rows[1]!)).toBeUndefined();
    const flat = compileHeatmaps([twoStop], query, columns, [["A", 4, 1, 1], ["B", 4, 1, 1]], theme)!;
    expect(flat.paint("m0", ["A", 4])?.background).toBe("#808080");
  });

  it("uses a three-stop diverging scale around the middle of the range or a chosen value", () => {
    const diverging: ColumnHeatmap = { ...twoStop, low: "#ff0000", mid: "#ffffff", high: "#0000ff" };
    const centred = compileHeatmaps([diverging], query, columns, rows, theme)!;
    expect(centred.paint("m0", rows[0]!)?.background).toBe("#ff0000");
    expect(centred.paint("m0", rows[1]!)?.background).toBe("#ffffff");
    expect(centred.paint("m0", rows[2]!)?.background).toBe("#0000ff");

    const skewed = compileHeatmaps([{ ...diverging, midValue: 25 }], query, columns, rows, theme)!;
    expect(skewed.paint("m0", ["x", 25])?.background).toBe("#ffffff");
    expect(skewed.paint("m0", ["x", 12.5])?.background).toBe("#ff8080");
    expect(skewed.paint("m0", ["x", 62.5])?.background).toBe("#8080ff");
  });

  it("resolves theme tokens so the scale follows the theme, with readable text in every built-in theme", () => {
    const tokens: ColumnHeatmap = { ...twoStop, low: "negative", mid: "surface", high: "positive" };
    for (const t of themes) {
      const heat = compileHeatmaps([tokens], query, columns, rows, t)!;
      expect(heat.paint("m0", rows[1]!)?.background).toBe(t.surface);
      for (const row of rows) {
        const paint = heat.paint("m0", row)!;
        const text = paint.color === "#000" ? 0 : 1;
        const bg = relativeLuminance(paint.background!);
        const contrast = (Math.max(bg, text) + 0.05) / (Math.min(bg, text) + 0.05);
        expect(contrast, `${t.id} ${String(row[1])}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("ignores rules whose column is no longer in the query", () => {
    const gone: ColumnHeatmap = { ...twoStop, field: { fieldId: "profit", agg: "sum" } };
    expect(compileHeatmaps([gone], query, columns, rows, theme)).toBeUndefined();
  });
});
