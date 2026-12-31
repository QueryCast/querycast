import { describe, expect, it } from "vitest";
import type { Field } from "../document/types";
import { mergeLiveFields } from "./liveSources";

describe("mergeLiveFields", () => {
  it("preserves user display names, formats, descriptions, and calculated fields while adding new and dropping removed raw columns", () => {
    const existing: Field[] = [
      {
        id: "region",
        sourceName: "region",
        name: "Sales Region",
        type: "text",
        role: "dimension",
        nativeType: "STRING",
        description: "Custom description",
        semantic: "region",
      },
      {
        id: "revenue",
        sourceName: "revenue",
        name: "Gross Revenue",
        type: "number",
        role: "metric",
        nativeType: "FLOAT64",
        numberFormat: "currency",
        currency: "EUR",
        defaultAgg: "avg",
      },
      {
        id: "obsolete_col",
        sourceName: "obsolete_col",
        name: "Old Column",
        type: "text",
        role: "dimension",
        nativeType: "STRING",
      },
      {
        id: "calc_margin",
        sourceName: "",
        name: "Margin %",
        type: "number",
        role: "metric",
        formula: "[revenue] * 0.2",
        numberFormat: "percent",
      },
    ];

    const synced: Field[] = [
      { id: "region", sourceName: "region", name: "region", type: "text", role: "dimension", nativeType: "STRING" },
      { id: "revenue", sourceName: "revenue", name: "revenue", type: "number", role: "metric", nativeType: "NUMERIC", defaultAgg: "sum" },
      { id: "order_date", sourceName: "order_date", name: "order_date", type: "date", role: "dimension", nativeType: "DATE" },
    ];

    const merged = mergeLiveFields(existing, synced);
    expect(merged.added).toBe(1);
    expect(merged.removed).toBe(1);
    expect(merged.updated).toBe(1); // revenue nativeType changed FLOAT64 -> NUMERIC
    expect(merged.fields).toEqual([
      {
        id: "region",
        sourceName: "region",
        name: "Sales Region",
        type: "text",
        role: "dimension",
        nativeType: "STRING",
        description: "Custom description",
        semantic: "region",
      },
      {
        id: "revenue",
        sourceName: "revenue",
        name: "Gross Revenue",
        type: "number",
        role: "metric",
        nativeType: "NUMERIC",
        numberFormat: "currency",
        currency: "EUR",
        defaultAgg: "avg",
      },
      {
        id: "order_date",
        sourceName: "order_date",
        name: "order_date",
        type: "date",
        role: "dimension",
        nativeType: "DATE",
      },
      {
        id: "calc_margin",
        sourceName: "",
        name: "Margin %",
        type: "number",
        role: "metric",
        formula: "[revenue] * 0.2",
        numberFormat: "percent",
      },
    ]);
  });

  it("drops incompatible semantic types when a column's physical type changes", () => {
    const existing: Field[] = [
      { id: "code", sourceName: "code", name: "Country Code", type: "text", role: "dimension", nativeType: "STRING", semantic: "country" },
    ];
    const synced: Field[] = [
      { id: "code", sourceName: "code", name: "code", type: "number", role: "metric", nativeType: "INT64", defaultAgg: "sum" },
    ];
    const merged = mergeLiveFields(existing, synced);
    expect(merged.updated).toBe(1);
    expect(merged.fields[0]).toEqual({
      id: "code",
      sourceName: "code",
      name: "Country Code",
      type: "number",
      role: "metric",
      nativeType: "INT64",
      defaultAgg: "sum",
    });
  });
});
