import { assert, describe, expect, it } from "vitest";
import type { DataWidget, Report, SavedFilter } from "../document/types";
import { createEmptyReport, createPage } from "../document/factory";
import { DEFAULT_CALENDAR } from "./calendar";
import { buildControlOptionsQuery, buildOptionsSearchQuery, controlSavedFilterError } from "./options";
import { appliedFilters, savedFilterPredicate, savedFilterPredicates } from "./savedFilters";
import type { SqlSource } from "./sql";
import { planWidget } from "./widgetData";

const makeFilter = (id: string, dataSourceId = "ds1", overrides: Partial<SavedFilter> = {}): SavedFilter => ({
  id,
  name: `Filter ${id}`,
  dataSourceId,
  mode: "include",
  match: "all",
  conditions: [{ fieldId: "region", op: "equals", values: ["North"] }],
  ...overrides,
});

const makeWidget = (id: string, dataSourceId = "ds1", filterIds?: string[]): DataWidget => ({
  id,
  type: "bar",
  dataSourceId,
  layout: { x: 0, y: 0, w: 6, h: 4 },
  query: {
    dimensions: [{ fieldId: "region" }],
    metrics: [{ fieldId: "revenue", agg: "sum" }],
    filters: [],
    sort: [],
  },
  style: {},
  ...(filterIds ? { filterIds } : {}),
});

describe("appliedFilters", () => {
  it("returns an empty array when the report has no saved filters or attachments", () => {
    const report = createEmptyReport();
    const widget = makeWidget("w1");
    expect(appliedFilters(report, report.pages[0]!.id, widget)).toEqual([]);
    expect(savedFilterPredicates([])).toEqual([]);
  });

  it("applies report, then page, then widget filters in canonical id order within each level", () => {
    const fRepB = makeFilter("f_rep_b");
    const fRepA = makeFilter("f_rep_a");
    const fPageB = makeFilter("f_page_b");
    const fPageA = makeFilter("f_page_a");
    const fWidB = makeFilter("f_wid_b");
    const fWidA = makeFilter("f_wid_a");
    const page1 = { ...createPage("P1"), id: "p1", filterIds: ["f_page_b", "f_page_a"] };
    const page2 = { ...createPage("P2"), id: "p2" };
    const widget = makeWidget("w1", "ds1", ["f_wid_b", "f_wid_a"]);
    const report: Report = {
      ...createEmptyReport(),
      pages: [page1, page2],
      filters: [fRepB, fRepA, fPageB, fPageA, fWidB, fWidA],
      filterIds: ["f_rep_b", "f_rep_a"],
    };

    expect(appliedFilters(report, "p1", widget).map((f) => f.id)).toEqual([
      "f_rep_a",
      "f_rep_b",
      "f_page_a",
      "f_page_b",
      "f_wid_a",
      "f_wid_b",
    ]);

    // Same set attached in reverse order produces the exact same order.
    const reordered: Report = {
      ...report,
      filterIds: ["f_rep_a", "f_rep_b"],
      pages: [{ ...page1, filterIds: ["f_page_a", "f_page_b"] }, page2],
    };
    const reorderedWidget = makeWidget("w1", "ds1", ["f_wid_a", "f_wid_b"]);
    expect(appliedFilters(reordered, "p1", reorderedWidget).map((f) => f.id)).toEqual([
      "f_rep_a",
      "f_rep_b",
      "f_page_a",
      "f_page_b",
      "f_wid_a",
      "f_wid_b",
    ]);

    // On page 2, page 1's filters do not apply.
    expect(appliedFilters(report, "p2", widget).map((f) => f.id)).toEqual([
      "f_rep_a",
      "f_rep_b",
      "f_wid_a",
      "f_wid_b",
    ]);
  });

  it("de-duplicates filters attached at multiple levels, keeping the earliest level", () => {
    const f1 = makeFilter("f1");
    const f2 = makeFilter("f2");
    const f3 = makeFilter("f3");
    const page = { ...createPage("P1"), id: "p1", filterIds: ["f2", "f1"] };
    const widget = makeWidget("w1", "ds1", ["f3", "f2", "f1"]);
    const report: Report = {
      ...createEmptyReport(),
      pages: [page],
      filters: [f1, f2, f3],
      filterIds: ["f1"],
    };

    expect(appliedFilters(report, "p1", widget).map((f) => f.id)).toEqual(["f1", "f2", "f3"]);
  });

  it("filters strictly by the widget's dataSourceId and skips unknown filter ids", () => {
    const fDs1 = makeFilter("f1", "ds1");
    const fDs2 = makeFilter("f2", "ds2");
    const page = { ...createPage("P1"), id: "p1", filterIds: ["f1", "f2", "missing"] };
    const report: Report = {
      ...createEmptyReport(),
      pages: [page],
      filters: [fDs1, fDs2],
      filterIds: ["f2"],
    };

    expect(appliedFilters(report, "p1", makeWidget("w1", "ds1")).map((f) => f.id)).toEqual(["f1"]);
    expect(appliedFilters(report, "p1", makeWidget("w2", "ds2")).map((f) => f.id)).toEqual(["f2"]);
  });

  it("handles null/undefined pageId by applying report and widget filters only", () => {
    const fRep = makeFilter("f_rep");
    const fPage = makeFilter("f_page");
    const fWid = makeFilter("f_wid");
    const page = { ...createPage("P1"), id: "p1", filterIds: ["f_page"] };
    const report: Report = {
      ...createEmptyReport(),
      pages: [page],
      filters: [fRep, fPage, fWid],
      filterIds: ["f_rep"],
    };

    expect(appliedFilters(report, null, makeWidget("w1", "ds1", ["f_wid"])).map((f) => f.id)).toEqual(["f_rep", "f_wid"]);
    expect(appliedFilters(report, undefined, makeWidget("w1", "ds1", ["f_wid"])).map((f) => f.id)).toEqual(["f_rep", "f_wid"]);
  });
});

