import { describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { DataSource, DataWidget, FilterClause, FilterState } from "../document/types";
import { checkboxClause, inputClause, sliderClause } from "../query/controlClauses";
import { runWidgetQuery } from "./widgetResults";

const source: DataSource = {
  id: "customers",
  name: "Customers",
  kind: "csv",
  fileName: "customers.csv",
  fields: [
    { id: "customer", sourceName: "Customer", name: "Customer", type: "text", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
    { id: "vip", sourceName: "VIP", name: "VIP", type: "boolean", role: "dimension" },
  ],
};

const rows = [
  { Customer: "Acme Corp", Revenue: 120, VIP: "true" },
  { Customer: "acme labs", Revenue: 40, VIP: "false" },
  { Customer: "Globex", Revenue: 75, VIP: "true" },
  { Customer: "50% Off Store", Revenue: 10, VIP: "false" },
  { Customer: "500 Off Outlet", Revenue: 20, VIP: "false" },
  { Customer: "Snake_Case Ltd", Revenue: 30, VIP: "false" },
  { Customer: "SnakeXCase Ltd", Revenue: 35, VIP: null },
];

const table: DataWidget = {
  id: "customer-table",
  type: "table",
  dataSourceId: source.id,
  layout: { x: 0, y: 2, w: 12, h: 6 },
  query: {
    dimensions: [{ fieldId: "customer" }],
    metrics: [{ fieldId: "revenue", agg: "sum" }],
    filters: [],
    sort: [{ column: "d0", dir: "asc" }],
  },
  style: {},
};

function control(id: string, type: DataWidget["type"], fieldId: string, extra: Partial<DataWidget> = {}): DataWidget {
  return {
    id,
    type,
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 6, h: 2 },
    query: { dimensions: [{ fieldId }], metrics: [], filters: [], sort: [] },
    style: {},
    ...extra,
  };
}

const search = control("customer-search", "input", "customer");
const slider = control("revenue-slider", "slider", "revenue");
const vip = control("vip-checkbox", "checkbox", "vip");

function reportWith(...widgets: DataWidget[]) {
  return { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets }] };
}

function controlFilter(widget: DataWidget, clause: FilterClause | null): FilterState {
  return clause ? { [widget.id]: { dataSourceId: widget.dataSourceId, sourceWidgetId: widget.id, clause } } : {};
}

async function customersShown(filters: FilterState, widgets: DataWidget[] = [], interaction: { opened?: boolean } = {}) {
  const result = await runWidgetQuery({ report: reportWith(table, ...widgets), widgetId: table.id, interaction: { filters, drill: {}, ...interaction }, rows });
  return "main" in result ? result.main.rows.map((row) => row[0]) : [];
}

const ALL = rows.map((r) => r.Customer).sort();

describe("input box control", () => {
  it("shows rows whose field contains the typed text in any case", async () => {
    expect(await customersShown(controlFilter(search, inputClause(search, "ACME")), [search])).toEqual(["Acme Corp", "acme labs"]);
  });

  it("matches % and _ literally instead of as wildcards", async () => {
    expect(await customersShown(controlFilter(search, inputClause(search, "50%")), [search])).toEqual(["50% Off Store"]);
    expect(await customersShown(controlFilter(search, inputClause(search, "snake_case")), [search])).toEqual(["Snake_Case Ltd"]);
  });

  it("treats quotes and backslashes as plain text", async () => {
    expect(await customersShown(controlFilter(search, inputClause(search, "it's \\ done")), [search])).toEqual([]);
  });

  it("clears the filter when the box is empty", () => {
    expect(inputClause(search, "")).toBeNull();
    expect(inputClause(search, "   ")).toBeNull();
  });

  it("leaves every row when nothing is typed", async () => {
    expect(await customersShown(controlFilter(search, inputClause(search, "")), [search])).toEqual(ALL);
  });
});

describe("numeric slider control", () => {
  it("reads its bounds from the data's min and max", async () => {
    const result = await runWidgetQuery({ report: reportWith(table, slider), widgetId: slider.id, interaction: { filters: {}, drill: {} }, rows });
    expect("options" in result && result.options.rows[0]).toEqual([10, 120]);
  });

  it("shows rows inside the chosen range, ends included", async () => {
    const clause = sliderClause(slider, { min: 10, max: 120 }, { from: 30, to: 75 });
    expect(await customersShown(controlFilter(slider, clause), [slider])).toEqual(["Globex", "SnakeXCase Ltd", "Snake_Case Ltd", "acme labs"]);
  });

  it("includes values sitting exactly on the bounds", async () => {
    const clause = sliderClause(slider, { min: 10, max: 120 }, { from: 10, to: 20 });
    expect(await customersShown(controlFilter(slider, clause), [slider])).toEqual(["50% Off Store", "500 Off Outlet"]);
  });

  it("removes the filter when both thumbs sit on the bounds", () => {
    expect(sliderClause(slider, { min: 10, max: 120 }, { from: 10, to: 120 })).toBeNull();
    expect(sliderClause(slider, { min: 10, max: 120 }, { from: 0, to: 500 })).toBeNull();
  });

  it("keeps the thumbs inside the bounds and in order", () => {
    expect(sliderClause(slider, { min: 10, max: 120 }, { from: 0, to: 50 })).toMatchObject({ kind: "range", to: 50 });
    expect(sliderClause(slider, { min: 10, max: 120 }, { from: 90, to: 40 })).toMatchObject({ from: 40, to: 90 });
  });
});

describe("checkbox control", () => {
  it("shows only true rows when checked", async () => {
    expect(await customersShown(controlFilter(vip, checkboxClause(vip, true)), [vip])).toEqual(["Acme Corp", "Globex"]);
  });

  it("shows every row, blanks included, when unchecked", async () => {
    expect(checkboxClause(vip, false)).toBeNull();
    expect(await customersShown(controlFilter(vip, checkboxClause(vip, false)), [vip])).toEqual(ALL);
  });
});

describe("saved defaults", () => {
  it("a freshly opened report starts each control at its saved default", async () => {
    const withDefault = control("customer-search", "input", "customer", { defaultFilter: inputClause(search, "acme")! });
    expect(await customersShown({}, [withDefault], { opened: true })).toEqual(["Acme Corp", "acme labs"]);

    const slid = control("revenue-slider", "slider", "revenue", { defaultFilter: sliderClause(slider, { min: 10, max: 120 }, { from: 70, to: 120 })! });
    expect(await customersShown({}, [slid], { opened: true })).toEqual(["Acme Corp", "Globex"]);

    const checked = control("vip-checkbox", "checkbox", "vip", { defaultFilter: checkboxClause(vip, true)! });
    expect(await customersShown({}, [checked], { opened: true })).toEqual(["Acme Corp", "Globex"]);
  });
});
