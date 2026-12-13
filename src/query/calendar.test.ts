import { describe, expect, it } from "vitest";
import {
  bucketStart,
  DATE_PRESETS,
  DEFAULT_CALENDAR,
  FISCAL_PRESET_IDS,
  fiscalPeriodOf,
  fiscalQuarterOf,
  fiscalYearOf,
  listBuckets,
  matchPreset,
  presetsFor,
  previousPeriod,
  previousPeriodOffset,
  previousFullYear,
  previousYear,
  presetRange,
  resolveCalendar,
  shiftDate,
  sparklineGranularity,
  todayIso,
} from "./calendar";

describe("previous period", () => {
  it.each([
    ["2024-03-01", "2024-03-31", "2024-02-01", "2024-02-29"],
    ["2024-04-01", "2024-06-30", "2024-01-01", "2024-03-31"],
    ["2024-01-01", "2024-12-31", "2023-01-01", "2023-12-31"],
    ["2024-01-01", "2024-01-31", "2023-12-01", "2023-12-31"],
  ])("compares the whole period %s to %s with the preceding unit", (from, to, expectedFrom, expectedTo) => {
    expect(previousPeriod({ from, to })).toEqual({ from: expectedFrom, to: expectedTo });
  });

  it.each([
    ["2024-03-01", "2024-03-15", "2024-02-01", "2024-02-15"],
    ["2023-03-01", "2023-03-30", "2023-02-01", "2023-02-28"],
    ["2024-04-01", "2024-05-31", "2024-01-01", "2024-02-29"],
    ["2024-01-01", "2024-10-15", "2023-01-01", "2023-10-15"],
  ])("compares the to-date period %s to %s with the same stretch of the preceding unit", (from, to, expectedFrom, expectedTo) => {
    expect(previousPeriod({ from, to })).toEqual({ from: expectedFrom, to: expectedTo });
  });

  it("honors a known year-to-date unit even when the dates form a whole month", () => {
    expect(previousPeriod({ from: "2024-01-01", to: "2024-01-31" }, "year")).toEqual({
      from: "2023-01-01",
      to: "2023-01-31",
    });
  });

  it("honors a custom range even when the dates form a whole month", () => {
    expect(previousPeriod({ from: "2024-03-01", to: "2024-03-31" }, "custom")).toEqual({
      from: "2024-01-30",
      to: "2024-02-29",
    });
  });

  it("compares a custom range with the same number of days immediately before it", () => {
    expect(previousPeriod({ from: "2024-01-02", to: "2024-01-05" })).toEqual({
      from: "2023-12-29",
      to: "2024-01-01",
    });
  });
});

it("shifts a period back one year and clamps February 29 to February 28", () => {
  expect(previousYear({ from: "2024-02-29", to: "2024-03-31" })).toEqual({
    from: "2023-02-28",
    to: "2023-03-31",
  });
});

it("finds the whole (fiscal) year before the one a period starts in", () => {
  const july = { fiscalYearStartMonth: 7 };
  // This fiscal year so far: all of last fiscal year.
  expect(previousFullYear({ from: "2026-07-01", to: "2026-12-07" }, july)).toEqual({ from: "2025-07-01", to: "2026-06-30" });
  // A whole fiscal year: the one before it.
  expect(previousFullYear({ from: "2025-07-01", to: "2026-06-30" }, july)).toEqual({ from: "2024-07-01", to: "2025-06-30" });
  // A month in the second half of a fiscal year still compares with the previous whole fiscal year.
  expect(previousFullYear({ from: "2027-03-01", to: "2027-03-31" }, july)).toEqual({ from: "2025-07-01", to: "2026-06-30" });
  // Without a fiscal calendar: calendar years, including a leap year.
  expect(previousFullYear({ from: "2025-01-01", to: "2025-02-10" })).toEqual({ from: "2024-01-01", to: "2024-12-31" });
  expect(previousFullYear({ from: "2025-11-15", to: "2025-11-15" }, { fiscalYearStartMonth: 1 })).toEqual({ from: "2024-01-01", to: "2024-12-31" });
});

