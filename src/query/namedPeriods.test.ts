import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { DataWidget, NamedPeriod } from "../document/types";
import { describeRange } from "../components/controls/DateRangePopover";
import {
  findNamedPeriod,
  matchNamedPeriod,
  MAX_NAMED_PERIODS,
  namedPeriodUsage,
  resolveNamedPeriod,
  validateNamedPeriodInput,
} from "./namedPeriods";

const periods: NamedPeriod[] = [
  { id: "p_promo", name: "Promo season", from: "2026-03-01", to: "2026-05-31" },
  { id: "p_h1", name: "H1 FY26", from: "2025-07-01", to: "2025-12-31" },
];

describe("namedPeriods pure helpers", () => {
  it("finds and resolves a named period by id, returning null for missing or invalid entries", () => {
    expect(findNamedPeriod(periods, "p_promo")).toEqual(periods[0]);
    expect(findNamedPeriod(periods, "missing")).toBeUndefined();
    expect(resolveNamedPeriod(periods, "p_promo")).toEqual({ from: "2026-03-01", to: "2026-05-31" });
    expect(resolveNamedPeriod(periods, "missing")).toBeNull();
    expect(resolveNamedPeriod(undefined, "p_promo")).toBeNull();
    expect(resolveNamedPeriod([{ id: "bad", name: "Bad", from: "2026-05-01", to: "2026-03-01" }], "bad")).toBeNull();
    expect(resolveNamedPeriod([{ id: "bad2", name: "Bad2", from: "2026-99-99", to: "2026-10-01" }], "bad2")).toBeNull();
  });

  it("matches exact named period ranges", () => {
    expect(matchNamedPeriod({ from: "2026-03-01", to: "2026-05-31" }, periods)).toEqual(periods[0]);
    expect(matchNamedPeriod({ from: "2026-03-01", to: "2026-05-30" }, periods)).toBeNull();
    expect(matchNamedPeriod({ from: "2026-03-01" }, periods)).toBeNull();
    expect(matchNamedPeriod({}, periods)).toBeNull();
    expect(matchNamedPeriod({ from: "2026-03-01", to: "2026-05-31" }, undefined)).toBeNull();
  });

  it("validates period name, uniqueness, dates, ordering, and cap", () => {
    expect(validateNamedPeriodInput({ name: "  Black Friday  ", from: "2026-11-27", to: "2026-11-30" }, periods, null)).toEqual({
      ok: true,
      value: { name: "Black Friday", from: "2026-11-27", to: "2026-11-30" },
    });
    expect(validateNamedPeriodInput({ name: "   ", from: "2026-03-01", to: "2026-03-31" }, periods, null)).toMatchObject({ ok: false });
    expect(validateNamedPeriodInput({ name: " promo SEASON ", from: "2026-01-01", to: "2026-01-31" }, periods, null)).toMatchObject({ ok: false });
    expect(validateNamedPeriodInput({ name: "Promo season", from: "2026-03-01", to: "2026-06-30" }, periods, "p_promo")).toEqual({
      ok: true,
      value: { name: "Promo season", from: "2026-03-01", to: "2026-06-30" },
    });
    expect(validateNamedPeriodInput({ name: "Bad", from: "2026-02-30", to: "2026-03-01" }, periods, null)).toMatchObject({ ok: false });
    expect(validateNamedPeriodInput({ name: "Bad", from: "2026-03-01", to: "not-a-date" }, periods, null)).toMatchObject({ ok: false });
    expect(validateNamedPeriodInput({ name: "Reversed", from: "2026-06-01", to: "2026-05-31" }, periods, null)).toMatchObject({ ok: false });
    expect(validateNamedPeriodInput({ name: "Launch day", from: "2026-04-15", to: "2026-04-15" }, periods, null)).toEqual({
      ok: true,
      value: { name: "Launch day", from: "2026-04-15", to: "2026-04-15" },
    });
    const full = Array.from({ length: MAX_NAMED_PERIODS }, (_, i) => ({
      id: `p_${i}`,
      name: `Period ${i}`,
      from: "2026-01-01",
      to: "2026-01-31",
    }));
    expect(validateNamedPeriodInput({ name: "Period 51", from: "2026-02-01", to: "2026-02-28" }, full, null)).toMatchObject({ ok: false });
    expect(validateNamedPeriodInput({ name: "Period 0", from: "2026-02-01", to: "2026-02-28" }, full, "p_0")).toMatchObject({ ok: true });
  });

  it("counts chart and control references across pages", () => {
    const report = createEmptyReport();
    const chart: DataWidget = {
      id: "w1",
      type: "scorecard",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 6, h: 4 },
      query: { dimensions: [], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
      style: {},
      dateRange: { kind: "named", periodId: "p_promo" },
    };
    const control: DataWidget = {
      id: "c1",
      type: "daterange",
      dataSourceId: "ds1",
      layout: { x: 6, y: 0, w: 8, h: 2 },
      query: { dimensions: [{ fieldId: "date" }], metrics: [], filters: [], sort: [] },
      style: {},
      defaultDateRange: { kind: "named", periodId: "p_promo" },
    };
    report.pages[0]!.widgets.push(chart, control);
    expect(namedPeriodUsage(report, "p_promo")).toEqual({ charts: 1, controls: 1, total: 2 });
    expect(namedPeriodUsage(report, "p_h1")).toEqual({ charts: 0, controls: 0, total: 0 });
  });

  it("labels matching ranges with the named period name in describeRange (taking precedence over built-in presets)", () => {
    const march: NamedPeriod[] = [{ id: "p_mar", name: "March sprint", from: "2026-03-01", to: "2026-03-31" }];
    // Even when today is 2026-04-15 (so 2026-03-01..2026-03-31 is also "Last month"), the named period wins.
    const desc = describeRange({ from: "2026-03-01", to: "2026-03-31" }, "2026-04-15", undefined, march);
    expect(desc.label).toBe("March sprint");
    expect(desc.dates).toBeTruthy();
    const fallback = describeRange({ from: "2026-04-01", to: "2026-04-15" }, "2026-04-15", undefined, march);
    expect(fallback.label).toBe("This month");
  });
});
