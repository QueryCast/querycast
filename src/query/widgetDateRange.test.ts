import { describe, expect, it } from "vitest";
import type { DataWidget, Field, FilterState, NamedPeriod } from "../document/types";
import { activeDateRangeControl, hasCurrentPeriod, namedDateClause, widgetDateClause } from "./widgetDateRange";

const fields: Field[] = [
  { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  { id: "ordered", sourceName: "Ordered", name: "Order date", type: "date", role: "dimension" },
];
const widget: DataWidget = {
  id: "card",
  type: "scorecard",
  dataSourceId: "sales",
  layout: { x: 0, y: 0, w: 6, h: 4 },
  query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
  style: {},
};
const control: FilterState = {
  picker: {
    dataSourceId: "sales",
    sourceWidgetId: "picker",
    clause: { kind: "range", dimension: { fieldId: "ordered" }, from: "2024-03-01", to: "2024-03-31" },
  },
};

describe("having a current period", () => {
  it("is false with neither a widget date range nor a date range control", () => {
    expect(hasCurrentPeriod(widget, fields, {})).toBe(false);
  });

  it("is true with a widget date range on a source that has a date field", () => {
    expect(hasCurrentPeriod({ ...widget, dateRange: { kind: "relative", preset: "last30" } }, fields, {})).toBe(true);
    expect(hasCurrentPeriod({ ...widget, dateRange: { kind: "relative", preset: "last30" } }, fields.slice(0, 1), {})).toBe(false);
  });

  it("is true with an active date range control on the same source", () => {
    expect(hasCurrentPeriod(widget, fields, control)).toBe(true);
    expect(hasCurrentPeriod({ ...widget, dataSourceId: "other" }, fields, control)).toBe(false);
  });
});

describe("the date range control that replaces a widget date range", () => {
  const withShipped: Field[] = [...fields, { id: "shipped", sourceName: "Shipped", name: "Ship date", type: "date", role: "dimension" }];
  const on = (id: string, fieldId: string): FilterState[string] => ({
    dataSourceId: "sales",
    sourceWidgetId: id,
    clause: { kind: "range", dimension: { fieldId }, from: "2024-03-01", to: "2024-03-31" },
  });

  it("must be on the widget's date range dimension, which defaults to the first date field", () => {
    expect(activeDateRangeControl(widget, withShipped, { a: on("a", "shipped") })).toBeUndefined();
    expect(activeDateRangeControl(widget, withShipped, { a: on("a", "ordered") })?.dimension.fieldId).toBe("ordered");
    expect(hasCurrentPeriod(widget, withShipped, { a: on("a", "shipped") })).toBe(false);
  });

  it("follows the widget's chosen date range dimension", () => {
    const chosen = { ...widget, dateRangeDimension: "shipped" };
    expect(activeDateRangeControl(chosen, withShipped, { a: on("a", "ordered") })).toBeUndefined();
    expect(activeDateRangeControl(chosen, withShipped, { a: on("a", "ordered"), b: on("b", "shipped") })?.dimension.fieldId).toBe("shipped");
  });

  it("picks the first matching control by widget id when several are on that dimension", () => {
    const early: FilterState[string] = {
      dataSourceId: "sales",
      sourceWidgetId: "b",
      clause: { kind: "range", dimension: { fieldId: "ordered" }, from: "2024-01-01", to: "2024-01-31" },
    };
    const found = activeDateRangeControl(widget, withShipped, { z: on("z", "ordered"), b: early, a: on("a", "shipped") });
    expect(found).toMatchObject({ from: "2024-01-01" });
  });

  it("ignores a date range control whose targetWidgetIds omits the widget", () => {
    const scoped: FilterState = {
      picker: { ...on("picker", "ordered"), targetWidgetIds: ["other"] },
    };
    expect(activeDateRangeControl(widget, withShipped, scoped)).toBeUndefined();
    expect(hasCurrentPeriod(widget, withShipped, scoped)).toBe(false);
    expect(activeDateRangeControl({ ...widget, id: "other" }, withShipped, scoped)).toMatchObject({ from: "2024-03-01" });
    expect(hasCurrentPeriod({ ...widget, id: "other" }, withShipped, scoped)).toBe(true);
  });
});

describe("named period resolution in widgetDateClause", () => {
  const periods: NamedPeriod[] = [
    { id: "p_promo", name: "Promo season", from: "2026-03-01", to: "2026-05-31" },
  ];

  it("resolves a named widget date range to a range clause", () => {
    const namedWidget: DataWidget = { ...widget, dateRange: { kind: "named", periodId: "p_promo" } };
    expect(widgetDateClause(namedWidget, fields, { namedPeriods: periods })).toEqual({
      kind: "range",
      dimension: { fieldId: "ordered" },
      from: "2026-03-01",
      to: "2026-05-31",
    });
    expect(hasCurrentPeriod(namedWidget, fields, {}, periods)).toBe(true);
  });

  it("resolves a missing named period to null without throwing", () => {
    const broken: DataWidget = { ...widget, dateRange: { kind: "named", periodId: "p_gone" } };
    expect(namedDateClause({ kind: "named", periodId: "p_gone" }, { fieldId: "ordered" }, periods)).toBeNull();
    expect(widgetDateClause(broken, fields, { namedPeriods: periods })).toBeNull();
    expect(widgetDateClause(broken, fields, {})).toBeNull();
    expect(hasCurrentPeriod(broken, fields, {}, periods)).toBe(false);
  });
});
