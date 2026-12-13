import { describe, expect, it } from "vitest";
import { canStack, isBarStacked, isLineStacked, pivotBreakdown } from "./breakdown";

describe("pivotBreakdown", () => {
  const result = {
    columns: ["d0", "d1", "m0", "m1", "other"],
    rows: [
      ["Q2", "NA", 90, 9, false],
      ["Q2", "EMEA", 20, 2, false],
      ["Q1", "EMEA", 50, 5, false],
      ["Q1", null, 7, 1, true],
      ["Q3", "NA", 4, 0, false],
    ],
  };

  it("makes one position per category and one series per breakdown value, Others last", () => {
    const pivot = pivotBreakdown(result, 2);
    expect(pivot.categories).toEqual(["Q2", "Q1", "Q3"]);
    expect(pivot.series.map((s) => [s.value, s.other])).toEqual([
      ["NA", false], // 94
      ["EMEA", false], // 70
      [null, true],
    ]);
    expect(pivot.series[0]!.values).toEqual([
      [90, null, 4],
      [9, null, 0],
    ]);
    expect(pivot.series[1]!.values[0]).toEqual([20, 50, null]);
    expect(pivot.series[2]!.values[0]).toEqual([null, 7, null]);
  });

  it("keeps a real NULL breakdown value apart from Others", () => {
    const pivot = pivotBreakdown({ columns: ["d0", "d1", "m0"], rows: [["A", null, 1], ["A", "x", 2]] }, 1);
    expect(pivot.series.map((s) => [s.value, s.other])).toEqual([["x", false], [null, false]]);
  });
});

describe("stacking", () => {
  it("stacks a bar chart by its saved choice, else when it has a breakdown", () => {
    expect(isBarStacked({}, true, 1)).toBe(true);
    expect(isBarStacked({}, false, 2)).toBe(false);
    expect(isBarStacked({ stacked: true }, false, 2)).toBe(true);
    expect(isBarStacked({ stacked: false }, true, 1)).toBe(false);
  });

  it("does not stack a single series, whatever was saved", () => {
    // Stacked was turned on with two metrics, then the second metric was removed.
    expect(isBarStacked({ stacked: true }, false, 1)).toBe(false);
    expect(isLineStacked({ stacked: true }, false, 1)).toBe(false);
    expect(isLineStacked({ stacked: true }, false, 2)).toBe(true);
    expect(canStack(false, 1)).toBe(false);
    expect(canStack(true, 1)).toBe(true);
  });
});
