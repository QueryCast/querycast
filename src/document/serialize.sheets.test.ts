import { describe, expect, it } from "vitest";
import { parseReport, serializeReport } from "./serialize";
import { shouldCacheSourceFile } from "./sheets";
import { useDocumentStore } from "./store";
import { defaultTheme } from "./themes";
import type { DataCredentials, DataSource, Report } from "./types";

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

  it("must say where the sheet is", () => {
    const { sheet: _omit, ...withoutSheet } = sheet();
    const parsed = parseReport(serializeReport(reportWith(withoutSheet as DataSource)));
    expect(parsed).toMatchObject({ ok: false });
    expect(parsed.ok ? "" : parsed.error).toMatch(/dataSources\[0\]\.sheet/);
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

  it.each<DataCredentials>(["viewer", "owner"])("round-trips dataCredentials=%j on a private sheet byte-identically", (dataCredentials) => {
    const priv = sheet({
      id: "ds_priv",
      name: "Quarterly Sales",
      fileName: "Quarterly Sales",
      sheet: { id: "1Priv_Sheet-999", published: false, private: true, dataCredentials },
    });
    const json = serializeReport(reportWith(priv));
    const parsed = parseReport(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.dataSources[0]!.sheet?.dataCredentials).toBe(dataCredentials);
    expect(serializeReport(parsed.report)).toBe(json);
  });

  it("rejects dataCredentials on a non-private sheet or with an unknown value", () => {
    const onPublic = JSON.parse(serializeReport(reportWith(sheet())));
    onPublic.dataSources[0].sheet.dataCredentials = "viewer";
    const parsedPublic = parseReport(JSON.stringify(onPublic));
    expect(parsedPublic).toMatchObject({ ok: false });
    expect(parsedPublic.ok ? "" : parsedPublic.error).toMatch(/dataSources\[0\]\.sheet\.dataCredentials/);

    const badValue = JSON.parse(
      serializeReport(reportWith(sheet({ sheet: { id: "1Priv", published: false, private: true } }))),
    );
    badValue.dataSources[0].sheet.dataCredentials = "service";
    const parsedBad = parseReport(JSON.stringify(badValue));
    expect(parsedBad).toMatchObject({ ok: false });
    expect(parsedBad.ok ? "" : parsedBad.error).toMatch(/dataSources\[0\]\.sheet\.dataCredentials/);
  });

  it("updates a private sheet's dataCredentials in one undo step and ignores public sheets", () => {
    const priv = sheet({ id: "ds_priv", snapshot: { hash: "a".repeat(64), rowCount: 1, createdAt: "2026-01-01T00:00:00.000Z" }, sheet: { id: "1Priv", published: false, private: true } });
    const pub = sheet({ id: "ds_pub", sheet: { id: "1Pub", published: false } });
    useDocumentStore.getState().loadReport(reportWith(priv, pub));

    useDocumentStore.getState().setSheetCredentials("ds_priv", "owner");
    expect(useDocumentStore.getState().report.dataSources[0]!.sheet?.dataCredentials).toBe("owner");
    expect(useDocumentStore.getState().history.past).toHaveLength(1);

    useDocumentStore.getState().setSheetCredentials("ds_priv", "viewer");
    expect(useDocumentStore.getState().report.dataSources[0]!.sheet?.dataCredentials).toBe("viewer");
    expect(useDocumentStore.getState().report.dataSources[0]!.snapshot).toBeUndefined();
    expect(useDocumentStore.getState().history.past).toHaveLength(2);

    useDocumentStore.getState().undo();
    expect(useDocumentStore.getState().report.dataSources[0]!.sheet?.dataCredentials).toBe("owner");

    const depth = useDocumentStore.getState().history.past.length;
    useDocumentStore.getState().setSheetCredentials("ds_pub", "viewer");
    expect(useDocumentStore.getState().report.dataSources[1]!.sheet?.dataCredentials).toBeUndefined();
    expect(useDocumentStore.getState().history.past).toHaveLength(depth);
  });

  it("never caches a Viewer's private sheet on a server, while still caching CSVs, public sheets, and local copies", () => {
    const csv = { kind: "csv" as const };
    const pub = { kind: "sheets" as const, sheet: { id: "1Pub", published: false } };
    const viewerDefault = { kind: "sheets" as const, sheet: { id: "1Priv", published: false, private: true } };
    const viewerExplicit = {
      kind: "sheets" as const,
      sheet: { id: "1Priv", published: false, private: true, dataCredentials: "viewer" as const },
    };
    const ownerExplicit = {
      kind: "sheets" as const,
      sheet: { id: "1Priv", published: false, private: true, dataCredentials: "owner" as const },
    };

    expect(shouldCacheSourceFile(csv, "server")).toBe(true);
    expect(shouldCacheSourceFile(pub, "server")).toBe(true);
    expect(shouldCacheSourceFile(ownerExplicit, "server")).toBe(true);
    expect(shouldCacheSourceFile(viewerDefault, "server")).toBe(true);
    expect(shouldCacheSourceFile(viewerExplicit, "server")).toBe(false);
    expect(shouldCacheSourceFile(viewerExplicit, "local")).toBe(true);
  });
});