it("counts a preset back from the supplied today", () => {
  expect(presetRange("last7", "2025-01-03")).toEqual({
    from: "2024-12-28",
    to: "2025-01-03",
  });
  expect(presetRange("last7", "2024-03-02")).toEqual({
    from: "2024-02-25",
    to: "2024-03-02",
  });
});

it("today is the current UTC date", () => {
  expect(todayIso(new Date("2026-11-25T23:30:00Z"))).toBe("2026-11-25");
});

describe("whole-period and rolling presets", () => {
  const today = "2024-05-15";

  it.each([
    ["last28", "2024-04-18", "2024-05-15"],
    ["yesterday", "2024-05-14", "2024-05-14"],
    ["lastMonth", "2024-04-01", "2024-04-30"],
    ["thisQuarter", "2024-04-01", "2024-05-15"],
    ["lastQuarter", "2024-01-01", "2024-03-31"],
    ["lastYear", "2023-01-01", "2023-12-31"],
  ] as const)("resolves %s counting back from today", (preset, from, to) => {
    expect(presetRange(preset, today)).toEqual({ from, to });
  });

  it("resolves last month and last quarter across a year boundary", () => {
    const january = "2024-01-10";
    expect(presetRange("lastMonth", january)).toEqual({ from: "2023-12-01", to: "2023-12-31" });
    expect(presetRange("lastQuarter", january)).toEqual({ from: "2023-10-01", to: "2023-12-31" });
    expect(presetRange("yesterday", "2024-03-01")).toEqual({ from: "2024-02-29", to: "2024-02-29" });
  });

  it("offers Last 28 days in the picker", () => {
    expect(DATE_PRESETS.map((p) => p.label)).toEqual(expect.arrayContaining(["Last 28 days", "Yesterday", "Last month", "This quarter", "Last quarter", "Last year"]));
  });

  it.each(presetsFor(undefined).map((p) => p.id))("matches %s back to itself", (id) => {
    expect(matchPreset(presetRange(id, today), today)).toBe(id);
  });

  it.each([
    ["lastMonth", "2024-03-01", "2024-03-31"],
    ["lastQuarter", "2023-10-01", "2023-12-31"],
    ["lastYear", "2022-01-01", "2022-12-31"],
    ["yesterday", "2024-05-13", "2024-05-13"],
    ["last28", "2024-03-21", "2024-04-17"],
  ] as const)("compares %s with the preceding whole unit (previous period)", (preset, from, to) => {
    const current = presetRange(preset, today) as { from: string; to: string };
    expect(previousPeriod(current)).toEqual({ from, to });
  });

  it("compares a single day on the first of a month with the day before, not the first of the previous month", () => {
    const current = presetRange("yesterday", "2024-06-02") as { from: string; to: string };
    expect(current).toEqual({ from: "2024-06-01", to: "2024-06-01" });
    expect(previousPeriod(current)).toEqual({ from: "2024-05-31", to: "2024-05-31" });
  });

  it("compares this quarter to date with the same stretch of the previous quarter", () => {
    const current = presetRange("thisQuarter", today) as { from: string; to: string };
    expect(previousPeriod(current)).toEqual({ from: "2024-01-01", to: "2024-02-15" });
  });
});

describe("granularity buckets", () => {
  it.each([
    ["day", "2024-05-15"],
    ["week", "2024-05-13"],
    ["month", "2024-05-01"],
    ["quarter", "2024-04-01"],
    ["year", "2024-01-01"],
  ] as const)("starts the %s bucket on %s", (granularity, expected) => {
    expect(bucketStart("2024-05-15", granularity)).toBe(expected);
  });

  it("starts weeks on Monday, including weeks across a year boundary", () => {
    expect(bucketStart("2023-01-01", "week")).toBe("2022-12-26");
  });
});

