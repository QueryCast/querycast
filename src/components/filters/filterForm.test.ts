import { describe, expect, test } from "vitest";
import { createEmptyReport, createPage } from "../../document/factory";
import { parseReport, serializeReport } from "../../document/serialize";
import type { DataSource, DataWidget, Field, SavedFilter } from "../../document/types";
import {
  changeConditionField,
  changeConditionOp,
  createEmptyFilterDraft,
  draftToSavedFilter,
  filterHasBrokenField,
  filterToDraft,
  filterUsage,
  firstValidationMessage,
  formatFilterUsage,
  operatorsForType,
  rowLevelFields,
  validateFilterDraft,
  validateRegexPattern,
} from "./filterForm";

const fields: Field[] = [
  { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
  { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  { id: "ordered", sourceName: "Ordered", name: "Ordered", type: "date", role: "dimension" },
  { id: "returned", sourceName: "Returned", name: "Returned", type: "boolean", role: "dimension" },
  { id: "margin", sourceName: "", name: "Margin", type: "number", role: "metric", formula: "[revenue] * 0.2" },
  { id: "total_rev", sourceName: "", name: "Total Rev", type: "number", role: "metric", formula: "sum([revenue])" },
];

const ds: DataSource = {
  id: "ds1",
  kind: "csv",
  name: "Sales",
  fileName: "sales.csv",
  fields,
};

function makeWidget(id: string, type: DataWidget["type"], filterIds?: string[]): DataWidget {
  return {
    id,
    type,
    dataSourceId: "ds1",
    layout: { x: 0, y: 0, w: 12, h: 8 },
    query: { dimensions: [], metrics: [], filters: [], sort: [] },
    style: {},
    ...(filterIds ? { filterIds } : {}),
  };
}

describe("filterForm", () => {
  test("rowLevelFields excludes aggregated calculated fields but keeps row-level calculated fields", () => {
    expect(rowLevelFields(fields).map((f) => f.id)).toEqual([
      "region",
      "revenue",
      "ordered",
      "returned",
      "margin",
    ]);
  });

  test("operatorsForType returns only the operators allowed for each field type", () => {
    expect(operatorsForType("text").map((o) => o.op)).toEqual([
      "equals",
      "contains",
      "startsWith",
      "regex",
      "isNull",
    ]);
    expect(operatorsForType("number").map((o) => o.op)).toEqual([
      "equals",
      "gt",
      "gte",
      "lt",
      "lte",
      "between",
      "isNull",
    ]);
    expect(operatorsForType("date").map((o) => o.op)).toEqual([
      "equals",
      "gt",
      "gte",
      "lt",
      "lte",
      "between",
      "isNull",
    ]);
    expect(operatorsForType("boolean").map((o) => o.op)).toEqual(["equals", "isNull"]);
  });

  test("validateRegexPattern flags invalid patterns and accepts valid ones", () => {
    expect(validateRegexPattern("^North|South$")).toBeNull();
    expect(validateRegexPattern("[unclosed")).toMatch(/Invalid regular expression/);
  });

  test("validateFilterDraft enforces name, duplicate name, regex, bounds, and missing field rules", () => {
    const existing: SavedFilter = {
      id: "f1",
      name: "Not North",
      dataSourceId: "ds1",
      mode: "exclude",
      match: "all",
      conditions: [{ fieldId: "region", op: "equals", values: ["North"] }],
    };

    const empty = createEmptyFilterDraft("ds1", fields);
    const vEmpty = validateFilterDraft(empty, { dataSources: [ds], existingFilters: [existing] });
    expect(vEmpty.valid).toBe(false);
    expect(vEmpty.nameError).toBe("Enter a filter name");
    expect(vEmpty.rows[0]?.valueError).toBe("Choose at least one value");

    const dup = { ...empty, name: "  not north  ", conditions: [{ ...empty.conditions[0]!, values: ["South"] }] };
    const vDup = validateFilterDraft(dup, { dataSources: [ds], existingFilters: [existing] });
    expect(vDup.valid).toBe(false);
    expect(vDup.nameError).toMatch(/already exists/);
    expect(vDup.nameErrorImmediate).toBe(true);

    const vSelf = validateFilterDraft(dup, { dataSources: [ds], existingFilters: [existing], editingId: "f1" });
    expect(vSelf.valid).toBe(true);

    const badRegex = {
      ...dup,
      name: "Regex filter",
      conditions: [{ key: "c0", fieldId: "region", op: "regex" as const, values: [], value: "(unclosed", to: "" }],
    };
    const vRegex = validateFilterDraft(badRegex, { dataSources: [ds], existingFilters: [] });
    expect(vRegex.valid).toBe(false);
    expect(vRegex.rows[0]?.valueError).toMatch(/Invalid regular expression/);
    expect(vRegex.rows[0]?.immediate).toBe(true);

    const badNumBetween = {
      ...dup,
      name: "Bad num",
      conditions: [{ key: "c0", fieldId: "revenue", op: "between" as const, values: [], value: "100", to: "50" }],
    };
    expect(validateFilterDraft(badNumBetween, { dataSources: [ds], existingFilters: [] }).valid).toBe(false);

    const badDateBetween = {
      ...dup,
      name: "Bad date",
      conditions: [{ key: "c0", fieldId: "ordered", op: "between" as const, values: [], value: "2024-12-01", to: "2024-01-01" }],
    };
    expect(validateFilterDraft(badDateBetween, { dataSources: [ds], existingFilters: [] }).valid).toBe(false);

    const deletedField = {
      ...dup,
      name: "Broken",
      conditions: [{ key: "c0", fieldId: "gone", op: "equals" as const, values: ["x"], value: "", to: "" }],
    };
    const vBroken = validateFilterDraft(deletedField, { dataSources: [ds], existingFilters: [] });
    expect(vBroken.valid).toBe(false);
    expect(vBroken.rows[0]?.fieldError).toBe("Field no longer exists");
    expect(vBroken.rows[0]?.immediate).toBe(true);
    expect(firstValidationMessage(vBroken)).toBe("Field no longer exists");

    const aggField = {
      ...dup,
      name: "Agg",
      conditions: [{ key: "c0", fieldId: "total_rev", op: "gt" as const, values: [], value: "10", to: "" }],
    };
    const vAgg = validateFilterDraft(aggField, { dataSources: [ds], existingFilters: [] });
    expect(vAgg.valid).toBe(false);
    expect(vAgg.rows[0]?.fieldError).toMatch(/Aggregated/);
  });

  test("draftToSavedFilter round-trips through filterToDraft and passes serialize/parseReport for all field types", () => {
    const draft = {
      name: "  All types  ",
      dataSourceId: "ds1",
      mode: "exclude" as const,
      match: "any" as const,
      conditions: [
        { key: "c0", fieldId: "region", op: "equals" as const, values: ["North", null], value: "", to: "" },
        { key: "c1", fieldId: "region", op: "contains" as const, values: [], value: "eu", to: "" },
        { key: "c2", fieldId: "region", op: "startsWith" as const, values: [], value: "AP", to: "" },
        { key: "c3", fieldId: "region", op: "regex" as const, values: [], value: "^(N|S)", to: "" },
        { key: "c4", fieldId: "region", op: "isNull" as const, values: [], value: "", to: "" },
        { key: "c5", fieldId: "revenue", op: "equals" as const, values: [], value: "42.5", to: "" },
        { key: "c6", fieldId: "revenue", op: "gte" as const, values: [], value: "10", to: "" },
        { key: "c7", fieldId: "revenue", op: "between" as const, values: [], value: "10", to: "200" },
        { key: "c8", fieldId: "ordered", op: "equals" as const, values: [], value: "2024-06-15", to: "" },
        { key: "c9", fieldId: "ordered", op: "gt" as const, values: [], value: "2024-01-01", to: "" },
        { key: "c10", fieldId: "ordered", op: "between" as const, values: [], value: "2024-01-01", to: "2024-12-31" },
        { key: "c11", fieldId: "returned", op: "equals" as const, values: [false], value: "", to: "" },
      ],
    };

    const validation = validateFilterDraft(draft, { dataSources: [ds], existingFilters: [] });
    expect(validation.valid).toBe(true);

    const saved = draftToSavedFilter(draft, fields, "flt_all");
    expect(saved.name).toBe("All types");
    expect(saved.conditions[5]).toEqual({ fieldId: "revenue", op: "equals", values: [42.5] });
    expect(saved.conditions[7]).toEqual({ fieldId: "revenue", op: "between", value: 10, to: 200 });
    expect(saved.conditions[10]).toEqual({ fieldId: "ordered", op: "between", value: "2024-01-01", to: "2024-12-31" });
    expect(saved.conditions[11]).toEqual({ fieldId: "returned", op: "equals", values: [false] });

    const report = createEmptyReport();
    report.dataSources = [ds];
    report.filters = [saved];
    const parsed = parseReport(serializeReport(report));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("expected valid report");
    expect(parsed.report.filters).toStrictEqual([saved]);

    const backToDraft = filterToDraft(saved, fields);
    expect(draftToSavedFilter(backToDraft, fields, "flt_all")).toStrictEqual(saved);
  });

  test("changeConditionField and changeConditionOp preserve compatible state and reset incompatible state", () => {
    const textField = fields[0]!;
    const numField = fields[1]!;
    const boolField = fields[3]!;

    const row = { key: "c0", fieldId: "region", op: "contains" as const, values: [], value: "nor", to: "" };
    const switchedToRegex = changeConditionOp(row, "regex", "text");
    expect(switchedToRegex.value).toBe("nor");

    const switchedToEquals = changeConditionOp(switchedToRegex, "equals", "text");
    expect(switchedToEquals.value).toBe("");
    expect(switchedToEquals.values).toEqual([]);

    const switchedToNumber = changeConditionField(switchedToRegex, numField, textField);
    expect(switchedToNumber).toMatchObject({ fieldId: "revenue", op: "equals", value: "", to: "" });

    const numGt = { key: "c0", fieldId: "revenue", op: "gt" as const, values: [], value: "100", to: "" };
    const numBetween = changeConditionOp(numGt, "between", "number");
    expect(numBetween.value).toBe("100");
    expect(numBetween.to).toBe("");

    const switchedToBool = changeConditionField(numBetween, boolField, numField);
    expect(switchedToBool).toMatchObject({ fieldId: "returned", op: "equals", values: [true] });
  });

  test("filterUsage and formatFilterUsage count and format attachments across report, pages, charts and controls", () => {
    const report = createEmptyReport();
    report.filterIds = ["f1"];
    report.pages[0]!.filterIds = ["f1"];
    report.pages[0]!.widgets = [
      makeWidget("w1", "bar", ["f1"]),
      makeWidget("w2", "table", ["f1"]),
      makeWidget("w3", "dropdown", ["f1"]),
    ];
    report.pages.push({
      ...createPage("Page 2"),
      widgets: [makeWidget("w4", "line", ["f1"])],
    });

    const u1 = filterUsage(report, "f1");
    expect(u1).toEqual({ report: true, pages: 1, charts: 3, controls: 1, total: 6 });
    expect(formatFilterUsage(u1)).toBe("3 charts, 1 control, 1 page, report");

    expect(formatFilterUsage({ report: false, pages: 1, charts: 3, controls: 0, total: 4 })).toBe("3 charts, 1 page");
    expect(formatFilterUsage({ report: true, pages: 0, charts: 0, controls: 0, total: 1 })).toBe("Report");
    expect(formatFilterUsage({ report: false, pages: 0, charts: 0, controls: 0, total: 0 })).toBe("Unused");
  });

  test("filterHasBrokenField detects missing or aggregated fields", () => {
    const okFilter: SavedFilter = {
      id: "f1",
      name: "OK",
      dataSourceId: "ds1",
      mode: "include",
      match: "all",
      conditions: [{ fieldId: "region", op: "equals", values: ["North"] }],
    };
    expect(filterHasBrokenField(okFilter, [ds])).toBe(false);
    expect(filterHasBrokenField({ ...okFilter, conditions: [{ fieldId: "deleted", op: "isNull" }] }, [ds])).toBe(true);
    expect(filterHasBrokenField({ ...okFilter, conditions: [{ fieldId: "total_rev", op: "gt", value: 1 }] }, [ds])).toBe(true);
  });
});
