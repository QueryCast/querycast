import { describe, expect, it } from "vitest";
import type { DataWidget, Field, FilterClause, Granularity, NamedPeriod, ScalarValue } from "../document/types";
import { comparisonRange, planComparison, shiftClause } from "./comparisonSpec";
import { buildChartQueryBundle } from "./widgetQueryBundle";

const ctx = (offset: { months: number } | { days: number }) => ({
  fieldId: "ordered",
  current: { from: "2024-03-01", to: "2024-03-31" },
  previous: { from: "2024-02-01", to: "2024-02-29" },
  offset,
});
const inClause = (values: ScalarValue[], granularity?: Granularity): FilterClause => ({
  kind: "in",
  dimension: { fieldId: "ordered", ...(granularity && { granularity }) },
  values,
});

describe("shiftClause: in clauses on the date field", () => {
  it("moves bucket starts by whole months", () => {
    expect(shiftClause(inClause(["2024-03-01", "2024-06-01"], "month"), ctx({ months: -1 }))).toEqual(
      inClause(["2024-02-01", "2024-05-01"], "month"),
    );
    expect(shiftClause(inClause(["2024-01-01"], "year"), ctx({ months: -12 }))).toEqual(inClause(["2023-01-01"], "year"));
  });

  it("keeps the time part of timestamp buckets", () => {
    expect(shiftClause(inClause(["2024-03-01T00:00:00"], "month"), ctx({ months: -1 }))).toEqual(inClause(["2024-02-01T00:00:00"], "month"));
  });

  it("cannot move a bucket onto a different bucket boundary", () => {
    expect(shiftClause(inClause(["2024-03-01"], "month"), ctx({ days: -25 }))).toBeNull();
    expect(shiftClause(inClause(["2024-03-04"], "week"), ctx({ months: -1 }))).toBeNull();
    expect(shiftClause(inClause(["2024-03-04"], "week"), ctx({ days: -28 }))).toEqual(inClause(["2024-02-05"], "week"));
  });

  it("cannot move values that are not dates", () => {
    expect(shiftClause(inClause(["Q1"], "month"), ctx({ months: -1 }))).toBeNull();
    expect(shiftClause(inClause([2024], "year"), ctx({ months: -12 }))).toBeNull();
  });

  it("leaves a missing-date bucket as it is", () => {
    expect(shiftClause(inClause([null, "2024-03-01"], "month"), ctx({ months: -1 }))).toEqual(inClause([null, "2024-02-01"], "month"));
  });

  it("leaves clauses on other fields alone", () => {
    const other: FilterClause = { kind: "in", dimension: { fieldId: "region" }, values: ["North"] };
    expect(shiftClause(other, ctx({ months: -1 }))).toBe(other);
  });
});

