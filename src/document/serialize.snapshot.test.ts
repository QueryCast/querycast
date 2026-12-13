import { describe, expect, it } from "vitest";
import { parseReport, serializeReport } from "./serialize";
import { defaultTheme } from "./themes";
import type { DataSource, Report } from "./types";

const source = (extra: Partial<DataSource> = {}): DataSource => ({
  id: "ds_1",
  name: "Sales",
  kind: "csv",
  fileName: "sales.csv",
  rowCount: 3,
  fields: [{ id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" }],
  ...extra,
});
const report = (...dataSources: DataSource[]): Report => ({ version: 3, id: "rep_1", name: "R", theme: defaultTheme, dataSources, pages: [] });
const snapshot = { hash: "ab".repeat(32), rowCount: 3, createdAt: "2026-11-25T10:00:00.000Z" };

describe("data snapshot references", () => {
  it("round-trip byte-identically, without a report version change", () => {
    const json = serializeReport(report(source({ snapshot })));
    const parsed = parseReport(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.version).toBe(3);
    expect(parsed.report.dataSources[0]!.snapshot).toEqual(snapshot);
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("round-trip a typed snapshot reference next to the data snapshot's", () => {
    const withTyped = { ...snapshot, typed: { hash: "cd".repeat(32), signature: "ef".repeat(32) } };
    const json = serializeReport(report(source({ snapshot: withTyped })));
    const parsed = parseReport(json);
    expect(parsed.ok && parsed.report.dataSources[0]!.snapshot).toEqual(withTyped);
    expect(parsed.ok && serializeReport(parsed.report)).toBe(json);
  });

  it("rejects a malformed typed snapshot reference", () => {
    for (const typed of [{ hash: "nope", signature: "ef".repeat(32) }, { hash: "cd".repeat(32), signature: "EF".repeat(32) }, { hash: "cd".repeat(32) }, "x"]) {
      const parsed = parseReport(serializeReport(report(source({ snapshot: { ...snapshot, typed } as never }))));
      expect(parsed.ok, JSON.stringify(typed)).toBe(false);
      expect(parsed.ok ? "" : parsed.error).toMatch(/typed/);
    }
  });

  it("are optional: a source without one parses as before", () => {
    const parsed = parseReport(serializeReport(report(source())));
    expect(parsed.ok && parsed.report.dataSources[0]!.snapshot).toBeUndefined();
  });

  it("must be a sha256, a row count and a timestamp", () => {
    for (const bad of [
      { ...snapshot, hash: "nope" },
      { ...snapshot, hash: "AB".repeat(32) },
      { ...snapshot, rowCount: -1 },
      { ...snapshot, rowCount: 1.5 },
      { ...snapshot, createdAt: "yesterday" },
      "x",
    ]) {
      const parsed = parseReport(serializeReport(report(source({ snapshot: bad as never }))));
      expect(parsed.ok, JSON.stringify(bad)).toBe(false);
      expect(parsed.ok ? "" : parsed.error).toMatch(/snapshot/);
    }
  });
});
