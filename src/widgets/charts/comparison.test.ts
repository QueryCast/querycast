import { describe, expect, it } from "vitest";
import { alignComparison, seriesKey } from "./comparison";

const plain = (rows: unknown[][]) => ({ columns: ["d0", "m0", "m1"], rows });
const long = (rows: unknown[][]) => ({ columns: ["d0", "d1", "m0", "other"], rows });

describe("alignComparison without a breakdown", () => {
  it("lines previous-period buckets up with the current ones by the period's offset", () => {
    const aligned = alignComparison({
      categories: ["2024-03-01", "2024-04-01", "2024-05-01"],
      comparison: plain([["2024-02-01", 10, 1], ["2024-03-01", 20, 2], ["2024-04-01", 30, 3]]),
      metricCount: 2,
      date: { offset: { months: -1 }, granularity: "month" },
    });
    expect(aligned.sources).toEqual(["2024-02-01", "2024-03-01", "2024-04-01"]);
    expect(aligned.series.get(seriesKey(null, false))).toEqual([[10, 20, 30], [1, 2, 3]]);
  });

  it("leaves a gap where the previous period has no bucket", () => {
    const aligned = alignComparison({
      categories: ["2024-03-01", "2024-04-01"],
      comparison: plain([["2024-03-01", 20, 2]]),
      metricCount: 1,
      date: { offset: { months: -1 }, granularity: "month" },
    });
    expect(aligned.sources).toEqual([undefined, "2024-03-01"]);
    expect(aligned.series.get(seriesKey(null, false))).toEqual([[null, 20]]);
  });

  it("aligns a previous year by twelve months and snaps weeks to their Monday", () => {
    const year = alignComparison({
      categories: ["2024-03-01"],
      comparison: plain([["2023-03-01", 7, 0]]),
      metricCount: 1,
      date: { offset: { months: -12 }, granularity: "month" },
    });
    expect(year.series.get(seriesKey(null, false))).toEqual([[7]]);

    const week = alignComparison({
      categories: ["2024-03-04"], // a Monday; one month back is Sunday Feb 4, whose week starts Monday Jan 29
      comparison: plain([["2024-01-29", 5, 0]]),
      metricCount: 1,
      date: { offset: { months: -1 }, granularity: "week" },
    });
    expect(week.series.get(seriesKey(null, false))).toEqual([[5]]);
  });

  it("aligns by the plain day count of a custom range", () => {
    const aligned = alignComparison({
      categories: ["2024-03-10", "2024-03-11"],
      comparison: plain([["2024-03-05", 1, 0], ["2024-03-06", 2, 0]]),
      metricCount: 1,
      date: { offset: { days: -5 } },
    });
    expect(aligned.series.get(seriesKey(null, false))).toEqual([[1, 2]]);
  });

  it("matches other categories by value, not position", () => {
    const aligned = alignComparison({
      categories: ["North", "South", "East"],
      comparison: plain([["South", 2, 0], ["North", 1, 0]]),
      metricCount: 1,
    });
    expect(aligned.sources).toEqual(["North", "South", undefined]);
    expect(aligned.series.get(seriesKey(null, false))).toEqual([[1, 2, null]]);
  });
});

describe("alignComparison with a breakdown", () => {
  it("aligns each breakdown value's series separately, whatever its rank in the other period", () => {
    const aligned = alignComparison({
      categories: ["2024-03-01", "2024-04-01"],
      comparison: long([
        ["2024-02-01", "NA", 5, false],
        ["2024-02-01", "EMEA", 50, false],
        ["2024-03-01", "EMEA", 60, false],
        ["2024-03-01", null, 3, true],
      ]),
      metricCount: 1,
      breakdown: true,
      date: { offset: { months: -1 }, granularity: "month" },
    });
    expect(aligned.series.get(seriesKey("EMEA", false))).toEqual([[50, 60]]);
    expect(aligned.series.get(seriesKey("NA", false))).toEqual([[5, null]]);
    expect(aligned.series.get(seriesKey(null, true))).toEqual([[null, 3]]);
    expect(aligned.series.get(seriesKey("APAC", false))).toBeUndefined();
  });
});
