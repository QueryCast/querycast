import { describe, expect, it } from "vitest";
import { CSV_BUFFER_MAX_BYTES, shouldRegisterAsBuffer, SNAPSHOT_BUFFER_MAX_BYTES } from "./fileSource";

const file = (name: string, size: number, type = "") => ({ name, size, type });

describe("shouldRegisterAsBuffer", () => {
  it("buffers a data snapshot (already in memory) up to the snapshot cap", () => {
    expect(shouldRegisterAsBuffer(file("ds_1.parquet", 20 * 1024 * 1024, "application/vnd.apache.parquet"))).toBe(true);
    expect(shouldRegisterAsBuffer(file("blob", 300 * 1024 * 1024, "application/vnd.apache.parquet"))).toBe(true);
    expect(shouldRegisterAsBuffer(file("ds_1.parquet", SNAPSHOT_BUFFER_MAX_BYTES))).toBe(true);
  });

  it("keeps a snapshot over the cap as a file handle", () => {
    expect(shouldRegisterAsBuffer(file("ds_1.parquet", SNAPSHOT_BUFFER_MAX_BYTES + 1))).toBe(false);
  });

  it("buffers a small CSV, so a sheet, the sample and a small drop load from memory", () => {
    expect(shouldRegisterAsBuffer(file("sheet.csv", 1024, "text/csv"))).toBe(true);
    expect(shouldRegisterAsBuffer(file("sales.csv", CSV_BUFFER_MAX_BYTES))).toBe(true);
  });

  it("keeps a large local CSV as a file handle, so it streams from disk instead of being held in memory", () => {
    expect(shouldRegisterAsBuffer(file("huge.csv", CSV_BUFFER_MAX_BYTES + 1, "text/csv"))).toBe(false);
    expect(shouldRegisterAsBuffer(file("huge.csv", 2 * 1024 * 1024 * 1024))).toBe(false);
  });

  it("applies the larger snapshot cap only to Parquet, not to a CSV of the same size", () => {
    const size = CSV_BUFFER_MAX_BYTES + 1;
    expect(shouldRegisterAsBuffer(file("x.csv", size))).toBe(false);
    expect(shouldRegisterAsBuffer(file("x.parquet", size))).toBe(true);
  });
});
