import { describe, expect, it } from "vitest";
import { listClause, sliderRange, sliderStep } from "./controlClauses";

describe("sliderRange", () => {
  const bounds = { min: 10, max: 120 };
  it("is the full bounds without a range filter", () => {
    expect(sliderRange(undefined, bounds)).toEqual({ from: 10, to: 120 });
    expect(sliderRange({ kind: "in", dimension: { fieldId: "n" }, values: [1] }, bounds)).toEqual({ from: 10, to: 120 });
  });
  it("reads the thumbs from the range, clamped to the bounds", () => {
    expect(sliderRange({ kind: "range", dimension: { fieldId: "n" }, from: 30, to: 75 }, bounds)).toEqual({ from: 30, to: 75 });
    expect(sliderRange({ kind: "range", dimension: { fieldId: "n" }, from: 0, to: 500 }, bounds)).toEqual({ from: 10, to: 120 });
    expect(sliderRange({ kind: "range", dimension: { fieldId: "n" }, from: 40 }, bounds)).toEqual({ from: 40, to: 120 });
  });
});

describe("sliderStep", () => {
  it("steps by one over whole numbers", () => {
    expect(sliderStep({ min: 10, max: 120 })).toBe(1);
  });
  it("uses a power of ten that gives 100+ positions over fractional data", () => {
    expect(sliderStep({ min: 0.5, max: 2.5 })).toBe(0.01);
    expect(sliderStep({ min: 0.5, max: 12345.5 })).toBe(100);
  });
});

describe("listClause", () => {
  it("keeps the full selected dimension and values in the list filter", () => {
    const dimension = { fieldId: "date", granularity: "month" as const };
    const widget = { query: { dimensions: [dimension], metrics: [], filters: [], sort: [] } };
    expect(listClause(widget, ["2024-01-01", null])).toEqual({
      kind: "in", dimension, values: ["2024-01-01", null],
    });
    expect(listClause(widget, [])).toBeNull();
    expect(listClause({ query: { ...widget.query, dimensions: [] } }, [null])).toBeNull();
  });
});