describe("planWidget with saved filters", () => {
  const source: SqlSource = {
    table: "ds_sales",
    fields: [
      { id: "ordered", sourceName: "Ordered", name: "Ordered", type: "date", role: "dimension" },
      { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
      { id: "city", sourceName: "City", name: "City", type: "text", role: "dimension" },
      { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
    ],
  };

  const excludeNorth = savedFilterPredicate(
    makeFilter("f_no_north", "ds1", {
      name: "Not North",
      mode: "exclude",
      conditions: [{ fieldId: "region", op: "equals", values: ["North"] }],
    }),
  );

  const expectedSqlFrag = `NOT COALESCE(("region" IN ('North')), FALSE)`;

  it("includes saved filters in table main, totals, rowCount and comparison queries without shifting them", () => {
    const dateSaved = savedFilterPredicate(
      makeFilter("f_after_2023", "ds1", {
        name: "Since 2023",
        mode: "include",
        conditions: [{ fieldId: "ordered", op: "gte", value: "2023-01-01" }],
      }),
    );
    const table: DataWidget = {
      id: "t1",
      type: "table",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 12, h: 6 },
      query: {
        dimensions: [{ fieldId: "region" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [],
      },
      style: { showTotals: true, pageSize: 25 },
      dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" },
      comparison: "previousPeriod",
    };

    const plan = planWidget({
      widget: table,
      source,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      savedFilters: [excludeNorth, dateSaved],
    });
    assert(plan.kind === "ready");
    expect(plan.comparisonStatus.state).toBe("on");
    // Both current and previous CTEs in main and totals get the unshifted saved filters.
    expect(plan.queries.main.split(expectedSqlFrag).length - 1).toBe(2);
    expect(plan.queries.main.split(`COALESCE(("ordered" >= TIMESTAMP '2023-01-01'), FALSE)`).length - 1).toBe(2);
    expect(plan.queries.totals?.split(expectedSqlFrag).length).toBe(3);
    expect(plan.queries.rowCount).toContain(expectedSqlFrag);
  });

  it("includes saved filters in breakdown comparison and ranking queries", () => {
    const bar: DataWidget = {
      id: "b1",
      type: "bar",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 12, h: 6 },
      query: {
        dimensions: [{ fieldId: "region" }, { fieldId: "city" }],
        metrics: [{ fieldId: "revenue", agg: "sum" }],
        filters: [],
        sort: [],
      },
      style: {},
      dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" },
      comparison: "previousPeriod",
    };
    const plan = planWidget({
      widget: bar,
      source,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      savedFilters: [excludeNorth],
    });
    assert(plan.kind === "ready");
    expect(plan.queries.main).toContain(expectedSqlFrag);
    // Comparison breakdown query has both `bd_g` (previous period) and `bd_rg` (current ranking), both with the saved filter.
    expect(plan.queries.comparison?.split(expectedSqlFrag).length).toBe(3);
  });

  it("includes saved filters in scorecard sparkline, sparklineComparison, and anchor queries", () => {
    const card: DataWidget = {
      id: "s1",
      type: "scorecard",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 6, h: 4 },
      query: { dimensions: [], metrics: [{ fieldId: "revenue", agg: "sum" }], filters: [], sort: [] },
      style: { showSparkline: true },
      dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" },
      comparison: "previousPeriod",
    };
    const plan = planWidget({
      widget: card,
      source,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      savedFilters: [excludeNorth],
    });
    assert(plan.kind === "ready");
    expect(plan.queries.main).toContain(expectedSqlFrag);
    expect(plan.queries.comparison).toContain(expectedSqlFrag);
    expect(plan.queries.sparkline).toContain(expectedSqlFrag);
    expect(plan.queries.sparklineComparison).toContain(expectedSqlFrag);

    const allTime = planWidget({
      widget: { ...card, dateRange: undefined, comparison: undefined },
      source,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      savedFilters: [excludeNorth],
    });
    assert(allTime.kind === "anchor");
    expect(allTime.anchorQuery).toContain(expectedSqlFrag);
  });

  it("includes saved filters in control option lists, search queries, slider bounds and date bounds", () => {
    const dropdown: DataWidget = {
      id: "c1",
      type: "dropdown",
      dataSourceId: "ds1",
      layout: { x: 0, y: 0, w: 6, h: 2 },
      query: { dimensions: [{ fieldId: "city" }], metrics: [], filters: [], sort: [] },
      style: {},
      cascadeOptions: false,
    };
    const dropPlan = planWidget({
      widget: dropdown,
      source,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      savedFilters: [excludeNorth],
    });
    assert(dropPlan.kind === "options");
    expect(dropPlan.sql).toContain(expectedSqlFrag);

    const searchSql = buildControlOptionsQuery(dropdown, source, {}, "yo", [excludeNorth]);
    expect(searchSql).toContain(expectedSqlFrag);
    expect(buildOptionsSearchQuery({ fieldId: "city" }, source, "yo", 500, [excludeNorth])).toContain(expectedSqlFrag);

    const slider: DataWidget = {
      ...dropdown,
      id: "c2",
      type: "slider",
      query: { dimensions: [{ fieldId: "revenue" }], metrics: [], filters: [], sort: [] },
    };
    const sliderPlan = planWidget({
      widget: slider,
      source,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      savedFilters: [excludeNorth],
    });
    assert(sliderPlan.kind === "options");
    expect(sliderPlan.sql).toContain(expectedSqlFrag);

    const dateCtrl: DataWidget = {
      ...dropdown,
      id: "c3",
      type: "daterange",
      query: { dimensions: [{ fieldId: "ordered" }], metrics: [], filters: [], sort: [] },
    };
    const datePlan = planWidget({
      widget: dateCtrl,
      source,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      savedFilters: [excludeNorth],
    });
    assert(datePlan.kind === "options");
    expect(datePlan.sql).toContain(expectedSqlFrag);
  });

  it("returns an in-place build error when a saved filter references a deleted field", () => {
    const broken = savedFilterPredicate(
      makeFilter("f_broken", "ds1", {
        name: "Not refunds",
        conditions: [{ fieldId: "deleted_field", op: "equals", values: ["refund"] }],
      }),
    );
    const plan = planWidget({
      widget: makeWidget("w1"),
      source,
      calendar: DEFAULT_CALENDAR,
      interaction: { filters: {}, drill: {} },
      savedFilters: [broken],
    });
    expect(plan).toEqual({
      kind: "error",
      message: "Filter “Not refunds” uses a field that no longer exists",
    });

    // Control saved-filter planning surfaces the exact same error message (instead of spinning).
    expect(controlSavedFilterError(source, [broken])).toBe(
      "Filter “Not refunds” uses a field that no longer exists",
    );
    expect(
      controlSavedFilterError(source, [
        savedFilterPredicate(makeFilter("f_ok", "ds1", { conditions: [{ fieldId: "region", op: "equals", values: ["North"] }] })),
      ]),
    ).toBeNull();
  });
});
