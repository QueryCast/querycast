import { describe, expect, it } from "vitest";
import type { DataSource, Field, Parameter } from "../document/types";
import { validateParameterDraft, emptyParameterDraft, parameterToDraft } from "../components/datasource/ParametersSection";
import { buildHeatmapQuery } from "./heatmapQuery";
import {
  fieldsReferencingParameter,
  formatParameterValue,
  isParameterValueAllowed,
  matchesParameterType,
  MAX_PARAMETER_LIST_VALUES,
  parameterBindings,
  resolveParameterValue,
} from "./parameters";
import { buildQuery } from "./sql";

const discountParam: Parameter = {
  id: "p_discount",
  name: "Discount",
  type: "number",
  defaultValue: 0,
  allowed: { kind: "range", min: 0, max: 1, step: 0.1 },
};

const regionParam: Parameter = {
  id: "p_region",
  name: "Focus Region",
  type: "text",
  defaultValue: "EMEA",
  allowed: { kind: "list", values: ["EMEA", "APAC", "Americas"] },
};

const includeTaxParam: Parameter = {
  id: "p_tax",
  name: "Include Tax",
  type: "boolean",
  defaultValue: false,
};

describe("parameter value and type rules", () => {
  it("checks physical types and rejects null / non-finite numbers", () => {
    expect(matchesParameterType(42, "number")).toBe(true);
    expect(matchesParameterType(NaN, "number")).toBe(false);
    expect(matchesParameterType(Infinity, "number")).toBe(false);
    expect(matchesParameterType("42", "number")).toBe(false);
    expect(matchesParameterType(null, "number")).toBe(false);

    expect(matchesParameterType("hi", "text")).toBe(true);
    expect(matchesParameterType("", "text")).toBe(true);
    expect(matchesParameterType(null, "text")).toBe(false);

    expect(matchesParameterType(true, "boolean")).toBe(true);
    expect(matchesParameterType(false, "boolean")).toBe(true);
    expect(matchesParameterType("true", "boolean")).toBe(false);
  });

  it("validates allowed constraints (any, list, range)", () => {
    expect(isParameterValueAllowed(discountParam, 0)).toBe(true);
    expect(isParameterValueAllowed(discountParam, 0.5)).toBe(true);
    expect(isParameterValueAllowed(discountParam, 1)).toBe(true);
    expect(isParameterValueAllowed(discountParam, -0.1)).toBe(false);
    expect(isParameterValueAllowed(discountParam, 1.1)).toBe(false);
    expect(isParameterValueAllowed(discountParam, "0.5")).toBe(false);

    expect(isParameterValueAllowed(regionParam, "APAC")).toBe(true);
    expect(isParameterValueAllowed(regionParam, "LATAM")).toBe(false);
    expect(isParameterValueAllowed(regionParam, 1)).toBe(false);

    expect(isParameterValueAllowed(includeTaxParam, true)).toBe(true);
    expect(isParameterValueAllowed(includeTaxParam, false)).toBe(true);
    expect(isParameterValueAllowed(includeTaxParam, null)).toBe(false);
  });

  it("resolves current values over defaults and ignores disallowed or mismatched overrides", () => {
    expect(resolveParameterValue(discountParam, undefined)).toBe(0);
    expect(resolveParameterValue(discountParam, { p_discount: 0.25 })).toBe(0.25);
    expect(resolveParameterValue(discountParam, { p_discount: 5 })).toBe(0);
    expect(resolveParameterValue(discountParam, { p_discount: "bad" })).toBe(0);
    expect(resolveParameterValue(discountParam, { p_discount: null })).toBe(0);

    expect(resolveParameterValue(regionParam, { p_region: "APAC" })).toBe("APAC");
    expect(resolveParameterValue(regionParam, { p_region: "Unknown" })).toBe("EMEA");
  });

  it("builds SqlSource parameter bindings from a data source", () => {
    const ds: Pick<DataSource, "parameters"> = { parameters: [discountParam, regionParam, includeTaxParam] };
    expect(parameterBindings(ds, { p_discount: 0.2, p_region: "Invalid", p_tax: true })).toEqual([
      { id: "p_discount", name: "Discount", type: "number", value: 0.2 },
      { id: "p_region", name: "Focus Region", type: "text", value: "EMEA" },
      { id: "p_tax", name: "Include Tax", type: "boolean", value: true },
    ]);
    expect(parameterBindings(undefined)).toEqual([]);
    expect(formatParameterValue(-0, "number")).toBe("0");
    expect(formatParameterValue(true, "boolean")).toBe("True");
  });
});

