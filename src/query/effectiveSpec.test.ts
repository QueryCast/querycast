import { describe, expect, it } from "vitest";
import type { ActiveFilter, FilterState, DataWidget } from "../document/types";
import { buildQuery } from "./sql";
import { crossFilterKey, currentDimension, drillDepth, effectiveSpec } from "./effectiveSpec";

const fields = [
  { id: "region", sourceName: "region", name: "Region", type: "text" as const, role: "dimension" as const },
  { id: "country", sourceName: "country", name: "Country", type: "text" as const, role: "dimension" as const },
  { id: "date", sourceName: "date", name: "Date", type: "date" as const, role: "dimension" as const },
  { id: "rev", sourceName: "rev", name: "Revenue", type: "number" as const, role: "metric" as const },
];

const bar: DataWidget = {
  id: "w1",
  type: "bar",
  dataSourceId: "ds",
  layout: { x: 0, y: 0, w: 6, h: 4 },
  query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "rev", agg: "sum" }], filters: [], sort: [] },
  style: {},
};
const other: DataWidget = { ...bar, id: "w2" };

const xf = (widgetId: string, values: (string | number | null)[], ds = "ds", fieldId = "region"): ActiveFilter => ({
  dataSourceId: ds,
  sourceWidgetId: widgetId,
  clause: { kind: "in", dimension: { fieldId }, values },
});
const control = (id: string, fieldId = "country", values: string[] = ["DE"]): ActiveFilter => xf(id, values, "ds", fieldId);

describe("effectiveSpec: no interaction", () => {
  it("returns the widget's own spec and a stable empty filter list", () => {
    const a = effectiveSpec(bar, {}, {});
    expect(a.spec).toBe(bar.query);
    expect(a.extraFilters).toEqual([]);
    expect(a.extraFilters).toBe(effectiveSpec(bar, {}, {}).extraFilters);
  });

  it("ignores drill state for widgets without a hierarchy", () => {
    expect(effectiveSpec(bar, {}, { w1: ["EMEA"] }).spec).toBe(bar.query);
  });
});