describe("comparison on named periods (custom range semantics)", () => {
  it("shifts previous period by exact day count even when a named period aligns with a whole calendar month", () => {
    // Whole calendar month March 2026 (31 days): as a custom/named period, previous period is 31 days before (Jan 29 – Feb 28),
    // not calendar February (28 days).
    expect(comparisonRange("previousPeriod", { from: "2026-03-01", to: "2026-03-31" }, undefined, true)).toEqual({
      range: { from: "2026-01-29", to: "2026-02-28" },
      offset: { days: -31 },
    });
    // Multi-month promo period (92 days): previous 92 days.
    expect(comparisonRange("previousPeriod", { from: "2026-03-01", to: "2026-05-31" }, undefined, true)).toEqual({
      range: { from: "2025-11-29", to: "2026-02-28" },
      offset: { days: -92 },
    });
    // Previous year: same dates a year earlier.
    expect(comparisonRange("previousYear", { from: "2026-03-01", to: "2026-05-31" }, undefined, true)).toEqual({
      range: { from: "2025-03-01", to: "2025-05-31" },
      offset: { months: -12 },
    });
  });

  it("compares a part-year period with the whole previous (fiscal) year, keeping dates aligned a year back", () => {
    const july = { fiscalYearStartMonth: 7 };
    expect(comparisonRange("previousFullYear", { from: "2026-07-01", to: "2026-12-07" }, july)).toEqual({
      range: { from: "2025-07-01", to: "2026-06-30" },
      offset: { months: -12 },
    });
    // Named periods too: the full year doesn't depend on the period's own length.
    expect(comparisonRange("previousFullYear", { from: "2026-03-01", to: "2026-05-31" }, undefined, true)).toEqual({
      range: { from: "2025-01-01", to: "2025-12-31" },
      offset: { months: -12 },
    });

    const fields: Field[] = [
      { id: "ordered", sourceName: "ordered", name: "Date", type: "date", role: "dimension" },
      { id: "amount", sourceName: "amount", name: "Amount", type: "number", role: "metric" },
    ];
    const widget: DataWidget = {
      id: "card",
      type: "scorecard",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 6, h: 4 },
      query: { dimensions: [], metrics: [{ fieldId: "amount", agg: "sum" }], filters: [], sort: [] },
      style: {},
      dateRange: { kind: "relative", preset: "thisFiscalYear" },
      comparison: "previousFullYear",
    };
    const bundle = buildChartQueryBundle(widget, { table: "ds_1", fields }, { filters: {}, drill: {} }, { today: "2026-12-07", calendar: july });
    expect(bundle.comparisonStatus).toMatchObject({ state: "on", offset: { months: -12 }, dateFieldId: "ordered" });
    expect(bundle.queries?.main).toContain("2026-07-01");
    expect(bundle.queries?.comparison).toContain("2025-07-01");
    expect(bundle.queries?.comparison).toContain("2026-06-30");
    expect(bundle.queries?.comparison).not.toContain("2025-12-07");
  });

  it("plans widget bundle comparison for a named period using custom day-count previousPeriod and previousYear", () => {
    const fields: Field[] = [
      { id: "ordered", sourceName: "ordered", name: "Date", type: "date", role: "dimension" },
      { id: "amount", sourceName: "amount", name: "Amount", type: "number", role: "metric" },
    ];
    const periods: NamedPeriod[] = [
      { id: "p_mar", name: "March promo", from: "2026-03-01", to: "2026-03-31" },
    ];
    const widget: DataWidget = {
      id: "card",
      type: "scorecard",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 6, h: 4 },
      query: { dimensions: [], metrics: [{ fieldId: "amount", agg: "sum" }], filters: [], sort: [] },
      style: {},
      dateRange: { kind: "named", periodId: "p_mar" },
      comparison: "previousPeriod",
    };

    const prevBundle = buildChartQueryBundle(widget, { table: "ds_1", fields }, { filters: {}, drill: {} }, { namedPeriods: periods });
    expect(prevBundle.comparisonStatus).toMatchObject({ state: "on", offset: { days: -31 }, dateFieldId: "ordered" });
    expect(prevBundle.queries?.main).toContain("2026-03-01");
    expect(prevBundle.queries?.comparison).toContain("2026-01-29");

    const prevYearBundle = buildChartQueryBundle(
      { ...widget, comparison: "previousYear" },
      { table: "ds_1", fields },
      { filters: {}, drill: {} },
      { namedPeriods: periods },
    );
    expect(prevYearBundle.comparisonStatus).toMatchObject({ state: "on", offset: { months: -12 }, dateFieldId: "ordered" });
    expect(prevYearBundle.queries?.comparison).toContain("2025-03-01");

    const clause: FilterClause = { kind: "range", dimension: { fieldId: "ordered" }, from: "2026-03-01", to: "2026-03-31" };
    const planned = planComparison({
      mode: "previousPeriod",
      spec: widget.query,
      extraFilters: [clause],
      currentPeriod: clause,
      customPeriod: true,
    });
    expect("suppressed" in planned).toBe(false);
    if ("suppressed" in planned) throw new Error("expected active comparison plan");
    expect(planned.previous).toEqual({ from: "2026-01-29", to: "2026-02-28" });
    expect(planned.offset).toEqual({ days: -31 });
  });
});
