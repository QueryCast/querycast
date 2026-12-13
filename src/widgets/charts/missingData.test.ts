import { describe, expect, it } from "vitest";
import { fillDateGaps, nextBucket, valuesOnFilled } from "./missingData";

describe("fillDateGaps", () => {
  it("adds missing days, keeping the result's own date form", () => {
    const filled = fillDateGaps(["2024-01-01", "2024-01-04"], "day");
    expect(filled.categories).toEqual(["2024-01-01", "2024-01-02", "2024-01-03", "2024-01-04"]);
    expect(filled.sourceIndex).toEqual([0, null, null, 1]);
    expect(fillDateGaps(["2024-01-01 00:00:00", "2024-01-03 00:00:00"], "day").categories[1]).toBe("2024-01-02 00:00:00");
  });

  it("walks weeks from the calendar's week start", () => {
    // Sunday weeks: 7 Jan 2024 and 21 Jan 2024 are Sundays.
    expect(fillDateGaps(["2024-01-07", "2024-01-21"], "week", { weekStart: "sunday" }).categories).toEqual(["2024-01-07", "2024-01-14", "2024-01-21"]);
    expect(fillDateGaps(["2024-01-01", "2024-01-22"], "week").categories).toHaveLength(4);
  });

  it("walks months, quarters and years", () => {
    expect(fillDateGaps(["2024-01-01", "2024-04-01"], "month").categories).toEqual(["2024-01-01", "2024-02-01", "2024-03-01", "2024-04-01"]);
    expect(fillDateGaps(["2023-10-01", "2024-07-01"], "quarter").categories).toEqual(["2023-10-01", "2024-01-01", "2024-04-01", "2024-07-01"]);
    expect(fillDateGaps(["2020-01-01", "2023-01-01"], "year").categories).toHaveLength(4);
  });

  it("walks fiscal quarters and years from the fiscal start month", () => {
    // July fiscal year: quarters start Jul, Oct, Jan, Apr.
    expect(fillDateGaps(["2024-07-01", "2025-04-01"], "fiscalQuarter", { fiscalYearStartMonth: 7 }).categories).toEqual(["2024-07-01", "2024-10-01", "2025-01-01", "2025-04-01"]);
    expect(fillDateGaps(["2022-07-01", "2024-07-01"], "fiscalYear", { fiscalYearStartMonth: 7 }).categories).toEqual(["2022-07-01", "2023-07-01", "2024-07-01"]);
  });

  it("keeps a blank date at the end", () => {
    const filled = fillDateGaps(["2024-01-01", "2024-01-03", null], "day");
    expect(filled.categories).toEqual(["2024-01-01", "2024-01-02", "2024-01-03", null]);
    expect(filled.sourceIndex).toEqual([0, null, 1, 2]);
  });

  it("leaves categories that are not dates in ascending order alone", () => {
    expect(fillDateGaps(["2024-03-01", "2024-01-01"], "month").sourceIndex).toEqual([0, 1]);
    expect(fillDateGaps(["East", "West"], "month").categories).toEqual(["East", "West"]);
    expect(fillDateGaps(["2024-01-01"], "day").categories).toEqual(["2024-01-01"]);
  });

  it("leaves text that only starts like a date alone", () => {
    expect(fillDateGaps(["2024-99-99", "2025-01-01"], "month").categories).toEqual(["2024-99-99", "2025-01-01"]);
    expect(fillDateGaps(["2024-01-01 Foo", "2024-03-01 Bar"], "month").categories).toHaveLength(2);
    expect(fillDateGaps(["2024-01-01T00:00:00.000Z", "2024-03-01T00:00:00.000Z"], "month").categories).toHaveLength(3);
  });

  it("does not fill absurd spans", () => {
    expect(fillDateGaps(["1900-01-01", "2024-01-01"], "day").categories).toHaveLength(2);
  });
});

describe("missing-data policies", () => {
  it("maps values onto filled categories, as zero or as a blank", () => {
    expect(valuesOnFilled([5, null, 7], [0, null, 1, 2], "zero")).toEqual([5, 0, 0, 7]);
    expect(valuesOnFilled([5, null, 7], [0, null, 1, 2], "gap")).toEqual([5, null, null, 7]);
    expect(valuesOnFilled([5, 7], [0, null, 1], "connect")).toEqual([5, null, 7]);
  });

  it("steps one bucket", () => {
    expect(nextBucket("2024-01-31", "month")).toBe("2024-02-29");
    expect(nextBucket("2024-02-01", "fiscalPeriod")).toBe("2024-03-01");
  });
});
