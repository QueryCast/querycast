import { assert, expect, it } from "vitest";
import type { DataWidget } from "../document/types";
import { DEFAULT_CALENDAR } from "./calendar";
import type { SqlSource } from "./sql";
import { planWidget } from "./widgetData";

const source: SqlSource = {
  table: "sales",
  fields: [
    { id: "ordered", sourceName: "Ordered", name: "Ordered", type: "date", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};
const widget: DataWidget = {
  id: "card", type: "scorecard", dataSourceId: "ds", layout: { x: 0, y: 0, w: 4, h: 3 },
  query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
  style: {},
};
const input = { widget, source, calendar: DEFAULT_CALENDAR, interaction: { filters: {}, drill: {} } };
const main = 'SELECT SUM("revenue") AS m0 FROM "sales"';

it("returns a ready chart bundle and its effective spec synchronously", () => {
  expect(planWidget(input)).toMatchObject({
    kind: "ready", queries: { main }, spec: widget.query, comparisonStatus: { state: "off" },
  });
});

it("resolves both dates from the sparkline anchor row", () => {
  const plan = planWidget({ ...input, widget: { ...widget, style: { showSparkline: true } } });
  assert(plan.kind === "anchor");
  expect(plan.anchorQuery).toBe('SELECT MIN("ordered") AS min, MAX("ordered") AS max FROM "sales"');
  // The value doesn't wait for the anchor: only the sparkline does.
  expect(plan.queries).toEqual({ main });

  const ready = plan.resolve(["2024-01-02T00:00:00", "2024-03-05T00:00:00"]);
  assert(ready.kind === "ready");
  expect(ready.queries.main).toBe(main);
  expect(ready.queries.sparkline).toContain(`date_trunc('week', "ordered")`);
  expect(ready.sparklineMeta).toEqual({
    granularity: "week", current: { from: "2024-01-02", to: "2024-03-05" },
  });
  const empty = plan.resolve(undefined);
  assert(empty.kind === "ready");
  expect(empty.queries).toEqual({ main });
});

const controls: { type: DataWidget["type"]; fieldId: string; sql: string | null }[] = [
  { type: "input", fieldId: "ordered", sql: null },
  { type: "checkbox", fieldId: "ordered", sql: null },
  { type: "slider", fieldId: "revenue", sql: 'SELECT MIN("revenue") AS min, MAX("revenue") AS max FROM "sales"' },
  { type: "daterange", fieldId: "ordered", sql: 'SELECT MIN("ordered") AS min, MAX("ordered") AS max FROM "sales"' },
  ...(["dropdown", "multiselect", "fixedlist"] satisfies DataWidget["type"][]).map((type) => ({
    type,
    fieldId: "ordered",
    sql: 'SELECT "ordered" AS value, COUNT(*) AS count FROM "sales" GROUP BY "ordered" ORDER BY count DESC, value ASC NULLS LAST LIMIT 500',
  })),
];
it.each(controls)("plans queries for a $type control", ({ type, fieldId, sql }) => {
  const query = { ...widget.query, dimensions: [{ fieldId }], metrics: [] };
  expect(planWidget({ ...input, widget: { ...widget, type, query } })).toEqual(
    sql === null ? { kind: "none", spec: query } : { kind: "options", sql },
  );
});

it("returns a build error for an unknown metric field", () => {
  const query = { ...widget.query, metrics: [{ fieldId: "missing", agg: "sum" }] } satisfies DataWidget["query"];
  expect(planWidget({ ...input, widget: { ...widget, query } })).toEqual({
    kind: "error", message: 'Unknown field "missing" in source "sales"',
  });
});

it("derives today from the injected clock in the report's time zone", () => {
  const plan = planWidget({
    ...input,
    widget: { ...widget, dateRange: { kind: "relative", preset: "yesterday" } },
    calendar: { ...DEFAULT_CALENDAR, timeZone: "America/Los_Angeles" },
    now: () => new Date("2024-03-01T02:00:00Z"),
  });
  assert(plan.kind === "ready");
  expect(plan.queries.main).toContain("TIMESTAMP '2024-02-28'");
  expect(plan.queries.main).not.toContain("TIMESTAMP '2024-02-29'");
});