describe("period offsets", () => {
  it.each([
    ["whole month", "2024-03-01", "2024-03-31", { months: -1 }],
    ["whole quarter", "2024-04-01", "2024-06-30", { months: -3 }],
    ["month to date", "2024-03-01", "2024-03-15", { months: -1 }],
    ["year to date", "2024-01-01", "2024-10-15", { months: -12 }],
    ["custom range", "2024-01-02", "2024-01-05", { days: -4 }],
  ])("shifts dates by the same amount as the previous period of a %s", (_name, from, to, offset) => {
    expect(previousPeriodOffset({ from, to })).toEqual(offset);
  });

  it("applies calendar offsets, clamping to the end of the destination month", () => {
    expect(shiftDate("2024-03-31", { months: -1 })).toBe("2024-02-29");
    expect(shiftDate("2024-03-01", { months: -12 })).toBe("2023-03-01");
    expect(shiftDate("2024-03-01", { days: -4 })).toBe("2024-02-26");
  });
});

describe("sparkline bucketing", () => {
  it.each([
    ["single day (1 day)", "2024-03-10", "2024-03-10", "day"],
    ["whole 31-day month (31 days)", "2024-03-01", "2024-03-31", "day"],
    ["just over a month (32 days)", "2024-03-01", "2024-04-01", "week"],
    ["exact 180-day leap span", "2024-01-01", "2024-06-28", "week"],
    ["exact 180-day non-leap span", "2023-01-01", "2023-06-29", "week"],
    ["181-day leap span", "2024-01-01", "2024-06-29", "month"],
    ["full year", "2024-01-01", "2024-12-31", "month"],
  ] as const)("picks %s granularity for %s to %s -> %s", (_label, from, to, expected) => {
    expect(sparklineGranularity({ from, to })).toBe(expected);
  });

  it("lists inclusive day, week (Monday-start), and month buckets across a range", () => {
    expect(listBuckets({ from: "2024-03-01", to: "2024-03-03" }, "day")).toEqual([
      "2024-03-01",
      "2024-03-02",
      "2024-03-03",
    ]);
    // 2024-01-01 is Monday; 2023-12-31 is Sunday (belongs to week starting 2023-12-25)
    expect(listBuckets({ from: "2023-12-31", to: "2024-01-10" }, "week")).toEqual([
      "2023-12-25",
      "2024-01-01",
      "2024-01-08",
    ]);
    expect(listBuckets({ from: "2023-11-15", to: "2024-02-02" }, "month")).toEqual([
      "2023-11-01",
      "2023-12-01",
      "2024-01-01",
      "2024-02-01",
    ]);
  });
});

