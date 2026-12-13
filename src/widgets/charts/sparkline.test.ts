import { describe, expect, it } from "vitest";
import { buildSparklineGeometry, canShowSparkline, MIN_SPARKLINE_HEIGHT, MIN_SPARKLINE_WIDTH } from "./sparkline";

describe("scorecard sparkline visibility", () => {
  it("hides the sparkline on cards too narrow or too short to read it", () => {
    expect(canShowSparkline(MIN_SPARKLINE_WIDTH - 1, 120)).toBe(false);
    expect(canShowSparkline(240, MIN_SPARKLINE_HEIGHT - 1)).toBe(false);
    expect(canShowSparkline(102, 70)).toBe(false);
  });

  it("shows the sparkline on default-sized and larger scorecards", () => {
    expect(canShowSparkline(MIN_SPARKLINE_WIDTH, MIN_SPARKLINE_HEIGHT)).toBe(true);
    expect(canShowSparkline(246, 106)).toBe(true);
  });
});

describe("buildSparklineGeometry", () => {
  it("aligns current and comparison points on a shared vertical scale across bucket slots", () => {
    const geom = buildSparklineGeometry({
      current: {
        columns: ["d0", "m0"],
        rows: [
          ["2024-03-01", 100],
          ["2024-03-03", 200],
        ],
      },
      comparison: {
        columns: ["d0", "m0"],
        rows: [
          ["2024-02-01", 0],
          ["2024-02-02", 100],
        ],
      },
      meta: {
        granularity: "day",
        current: { from: "2024-03-01", to: "2024-03-03" },
        previous: { from: "2024-02-01", to: "2024-02-03" },
      },
      width: 204,
      height: 26,
    });

    expect(geom).not.toBeNull();
    if (!geom) return;

    // 3 day slots (0, 1, 2) over plotW = 200 (padX=2): x = 2, 102, 202.
    // Shared Y range [0, 200] over plotH = 20 (padTop=3, padBottom=3): 200 -> y=3, 100 -> y=13, 0 -> y=23.
    expect(geom.current.points.map(({ x, y }) => [x, y])).toEqual([
      [2, 13],
      [202, 3],
    ]);
    expect(geom.comparison?.points.map(({ x, y }) => [x, y])).toEqual([
      [2, 23],
      [102, 13],
    ]);
    expect(geom.current.linePath).toBe("M 2 13 L 202 3");
    expect(geom.comparison?.linePath).toBe("M 2 23 L 102 13");
    expect(geom.current.areaPath).toBe("M 2 13 L 202 3 L 202 23 L 2 23 Z");
  });

  it("keeps unequal period lengths (31-day March vs 29-day February) aligned from bucket 0 without overflowing", () => {
    const geom = buildSparklineGeometry({
      current: {
        columns: ["d0", "m0"],
        rows: [
          ["2024-03-01", 10],
          ["2024-03-31", 30],
        ],
      },
      comparison: {
        columns: ["d0", "m0"],
        rows: [
          ["2024-02-01", 20],
          ["2024-02-29", 25],
        ],
      },
      meta: {
        granularity: "day",
        current: { from: "2024-03-01", to: "2024-03-31" },
        previous: { from: "2024-02-01", to: "2024-02-29" },
      },
      width: 304,
      height: 30,
    });

    expect(geom).not.toBeNull();
    if (!geom) return;
    // Day 1 of both periods starts at x = 2; March 31 reaches x = 302; Feb 29 (index 28 of 30) sits inside at x = 282.
    expect(geom.current.points[0]!.x).toBe(2);
    expect(geom.comparison!.points[0]!.x).toBe(2);
    expect(geom.current.points[1]!.x).toBe(302);
    expect(geom.comparison!.points[1]!.x).toBe(282);
  });

  it("centers a flat series vertically without producing NaN", () => {
    const geom = buildSparklineGeometry({
      current: {
        columns: ["d0", "m0"],
        rows: [
          ["2024-03-01", 50],
          ["2024-03-02", 50],
        ],
      },
      meta: {
        granularity: "day",
        current: { from: "2024-03-01", to: "2024-03-02" },
      },
      width: 104,
      height: 26,
    });

    expect(geom?.current.points.map(({ x, y }) => [x, y])).toEqual([
      [2, 13],
      [102, 13],
    ]);
    expect(geom?.current.linePath).toBe("M 2 13 L 102 13");
  });

  it("returns a single point with no line path when only one bucket has data", () => {
    const geom = buildSparklineGeometry({
      current: { columns: ["d0", "m0"], rows: [["2024-03-10", 42]] },
      meta: { granularity: "day", current: { from: "2024-03-10", to: "2024-03-10" } },
      width: 104,
      height: 26,
    });

    expect(geom?.current.points).toHaveLength(1);
    expect(geom?.current.points[0]).toMatchObject({ x: 52, y: 13, value: 42 });
    expect(geom?.current.linePath).toBeNull();
  });

  it("returns null when neither series has any finite numeric data", () => {
    expect(
      buildSparklineGeometry({
        current: { columns: ["d0", "m0"], rows: [] },
        comparison: { columns: ["d0", "m0"], rows: [["2024-02-01", null]] },
        width: 200,
        height: 26,
      }),
    ).toBeNull();
  });
});