describe("effectiveSpec: cross-filters and controls", () => {
  it("applies another widget's cross-filter", () => {
    const r = effectiveSpec(other, { [crossFilterKey("w1")]: xf("w1", ["EMEA"]) }, {});
    expect(r.extraFilters).toEqual([{ kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] }]);
  });

  it("skips a widget's own cross-filter (it highlights instead)", () => {
    const filters = { [crossFilterKey("w1")]: xf("w1", ["EMEA"]) };
    expect(effectiveSpec(bar, filters, {}).extraFilters).toEqual([]);
  });

  it("skips filters that belong to another data source", () => {
    const filters = { [crossFilterKey("w9")]: xf("w9", ["EMEA"], "other-ds") };
    expect(effectiveSpec(bar, filters, {}).extraFilters).toEqual([]);
  });

  it("applies control filters to charts, but a control does not filter its own options list", () => {
    const filters = { ctl1: control("ctl1"), ctl2: control("ctl2", "region", ["EMEA"]) };
    const ctl1: DataWidget = { ...bar, id: "ctl1", type: "dropdown", query: { ...bar.query, dimensions: [{ fieldId: "country" }], metrics: [] } };
    expect(effectiveSpec(bar, filters, {}).extraFilters).toHaveLength(2);
    const forCtl1 = effectiveSpec(ctl1, filters, {}).extraFilters;
    expect(forCtl1).toEqual([{ kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] }]);
  });

  it("applies a scoped control only to its targeted widgets (including cascading list controls)", () => {
    const ctl: ActiveFilter = { ...control("ctl1", "country", ["DE"]), targetWidgetIds: ["w1", "dd2"] };
    const emptyScoped: ActiveFilter = { ...control("ctl_empty", "region", ["EMEA"]), targetWidgetIds: [] };
    const dd1: DataWidget = { ...bar, id: "dd1", type: "dropdown", query: { ...bar.query, dimensions: [{ fieldId: "region" }], metrics: [] } };
    const dd2: DataWidget = { ...dd1, id: "dd2" };
    const filters: FilterState = { ctl1: ctl, ctl_empty: emptyScoped };

    expect(effectiveSpec(bar, filters, {}).extraFilters).toEqual([ctl.clause]);
    expect(effectiveSpec(other, filters, {}).extraFilters).toEqual([]);
    expect(effectiveSpec(dd1, filters, {}).extraFilters).toEqual([]);
    expect(effectiveSpec(dd2, filters, {}).extraFilters).toEqual([ctl.clause]);
  });

  it("applies date range clauses and drops empty clauses", () => {
    const filters: FilterState = {
      dates: { dataSourceId: "ds", sourceWidgetId: "dates", clause: { kind: "range", dimension: { fieldId: "date" }, from: "2024-01-01", to: "2024-03-31" } },
      emptyIn: xf("e1", []),
      emptyRange: { dataSourceId: "ds", sourceWidgetId: "e2", clause: { kind: "range", dimension: { fieldId: "date" } } },
    };
    expect(effectiveSpec(bar, filters, {}).extraFilters).toEqual([
      { kind: "range", dimension: { fieldId: "date" }, from: "2024-01-01", to: "2024-03-31" },
    ]);
  });

  it("is deterministic: filter insertion order and `in` value order do not change the SQL", () => {
    const a: FilterState = {
      zz: control("zz", "country", ["FR", "DE", "DE"]),
      [crossFilterKey("w1")]: xf("w1", ["APAC", "EMEA"]),
    };
    const b: FilterState = {
      [crossFilterKey("w1")]: xf("w1", ["EMEA", "APAC"]),
      zz: control("zz", "country", ["DE", "FR"]),
    };
    const src = { table: "t", fields };
    const sql = (s: FilterState) => {
      const r = effectiveSpec(other, s, {});
      return buildQuery(r.spec, src, r.extraFilters);
    };
    expect(sql(a)).toBe(sql(b));
    expect(sql(a)).toContain("IN ('APAC', 'EMEA')");
    expect(sql(a)).toContain("IN ('DE', 'FR')");
  });

  it("keeps the original clause object when it is already canonical", () => {
    const f = xf("w1", ["A", "B"]);
    expect(effectiveSpec(other, { [crossFilterKey("w1")]: f }, {}).extraFilters[0]).toBe(f.clause);
  });

  it("does not mutate its inputs", () => {
    const filters = { b: control("b", "country", ["Z", "A"]), a: xf("w1", ["Q"]) };
    const snapshot = JSON.stringify(filters);
    effectiveSpec(other, filters, {});
    expect(JSON.stringify(filters)).toBe(snapshot);
  });

  it("sorts mixed scalar values null < boolean < number < string", () => {
    const r = effectiveSpec(other, { k: xf("x", ["b", 2, null, "a", 1]) }, {});
    expect(r.extraFilters[0]).toMatchObject({ values: [null, 1, 2, "a", "b"] });
  });
});