describe("calendar settings", () => {
  const july = { fiscalYearStartMonth: 7 };

  it("fills absent settings from the defaults", () => {
    expect(resolveCalendar({})).toEqual(DEFAULT_CALENDAR);
    expect(DEFAULT_CALENDAR).toEqual({ fiscalYearStartMonth: 1, weekStart: "monday", timeZone: "UTC" });
    expect(resolveCalendar({ calendar: { weekStart: "sunday" } })).toEqual({ ...DEFAULT_CALENDAR, weekStart: "sunday" });
  });

  it("today is the calendar date in the report's time zone", () => {
    expect(todayIso(new Date("2026-01-01T03:00:00Z"), "America/New_York")).toBe("2025-12-31");
    expect(todayIso(new Date("2025-12-31T20:00:00Z"), "Australia/Sydney")).toBe("2026-01-01");
    expect(todayIso(new Date("2025-12-31T20:00:00Z"), "UTC")).toBe("2025-12-31");
    expect(todayIso(new Date("2025-12-31T20:00:00Z"), "Not/AZone")).toBe("2025-12-31");
  });

  it.each([
    // 2026-11-25 is a Wednesday.
    ["monday", "2026-11-23"],
    ["sunday", "2026-11-22"],
    ["saturday", "2026-11-21"],
  ] as const)("weeks starting on %s", (weekStart, start) => {
    expect(bucketStart("2026-11-25", "week", { weekStart })).toBe(start);
    expect(bucketStart(start, "week", { weekStart })).toBe(start);
    expect(bucketStart(shiftDate(start, { days: 6 }), "week", { weekStart })).toBe(start);
  });

  it.each([
    ["2026-11-25", 7, "2026-07-01", "2026-10-01"],
    ["2026-06-30", 7, "2025-07-01", "2026-04-01"],
    ["2026-07-01", 7, "2026-07-01", "2026-07-01"],
    ["2026-02-10", 4, "2025-04-01", "2026-01-01"],
    ["2026-02-10", 11, "2025-11-01", "2026-02-01"],
    ["2026-01-10", 11, "2025-11-01", "2025-11-01"],
    ["2026-12-31", 2, "2026-02-01", "2026-11-01"],
    ["2026-02-10", 1, "2026-01-01", "2026-01-01"],
  ] as const)("fiscal buckets of %s with the year starting in month %i", (iso, fiscalYearStartMonth, year, quarter) => {
    expect(bucketStart(iso, "fiscalYear", { fiscalYearStartMonth })).toBe(year);
    expect(bucketStart(iso, "fiscalQuarter", { fiscalYearStartMonth })).toBe(quarter);
  });

  it("fiscal units without settings are the calendar ones", () => {
    expect(bucketStart("2026-11-25", "fiscalYear")).toBe(bucketStart("2026-11-25", "year"));
    expect(bucketStart("2026-11-25", "fiscalQuarter")).toBe(bucketStart("2026-11-25", "quarter"));
  });

  it("names a fiscal year by the year it ends in", () => {
    expect(fiscalYearOf("2025-07-01", 7)).toBe(2026);
    expect(fiscalYearOf("2026-06-30", 7)).toBe(2026);
    expect(fiscalYearOf("2026-07-01", 7)).toBe(2027);
    expect(fiscalYearOf("2026-12-31", 1)).toBe(2026);
    expect(fiscalQuarterOf("2025-07-01", 7)).toBe(1);
    expect(fiscalQuarterOf("2025-11-30", 7)).toBe(2);
    expect(fiscalQuarterOf("2026-06-30", 7)).toBe(4);
    expect(fiscalQuarterOf("2026-05-01", 1)).toBe(2);
  });

  it("numbers fiscal periods from the fiscal year start month", () => {
    expect(fiscalPeriodOf("2026-07-01", 7)).toBe(1);
    expect(fiscalPeriodOf("2026-06-15", 7)).toBe(12);
    expect(fiscalPeriodOf("2026-03-10", 1)).toBe(3);
  });

  it("a fiscal period bucket is the calendar month", () => {
    expect(bucketStart("2026-11-25", "fiscalPeriod", { fiscalYearStartMonth: 7 })).toBe("2026-11-01");
    expect(bucketStart("2026-11-25", "fiscalPeriod")).toBe(bucketStart("2026-11-25", "month"));
  });

  it("fiscal presets count from today", () => {
    const today = "2026-11-25";
    expect(presetRange("thisFiscalYear", today, july)).toEqual({ from: "2026-07-01", to: today });
    expect(presetRange("lastFiscalYear", today, july)).toEqual({ from: "2025-07-01", to: "2026-06-30" });
    expect(presetRange("thisFiscalQuarter", today, july)).toEqual({ from: "2026-10-01", to: today });
    expect(presetRange("lastFiscalQuarter", today, july)).toEqual({ from: "2026-07-01", to: "2026-09-30" });
    expect(presetRange("lastFiscalQuarter", today, { fiscalYearStartMonth: 2 })).toEqual({ from: "2026-08-01", to: "2026-10-31" });
  });

  it("lists fiscal presets only when the fiscal year does not start in January", () => {
    const ids = (calendar?: { fiscalYearStartMonth: number }) => presetsFor(calendar).map((p) => p.id);
    expect(ids()).toEqual(DATE_PRESETS.filter((p) => !FISCAL_PRESET_IDS.has(p.id)).map((p) => p.id));
    expect(ids({ fiscalYearStartMonth: 1 })).toEqual(ids());
    expect(ids(july)).toEqual([...ids().slice(0, -1), "thisFiscalQuarter", "lastFiscalQuarter", "thisFiscalYear", "lastFiscalYear", "all"]);
    expect(DATE_PRESETS.find((p) => p.id === "thisFiscalYear")?.label).toBe("This fiscal year");
    expect(DATE_PRESETS.find((p) => p.id === "lastFiscalQuarter")?.label).toBe("Last fiscal quarter");
  });

  it("matches only the presets the calendar offers, first match first", () => {
    const today = "2026-11-25";
    expect(matchPreset({ from: "2026-07-01", to: today }, today, july)).toBe("thisFiscalYear");
    expect(matchPreset({ from: "2026-07-01", to: today }, today)).toBeNull();
    // A fiscal year from April has the calendar's quarters, so the calendar preset is listed (and matched) first.
    expect(matchPreset({ from: "2026-10-01", to: today }, today, { fiscalYearStartMonth: 4 })).toBe("thisQuarter");
    // July fiscal quarters are calendar quarters, so a fiscal quarter preset matches the calendar one listed first.
    expect(matchPreset(presetRange("lastFiscalQuarter", today, july), today, july)).toBe("lastQuarter");
    const feb = { fiscalYearStartMonth: 2 };
    for (const p of presetsFor(feb)) {
      const matched = matchPreset(presetRange(p.id, today, feb), today, feb);
      expect(presetRange(matched!, today, feb)).toEqual(presetRange(p.id, today, feb));
    }
    expect(matchPreset(presetRange("lastFiscalYear", today, feb), today, feb)).toBe("lastFiscalYear");
  });

  it("compares a fiscal year to date with the same stretch of the previous fiscal year", () => {
    const range = { from: "2026-07-01", to: "2026-11-25" };
    expect(previousPeriod(range, undefined, july)).toEqual({ from: "2025-07-01", to: "2025-11-25" });
    expect(previousPeriodOffset(range, undefined, july)).toEqual({ months: -12 });
    // Without a fiscal year it is a run of days.
    expect(previousPeriodOffset(range)).toEqual({ days: -148 });
  });

  it("compares whole fiscal units with the previous whole fiscal unit", () => {
    expect(previousPeriod({ from: "2025-07-01", to: "2026-06-30" }, undefined, july)).toEqual({ from: "2024-07-01", to: "2025-06-30" });
    expect(previousPeriodOffset({ from: "2025-07-01", to: "2026-06-30" }, undefined, july)).toEqual({ months: -12 });
    const feb = { fiscalYearStartMonth: 2 };
    expect(previousPeriod({ from: "2026-08-01", to: "2026-10-31" }, undefined, feb)).toEqual({ from: "2026-05-01", to: "2026-07-31" });
    expect(previousPeriodOffset({ from: "2026-08-01", to: "2026-10-31" }, undefined, feb)).toEqual({ months: -3 });
    expect(previousPeriod({ from: "2026-08-01", to: "2026-09-15" }, undefined, feb)).toEqual({ from: "2026-05-01", to: "2026-06-15" });
  });

  it("lists week buckets from the calendar's week start", () => {
    expect(listBuckets({ from: "2026-11-01", to: "2026-11-14" }, "week", { weekStart: "sunday" })).toEqual(["2026-11-01", "2026-11-08"]);
    expect(listBuckets({ from: "2026-11-01", to: "2026-11-14" }, "week")).toEqual(["2026-10-26", "2026-11-02", "2026-11-09"]);
  });
});
