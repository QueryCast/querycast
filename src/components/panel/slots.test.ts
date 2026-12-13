import { describe, expect, it } from "vitest";
import { GRANULARITIES, granularitiesFor } from "./slots";

describe("granularitiesFor", () => {
  it("hides fiscal granularities when fiscal year starts in January", () => {
    expect(granularitiesFor(undefined).map((g) => g.value)).toEqual(["year", "quarter", "month", "week", "day"]);
    expect(granularitiesFor({ fiscalYearStartMonth: 1 }).map((g) => g.value)).toEqual(["year", "quarter", "month", "week", "day"]);
  });

  it("includes fiscal year and fiscal quarter when fiscal start is not January", () => {
    expect(granularitiesFor({ fiscalYearStartMonth: 7 })).toEqual(GRANULARITIES);
    expect(granularitiesFor({ fiscalYearStartMonth: 4 }).map((g) => g.label)).toContain("Fiscal year");
    expect(granularitiesFor({ fiscalYearStartMonth: 4 }).map((g) => g.label)).toContain("Fiscal quarter");
    expect(granularitiesFor({ fiscalYearStartMonth: 4 }).map((g) => g.label)).toContain("Fiscal period");
  });

  it("keeps an already-selected fiscal granularity visible even when fiscal start is January", () => {
    expect(granularitiesFor({ fiscalYearStartMonth: 1 }, "fiscalYear").map((g) => g.value)).toEqual([
      "year",
      "quarter",
      "month",
      "week",
      "day",
      "fiscalYear",
    ]);
    expect(granularitiesFor({ fiscalYearStartMonth: 1 }, "fiscalQuarter").map((g) => g.value)).toEqual([
      "year",
      "quarter",
      "month",
      "week",
      "day",
      "fiscalQuarter",
    ]);
  });
});