describe("effectiveSpec: drill", () => {
  const drillable: DataWidget = {
    ...bar,
    drill: { hierarchy: [{ fieldId: "region" }, { fieldId: "country" }] },
  };

  it("at the root returns the widget's own spec (level 0 equals dimensions[0])", () => {
    const r = effectiveSpec(drillable, {}, {});
    expect(r.spec).toBe(drillable.query);
    expect(r.extraFilters).toEqual([]);
  });

  it("replaces dimensions[0] with hierarchy[path.length] and filters on the chosen values", () => {
    const r = effectiveSpec(drillable, {}, { w1: ["EMEA"] });
    expect(r.spec.dimensions).toEqual([{ fieldId: "country" }]);
    expect(r.spec.metrics).toBe(drillable.query.metrics);
    expect(r.extraFilters).toEqual([{ kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] }]);
    // The saved document is untouched.
    expect(drillable.query.dimensions).toEqual([{ fieldId: "region" }]);
  });

  it("keeps other dimensions (tables) and clamps a stale path to the last level", () => {
    const table: DataWidget = {
      ...drillable,
      type: "table",
      query: { ...drillable.query, dimensions: [{ fieldId: "region" }, { fieldId: "date", granularity: "month" }] },
    };
    const r = effectiveSpec(table, {}, { w1: ["EMEA", "DE", "extra"] });
    expect(r.spec.dimensions).toEqual([{ fieldId: "country" }, { fieldId: "date", granularity: "month" }]);
    expect(r.extraFilters).toEqual([{ kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] }]);
  });

  it("filters date levels on date_trunc of that level (SQL)", () => {
    const dated: DataWidget = {
      ...bar,
      query: { ...bar.query, dimensions: [{ fieldId: "date", granularity: "year" }] },
      drill: { hierarchy: [{ fieldId: "date", granularity: "year" }, { fieldId: "date", granularity: "quarter" }, { fieldId: "date", granularity: "month" }] },
    };
    const r = effectiveSpec(dated, {}, { w1: ["2024-01-01T00:00:00", "2024-04-01T00:00:00"] });
    expect(r.spec.dimensions).toEqual([{ fieldId: "date", granularity: "month" }]);
    expect(r.extraFilters).toEqual([
      { kind: "in", dimension: { fieldId: "date", granularity: "year" }, values: ["2024-01-01T00:00:00"] },
      { kind: "in", dimension: { fieldId: "date", granularity: "quarter" }, values: ["2024-04-01T00:00:00"] },
    ]);
    const sql = buildQuery(r.spec, { table: "t", fields }, r.extraFilters)!;
    expect(sql).toContain("CAST(date_trunc('month', \"date\") AS DATE) AS d0");
    expect(sql).toContain("CAST(date_trunc('year', \"date\") AS DATE) IN ('2024-01-01T00:00:00')");
    expect(sql).toContain("CAST(date_trunc('quarter', \"date\") AS DATE) IN ('2024-04-01T00:00:00')");
  });

  it("a null category is filtered with IS NULL", () => {
    const r = effectiveSpec(drillable, {}, { w1: [null] });
    const sql = buildQuery(r.spec, { table: "t", fields }, r.extraFilters)!;
    expect(sql).toContain('"region" IS NULL');
  });

  it("ignores a one-level hierarchy (nothing to drill into)", () => {
    const single: DataWidget = { ...bar, drill: { hierarchy: [{ fieldId: "country" }] } };
    expect(effectiveSpec(single, {}, { w1: ["x"] }).spec).toBe(single.query);
  });

  it("combines drill filters with cross-filters from other widgets and keeps its own cross-filter out", () => {
    const filters = {
      [crossFilterKey("w2")]: xf("w2", ["Widgets"], "ds", "country"),
      [crossFilterKey("w1")]: xf("w1", ["APAC"]),
    };
    const r = effectiveSpec(drillable, filters, { w1: ["EMEA"] });
    expect(r.extraFilters).toEqual([
      { kind: "in", dimension: { fieldId: "country" }, values: ["Widgets"] },
      { kind: "in", dimension: { fieldId: "region" }, values: ["EMEA"] },
    ]);
  });

  it("exposes the current level and depth for the click handlers", () => {
    expect(currentDimension(drillable, [])).toEqual({ fieldId: "region" });
    expect(currentDimension(drillable, ["EMEA"])).toEqual({ fieldId: "country" });
    expect(currentDimension(bar, ["EMEA"])).toEqual({ fieldId: "region" });
    expect(drillDepth(drillable, ["a", "b", "c"])).toBe(1);
    expect(drillDepth(bar, ["a"])).toBe(0);
  });
});

