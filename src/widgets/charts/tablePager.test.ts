import { describe, expect, it } from "vitest";
import type { DataWidget, FilterState } from "../../document/types";
import { describeTablePage, tableViewKey } from "./tablePager";

describe("tableViewKey (when a paged table starts over at page 1)", () => {
  const table: DataWidget = {
    id: "t",
    type: "table",
    dataSourceId: "orders",
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: { dimensions: [{ fieldId: "city" }], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
    style: { pageSize: 10 },
  };
  const filter = (id: string, dataSourceId: string, values: string[]): FilterState => ({
    [id]: { dataSourceId, sourceWidgetId: id.replace(/^xf:/, ""), clause: { kind: "in", dimension: { fieldId: "region" }, values } },
  });
  const key = (widget: DataWidget, filters: FilterState = {}, tableSort?: Record<string, never[]>) =>
    tableViewKey(widget, filters, {}, tableSort);

  it("stays the same when the table's own cross-filter changes", () => {
    expect(key(table, filter("xf:t", "orders", ["East"]))).toBe(key(table));
  });

  it("stays the same when a filter on another data source changes", () => {
    expect(key(table, filter("ctl", "other", ["East"]))).toBe(key(table));
  });

  it("changes when another widget's filter on the same source changes", () => {
    expect(key(table, filter("ctl", "orders", ["East"]))).not.toBe(key(table));
    expect(key(table, filter("ctl", "orders", ["East"]))).not.toBe(key(table, filter("ctl", "orders", ["West"])));
    expect(key(table, filter("xf:bar", "orders", ["East"]))).not.toBe(key(table));
  });

  it("changes with the table's own sort, query, page size and date range", () => {
    const base = key(table);
    expect(key(table, {}, { t: [{ column: "m0", dir: "asc" }] } as never)).not.toBe(base);
    expect(key({ ...table, query: { ...table.query, limit: 5 } })).not.toBe(base);
    expect(key({ ...table, style: { pageSize: 25 } })).not.toBe(base);
    expect(key({ ...table, dateRange: { kind: "fixed", from: "2024-01-01" } })).not.toBe(base);
  });
});

describe("describeTablePage", () => {
  it("describes the first of several pages", () => {
    expect(describeTablePage({ page: 0, pageSize: 10, total: 23 })).toEqual({
      label: "1–10 of 23",
      pageCount: 3,
      page: 0,
      canPrev: false,
      canNext: true,
    });
  });

  it("describes a short last page", () => {
    expect(describeTablePage({ page: 2, pageSize: 10, total: 23 })).toMatchObject({ label: "21–23 of 23", canPrev: true, canNext: false });
  });

  it("clamps a page past the end to the last page", () => {
    expect(describeTablePage({ page: 9, pageSize: 10, total: 23 })).toMatchObject({ page: 2, label: "21–23 of 23" });
  });

  it("handles an empty result and an exact multiple", () => {
    expect(describeTablePage({ page: 0, pageSize: 10, total: 0 })).toMatchObject({ label: "0 rows", pageCount: 1, canPrev: false, canNext: false });
    expect(describeTablePage({ page: 1, pageSize: 10, total: 20 })).toMatchObject({ label: "11–20 of 20", canNext: false });
  });
});