describe("fieldsReferencingParameter (in-use rule)", () => {
  const fields: Field[] = [
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
    { id: "net_rev", sourceName: "", name: "Net Revenue", type: "number", role: "metric", formula: "[revenue] * (1 - [@p_discount])" },
    { id: "label", sourceName: "", name: "Label", type: "text", role: "dimension", formula: '"literal [@p_discount]"' },
    { id: "agg_net", sourceName: "", name: "Agg Net", type: "number", role: "metric", formula: "sum([revenue]) * (1 - [@p_discount])" },
  ];

  it("finds calculated fields referencing a parameter and ignores string literals", () => {
    expect(fieldsReferencingParameter(fields, "p_discount").map((f) => f.name)).toEqual(["Net Revenue", "Agg Net"]);
    expect(fieldsReferencingParameter(fields, "p_region")).toEqual([]);
  });
});

describe("SQL builders thread parameter bindings", () => {
  const fields: Field[] = [
    { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
    { id: "cat", sourceName: "Category", name: "Category", type: "text", role: "dimension" },
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
    { id: "net", sourceName: "", name: "Net", type: "number", role: "metric", formula: "[revenue] * (1 - [@p_discount])" },
  ];

  it("compiles calculated fields with current parameter values in buildQuery and buildHeatmapQuery", () => {
    const bindings0 = parameterBindings({ parameters: [discountParam] }, { p_discount: 0 });
    const bindings20 = parameterBindings({ parameters: [discountParam] }, { p_discount: 0.2 });

    const sql0 = buildQuery(
      { dimensions: [], metrics: [{ fieldId: "net", agg: "sum" }], filters: [], sort: [] },
      { table: "ds_1", fields, parameters: bindings0 },
    );
    const sql20 = buildQuery(
      { dimensions: [], metrics: [{ fieldId: "net", agg: "sum" }], filters: [], sort: [] },
      { table: "ds_1", fields, parameters: bindings20 },
    );
    expect(sql0).toContain("CAST(0 AS DOUBLE)");
    expect(sql20).toContain("CAST(0.2 AS DOUBLE)");
    expect(sql0).not.toBe(sql20);

    const hmSql = buildHeatmapQuery(
      { dimensions: [{ fieldId: "region" }, { fieldId: "cat" }], metrics: [{ fieldId: "net", agg: "avg" }], filters: [], sort: [] },
      { table: "ds_1", fields, parameters: bindings20 },
    );
    expect(hmSql).toContain("CAST(0.2 AS DOUBLE)");
  });
});

describe("validateParameterDraft", () => {
  it("validates range, list, duplicates, and default bounds", () => {
    const existing = [discountParam];

    expect(validateParameterDraft({ ...emptyParameterDraft(), name: "  discount " }, existing, null)).toMatchObject({ ok: false });
    expect(validateParameterDraft({ ...parameterToDraft(discountParam), name: "Discount" }, existing, discountParam.id)).toMatchObject({ ok: true });

    expect(
      validateParameterDraft(
        { ...emptyParameterDraft(), name: "Rate", allowedKind: "range", minText: "0", maxText: "1", stepText: "0.1", defaultText: "2" },
        [],
        null,
      ),
    ).toMatchObject({ ok: false });

    expect(
      validateParameterDraft(
        { ...emptyParameterDraft(), name: "Rate", allowedKind: "range", minText: "5", maxText: "5", defaultText: "5" },
        [],
        null,
      ),
    ).toMatchObject({ ok: false });
    expect(
      validateParameterDraft(
        { ...emptyParameterDraft(), name: "Rate", allowedKind: "range", minText: "0", maxText: "10", stepText: "0", defaultText: "5" },
        [],
        null,
      ),
    ).toMatchObject({ ok: false });

    expect(
      validateParameterDraft({ ...emptyParameterDraft(), name: "Tier", type: "text", allowedKind: "list", listValues: [] }, [], null),
    ).toMatchObject({ ok: false });
    expect(
      validateParameterDraft(
        {
          ...emptyParameterDraft(),
          name: "Many",
          type: "number",
          allowedKind: "list",
          listValues: Array.from({ length: MAX_PARAMETER_LIST_VALUES + 1 }, (_, i) => i),
          defaultListIndex: "0",
        },
        [],
        null,
      ),
    ).toMatchObject({ ok: false });

    expect(
      validateParameterDraft(
        {
          ...emptyParameterDraft(),
          name: "Tier",
          type: "text",
          allowedKind: "list",
          listValues: ["Gold", "Silver"],
          defaultListIndex: "1",
        },
        [],
        null,
      ),
    ).toEqual({
      ok: true,
      value: {
        name: "Tier",
        type: "text",
        defaultValue: "Silver",
        allowed: { kind: "list", values: ["Gold", "Silver"] },
      },
    });
  });
});