describe("effectiveSpec: tableSort", () => {
  const table: DataWidget = {
    ...bar,
    id: "t1",
    type: "table",
    query: {
      dimensions: [{ fieldId: "region" }, { fieldId: "country" }],
      metrics: [{ fieldId: "rev", agg: "sum" }],
      filters: [],
      sort: [{ column: "m0", dir: "desc" }],
    },
  };

  it("overrides sort for a table widget without mutating the saved spec", () => {
    const override = [{ column: "d0", dir: "asc" as const }, { column: "m0", dir: "desc" as const }];
    const r = effectiveSpec(table, {}, {}, { t1: override });
    expect(r.spec.sort).toEqual(override);
    expect(table.query.sort).toEqual([{ column: "m0", dir: "desc" }]);
  });

  it("respects an explicit empty sort override [] to clear a saved sort", () => {
    const r = effectiveSpec(table, {}, {}, { t1: [] });
    expect(r.spec.sort).toEqual([]);
  });

  it("returns the saved spec untouched when no override exists or for non-table widgets", () => {
    expect(effectiveSpec(table, {}, {}, {}).spec).toBe(table.query);
    expect(effectiveSpec(bar, {}, {}, { w1: [{ column: "d0", dir: "asc" }] }).spec).toBe(bar.query);
  });
});

describe("effectiveSpec: optional metrics", () => {
  const withOpt: DataWidget = {
    ...bar,
    query: {
      dimensions: [{ fieldId: "region" }],
      metrics: [{ fieldId: "rev", agg: "sum" }, { fieldId: "rev", agg: "avg" }],
      filters: [],
      sort: [{ column: "m1", dir: "desc" }, { column: "d0", dir: "asc" }],
    },
    optionalMetrics: [
      { fieldId: "*", agg: "count" },
      { fieldId: "rev", agg: "max" },
    ],
  };

  it("returns the saved spec by reference when choice is absent or matches the chart's own metrics", () => {
    expect(effectiveSpec(withOpt, {}, {}, undefined, {}).spec).toBe(withOpt.query);
    expect(effectiveSpec(withOpt, {}, {}, undefined, { w1: ["m0", "m1"] }).spec).toBe(withOpt.query);
  });

  it("swaps spec.metrics for the chosen metrics and remaps mN sorts to their new shown positions", () => {
    const r = effectiveSpec(withOpt, {}, {}, undefined, { w1: ["o0", "m1"] });
    expect(r.spec.metrics).toEqual([
      { fieldId: "*", agg: "count" },
      { fieldId: "rev", agg: "avg" },
    ]);
    expect(r.spec.sort).toEqual([{ column: "m1", dir: "desc" }, { column: "d0", dir: "asc" }]);

    const r2 = effectiveSpec(withOpt, {}, {}, undefined, { w1: ["m1", "o1"] });
    expect(r2.spec.metrics).toEqual([
      { fieldId: "rev", agg: "avg" },
      { fieldId: "rev", agg: "max" },
    ]);
    expect(r2.spec.sort).toEqual([{ column: "m0", dir: "desc" }, { column: "d0", dir: "asc" }]);
  });

  it("drops sorts on metrics that are no longer shown, falling back to default order when none remain", () => {
    const singleSort: DataWidget = {
      ...withOpt,
      query: { ...withOpt.query, sort: [{ column: "m0", dir: "desc" }] },
    };
    const r = effectiveSpec(singleSort, {}, {}, undefined, { w1: ["o0"] });
    expect(r.spec.metrics).toEqual([{ fieldId: "*", agg: "count" }]);
    expect(r.spec.sort).toEqual([]);
  });

  it("enforces single-metric bounds for pie and scorecard", () => {
    const card: DataWidget = {
      ...bar,
      id: "sc",
      type: "scorecard",
      query: { dimensions: [], metrics: [{ fieldId: "rev", agg: "sum" }], filters: [], sort: [] },
      optionalMetrics: [{ fieldId: "*", agg: "count" }, { fieldId: "rev", agg: "avg" }],
    };
    const r = effectiveSpec(card, {}, {}, undefined, { sc: ["o0", "o1"] });
    expect(r.spec.metrics).toEqual([{ fieldId: "*", agg: "count" }]);
  });

  it("ignores stale or invalid metric keys and falls back to the saved spec when none survive", () => {
    expect(effectiveSpec(withOpt, {}, {}, undefined, { w1: ["o9", "m9"] }).spec).toBe(withOpt.query);
  });
});
