import { describe, expect, it } from "vitest";
import type { Field } from "../document/types";
import { computeDelta, deltaTone, describeComparison } from "./delta";

const revenue: Field = { id: "rev", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" };
const describe_ = (current: unknown, previous: unknown, options: Partial<Parameters<typeof describeComparison>[2]> = {}) =>
  describeComparison(current, previous, { display: "percent", field: revenue, style: {}, ...options });

describe("computing a delta", () => {
  it("has absolute and percent change", () => {
    expect(computeDelta(150, 100)).toEqual({ current: 150, previous: 100, absolute: 50, percent: 0.5 });
    expect(computeDelta(50, 100)).toMatchObject({ absolute: -50, percent: -0.5 });
  });

  it("measures percent against the size of a negative previous value", () => {
    expect(computeDelta(-50, -100)).toMatchObject({ absolute: 50, percent: 0.5 });
  });

  it("has no percent when the previous value is zero", () => {
    expect(computeDelta(30, 0)).toEqual({ current: 30, previous: 0, absolute: 30, percent: null });
  });

  it.each([[null], [undefined], ["n/a"], [NaN]])("has no delta when the previous value is %s", (previous) => {
    expect(computeDelta(30, previous)).toBeNull();
  });

  it("has no delta when there is no current value", () => {
    expect(computeDelta(null, 30)).toBeNull();
  });
});

describe("delta tone", () => {
  it("is positive for an increase and negative for a decrease", () => {
    expect(deltaTone(computeDelta(2, 1), false)).toBe("positive");
    expect(deltaTone(computeDelta(1, 2), false)).toBe("negative");
  });

  it("swaps when lower is better", () => {
    expect(deltaTone(computeDelta(2, 1), true)).toBe("negative");
    expect(deltaTone(computeDelta(1, 2), true)).toBe("positive");
  });

  it("is neutral without a change or without a delta", () => {
    expect(deltaTone(computeDelta(2, 2), false)).toBe("neutral");
    expect(deltaTone(null, true)).toBe("neutral");
  });
});

describe("describing a delta", () => {
  it("shows a signed percent by default", () => {
    expect(describe_(112.34, 100).text).toBe("+12.3%");
    expect(describe_(80, 100).text).toBe("-20%");
  });

  it("shows a signed absolute change in the metric's format", () => {
    expect(describe_(1500, 1000, { display: "absolute" }).text).toBe("+500");
    expect(describe_(500, 1500, { display: "absolute", style: { numberFormat: "currency", currency: "USD" } }).text).toBe("-$1,000.00");
  });

  it("shows both", () => {
    expect(describe_(1500, 1000, { display: "both" }).text).toBe("+500 (+50%)");
  });

  it("shows a dash instead of a percentage when the previous value is zero", () => {
    expect(describe_(30, 0).text).toBe("—");
    expect(describe_(30, 0, { display: "absolute" }).text).toBe("+30");
    expect(describe_(30, 0, { display: "both" }).text).toBe("+30 (—)");
  });

  it("shows a dash for everything when the previous value is empty", () => {
    expect(describe_(30, null).text).toBe("—");
    expect(describe_(30, null, { display: "absolute" }).text).toBe("—");
    expect(describe_(30, null, { display: "both" }).text).toBe("—");
  });

  it("has a tooltip with the current and previous values and both changes", () => {
    expect(describe_(1500, 1000).tooltip).toBe("Current: 1,500\nPrevious: 1,000\nChange: +500\nChange %: +50%");
  });

  it("has a tooltip with dashes where the percent is undefined", () => {
    expect(describe_(30, 0).tooltip).toBe("Current: 30\nPrevious: 0\nChange: +30\nChange %: —");
    expect(describe_(30, null).tooltip).toBe("Current: 30\nPrevious: (none)\nChange: —\nChange %: —");
  });
});
