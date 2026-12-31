import { describe, expect, it } from "vitest";
import {
  DEFAULT_BIGQUERY_MAX_BYTES_BILLED,
  GIB,
  formatMaxBytesBilled,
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

describe("formatMaxBytesBilled", () => {
  it("formats GB, MB, and null cleanly", () => {
    expect(formatMaxBytesBilled(null)).toBe("No limit");
    expect(formatMaxBytesBilled(DEFAULT_BIGQUERY_MAX_BYTES_BILLED)).toBe("1 GB");
    expect(formatMaxBytesBilled(1.5 * GIB)).toBe("1.5 GB");
    expect(formatMaxBytesBilled(512 * 1024 * 1024)).toBe("512 MB");
  });
});
