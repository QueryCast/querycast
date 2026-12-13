import { describe, expect, it } from "vitest";
import { exponentialFit, linearFit, movingAverage, polynomialFit, trendOverPoints, trendValues } from "./trendLine";

const close = (actual: (number | null)[], expected: (number | null)[], digits = 6) => {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((v, i) => (expected[i] === null ? expect(v).toBeNull() : expect(v).toBeCloseTo(expected[i]!, digits)));
};

describe("linearFit", () => {
  it("fits an exact line", () => {
    const fit = linearFit([[0, 1], [1, 3], [2, 5]])!;
    expect(fit.predict(3)).toBeCloseTo(7);
  });

  it("is least squares for noisy points", () => {
    // y = 1 + 2x with residuals that cancel: slope 2, intercept 1.
    const fit = linearFit([[0, 2], [1, 2], [2, 6], [3, 6]])!;
    expect(fit.predict(0)).toBeCloseTo(1.6);
    expect(fit.predict(1) - fit.predict(0)).toBeCloseTo(1.6);
  });

  it("needs two distinct x values", () => {
    expect(linearFit([[1, 5]])).toBeNull();
    expect(linearFit([[1, 5], [1, 6]])).toBeNull();
    expect(linearFit([])).toBeNull();
  });
});

describe("exponentialFit", () => {
  it("fits y = a·e^(bx) exactly", () => {
    const points: [number, number][] = [0, 1, 2, 3].map((x) => [x, 2 * Math.exp(0.5 * x)]);
    const fit = exponentialFit(points)!;
    expect(fit.predict(4)).toBeCloseTo(2 * Math.exp(2));
  });

  it("ignores values of 0 or less and reports how many", () => {
    const fit = exponentialFit([[0, 1], [1, -3], [2, Math.E ** 2], [3, 0]])!;
    expect(fit.ignored).toBe(2);
    expect(fit.predict(1)).toBeCloseTo(Math.E);
  });

  it("is null without two positive values", () => {
    expect(exponentialFit([[0, 0], [1, 5]])).toBeNull();
  });
});

describe("polynomialFit (degree 2)", () => {
  it("fits a parabola exactly", () => {
    const points: [number, number][] = [0, 1, 2, 3, 4].map((x) => [x, 3 - 2 * x + 0.5 * x * x]);
    const fit = polynomialFit(points)!;
    expect(fit.predict(5)).toBeCloseTo(3 - 10 + 12.5);
  });

  it("falls back to a line with only two points, and is null with fewer", () => {
    expect(polynomialFit([[0, 1], [1, 3]])!.predict(2)).toBeCloseTo(5);
    expect(polynomialFit([[0, 1]])).toBeNull();
  });
});

describe("movingAverage", () => {
  it("is a trailing average over the period, blank until the window is full", () => {
    close(movingAverage([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
  });

  it("averages the values present in a window with gaps, and is blank when fewer than half are present", () => {
    close(movingAverage([2, null, 4, 6, null, 9], 3), [null, null, 3, 5, 5, 7.5]);
    // A window of 3 needs 2 values.
    close(movingAverage([2, null, 4, null, null, 9], 3), [null, null, 3, null, null, null]);
  });

  it("treats a period of 1 as the values themselves", () => {
    close(movingAverage([1, null, 3], 1), [1, null, 3]);
  });
});

describe("trendValues", () => {
  it("draws the fitted line at every category, including blanks between values", () => {
    close(trendValues([1, null, 5], { kind: "linear" }).values, [1, 3, 5]);
  });

  it("returns blanks when there is too little data", () => {
    close(trendValues([4, null, null], { kind: "linear" }).values, [null, null, null]);
  });

  it("never returns Infinity, and an exponential trend spans only its positive values", () => {
    const values = [1, 1000, ...Array<number>(110).fill(0)];
    const trend = trendValues(values, { kind: "exponential" }).values;
    expect(trend.every((v) => v === null || Number.isFinite(v))).toBe(true);
    expect(trend.slice(2).every((v) => v === null)).toBe(true);
  });

  it("says how many values an exponential trend left out", () => {
    expect(trendValues([1, 0, 4, 8], { kind: "exponential" }).ignored).toBe(1);
  });

  it("uses the moving average period, default 7", () => {
    expect(trendValues([1, 2, 3, 4, 5, 6, 7], { kind: "movingAverage" }).values.at(-1)).toBeCloseTo(4);
    expect(trendValues([1, 2, 3], { kind: "movingAverage", period: 2 }).values).toEqual([null, 1.5, 2.5]);
  });
});

describe("trendOverPoints (x-aware, for scatter charts)", () => {
  it("fits the real x values, not the points' positions", () => {
    // Unevenly spaced x on y = 2x + 1: a position-based fit would bend; an x-aware one is exact.
    const { points, ignored } = trendOverPoints([[10, 21], [0, 1], [1, 3], [4, 9]], { kind: "linear" }, 6);
    expect(ignored).toBe(0);
    expect(points[0]).toEqual([0, 1]);
    expect(points.at(-1)![0]).toBe(10);
    expect(points.at(-1)![1]).toBeCloseTo(21);
    expect(points).toHaveLength(6);
    for (const [x, y] of points) expect(y).toBeCloseTo(2 * x + 1);
  });

  it("samples curves across the x range and leaves out values ≤ 0 for an exponential fit", () => {
    const exp = trendOverPoints([[0, 2], [1, 2 * Math.E], [2, 2 * Math.E ** 2], [3, 0]], { kind: "exponential" }, 3);
    expect(exp.ignored).toBe(1);
    // The fit spans only the positive values it was fitted on.
    expect(exp.points.map(([x]) => x)).toEqual([0, 1, 2]);
    expect(exp.points[2]![1]).toBeCloseTo(2 * Math.E ** 2);
    const poly = trendOverPoints([[-2, 4], [0, 0], [2, 4], [1, 1]], { kind: "polynomial" }, 5);
    close(poly.points.map(([, y]) => y), [4, 1, 0, 1, 4]);
  });

  it("averages a trailing window of points in x order", () => {
    const { points } = trendOverPoints([[3, 30], [1, 10], [2, 20], [4, 40]], { kind: "movingAverage", period: 2 });
    expect(points).toEqual([[2, 15], [3, 25], [4, 35]]);
  });

  it("draws nothing without enough points or with one x value", () => {
    expect(trendOverPoints([], { kind: "linear" }).points).toEqual([]);
    expect(trendOverPoints([[1, 1], [1, 5]], { kind: "linear" }).points).toEqual([]);
    expect(trendOverPoints([[1, 1], [1, 5]], { kind: "linear" }).at(1)).toBeNull();
  });

  it("gives the trend's value at an x it spans (for the tooltip), and null outside it", () => {
    const linear = trendOverPoints([[0, 1], [1, 3], [10, 21]], { kind: "linear" });
    expect(linear.at(4)).toBeCloseTo(9);
    expect(linear.at(11)).toBeNull();
    const exp = trendOverPoints([[0, 2], [1, 2 * Math.E], [3, 0]], { kind: "exponential" });
    expect(exp.at(1)).toBeCloseTo(2 * Math.E);
    expect(exp.at(3)).toBeNull();
    const ma = trendOverPoints([[3, 30], [1, 10], [2, 20], [4, 40]], { kind: "movingAverage", period: 2 });
    expect(ma.at(1)).toBeNull();
    expect(ma.at(3)).toBe(25);
  });
});
