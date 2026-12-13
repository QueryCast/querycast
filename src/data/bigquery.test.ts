import { describe, expect, it } from "vitest";
import type { Field } from "../document/types";
import {
  DEFAULT_BIGQUERY_MAX_BYTES_BILLED,
  GIB,
  formatMaxBytesBilled,
  mergeBigQueryFields,
  parseBigQueryTablePath,
  validateBigQueryParts,
} from "./bigquery";

describe("BigQuery table path parsing & validation", () => {
  it("parses standard, backticked, and domain-scoped project.dataset.table paths", () => {
    expect(parseBigQueryTablePath("my-proj.analytics.orders")).toEqual({
      ok: true,
      ref: { projectId: "my-proj", datasetId: "analytics", tableId: "orders" },
    });
    expect(parseBigQueryTablePath(" `example.com:my-proj.sales_data.daily-orders` ", "billing-proj")).toEqual({
      ok: true,
      ref: {
        projectId: "example.com:my-proj",
        datasetId: "sales_data",
        tableId: "daily-orders",
        billingProjectId: "billing-proj",
      },
    });
    expect(parseBigQueryTablePath("my-proj.analytics.orders", "my-proj")).toEqual({
      ok: true,
      ref: { projectId: "my-proj", datasetId: "analytics", tableId: "orders" },
    });
  });

  it("rejects malformed paths and invalid parts", () => {
    expect(parseBigQueryTablePath("")).toMatchObject({ ok: false });
    expect(parseBigQueryTablePath("only_two.parts")).toMatchObject({ ok: false });
    expect(validateBigQueryParts({ projectId: "bad proj", datasetId: "ds", tableId: "tbl" })).toMatchObject({ ok: false });
    expect(validateBigQueryParts({ projectId: "proj", datasetId: "bad-ds", tableId: "tbl" })).toMatchObject({ ok: false });
    expect(validateBigQueryParts({ projectId: "proj", datasetId: "ds", tableId: "bad table" })).toMatchObject({ ok: false });
    expect(validateBigQueryParts({ projectId: "proj", datasetId: "ds", tableId: "tbl", billingProjectId: "bad billing" })).toMatchObject({ ok: false });
  });
});

describe("mergeBigQueryFields", () => {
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

    const merged = mergeBigQueryFields(existing, synced);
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
    const merged = mergeBigQueryFields(existing, synced);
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

describe("formatMaxBytesBilled", () => {
  it("formats GB, MB, and null cleanly", () => {
    expect(formatMaxBytesBilled(null)).toBe("No limit");
    expect(formatMaxBytesBilled(DEFAULT_BIGQUERY_MAX_BYTES_BILLED)).toBe("10 GB");
    expect(formatMaxBytesBilled(1.5 * GIB)).toBe("1.5 GB");
    expect(formatMaxBytesBilled(512 * 1024 * 1024)).toBe("512 MB");
  });
});
