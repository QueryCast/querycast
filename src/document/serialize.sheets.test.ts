import { describe, expect, it } from "vitest";
import { parseReport, serializeReport } from "./serialize";
import { defaultTheme } from "./themes";
import type { DataSource, Report } from "./types";

function reportWith(...dataSources: DataSource[]): Report {
  return { version: 3, id: "rep_sheets", name: "Sheets", theme: defaultTheme, dataSources, pages: [] };
}

const sheet = (extra: Partial<DataSource> = {}): DataSource => ({
  id: "ds_sheet",
  name: "Google Sheet",
  kind: "sheets",
  fileName: "Google Sheet",
  rowCount: 12,
  fields: [{ id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" }],
  sheet: { id: "1AbC_dEf-123", published: false, gid: "456", range: "A1:C20" },
  ...extra,
});

describe("sheet data sources in a saved report", () => {
  it("survive export -> import byte-identically", () => {
    const json = serializeReport(reportWith(sheet(), sheet({ id: "ds_pub", sheet: { id: "2PACX-1vQabc", published: true } })));
    const parsed = parseReport(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.dataSources[0]).toMatchObject({ kind: "sheets", sheet: { id: "1AbC_dEf-123", published: false, gid: "456", range: "A1:C20" } });
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("may leave out where the sheet is, as the server does for a view link", () => {
    const { sheet: _omit, ...withoutSheet } = sheet();
    const parsed = parseReport(serializeReport(reportWith(withoutSheet as DataSource)));
    expect(parsed.ok && parsed.report.dataSources[0]).toMatchObject({ kind: "sheets" });
  });

  it("does not carry a sheet location on a CSV source", () => {
    const parsed = parseReport(serializeReport(reportWith(sheet({ kind: "csv" }))));
    expect(parsed.ok && parsed.report.dataSources[0]!.sheet).toBeUndefined();
  });

  it("round-trips a private Google Sheet byte-identically without credentials", () => {
    const priv = sheet({
      id: "ds_priv",
      name: "Quarterly Sales",
      fileName: "Quarterly Sales",
      sheet: { id: "1Priv_Sheet-999", published: false, private: true },
    });
    const json = serializeReport(reportWith(priv));
    const parsed = parseReport(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.dataSources[0]).toMatchObject({
      kind: "sheets",
      name: "Quarterly Sales",
      sheet: { id: "1Priv_Sheet-999", published: false, private: true },
    });
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("rejects a sheet marked as both published and private", () => {
    const bad = sheet({ sheet: { id: "1Bad", published: true, private: true } });
    const parsed = parseReport(serializeReport(reportWith(bad)));
    expect(parsed).toMatchObject({ ok: false });
    expect(parsed.ok ? "" : parsed.error).toMatch(/dataSources\[0\]\.sheet/);
  });

  it.each(["a/b", "../x", "id?x=1", "with space", "a#b", "%2e%2e"])("rejects the sheet id %j", (id) => {
    const raw = JSON.parse(serializeReport(reportWith(sheet())));
    raw.dataSources[0].sheet.id = id;
    const parsed = parseReport(JSON.stringify(raw));
    expect(parsed).toMatchObject({ ok: false });
    expect(parsed.ok ? "" : parsed.error).toMatch(/dataSources\[0\]\.sheet\.id/);
  });

  it("rejects a non-boolean private flag", () => {
    const raw = JSON.parse(serializeReport(reportWith(sheet())));
    raw.dataSources[0].sheet.private = "yes";
    const parsed = parseReport(JSON.stringify(raw));
    expect(parsed).toMatchObject({ ok: false });
    expect(parsed.ok ? "" : parsed.error).toMatch(/dataSources\[0\]\.sheet\.private/);
  });
});
