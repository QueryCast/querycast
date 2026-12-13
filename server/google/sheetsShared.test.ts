import { describe, expect, it } from "vitest";
import { fetchSheetTable } from "../../src/data/sheetsApi";
import { textTableToCsv } from "../../src/data/sheetValues";
import { createFakeSheetsApi } from "../../src/test/fakeSheetsApi";

// The server's refresh reuses the browser's Sheets fetch and conversion as is. This runs them under Bun so a
// browser-only dependency creeping in fails here, not in production.
describe("shared Sheets fetch and conversion on the server", () => {
  it("reads a tab by sheet id into the same all-text table the browser builds", async () => {
    const google = createFakeSheetsApi({
      "1Shared": { tabs: [{ sheetId: 0, title: "First", values: [["x"]] }, { sheetId: 42, title: "Data", values: [["region", "", "region"], ["EMEA", 10, true], []] }] },
    });
    const { tab, table } = await fetchSheetTable({ id: "1Shared", gid: "42", range: "A:C" }, "tok", google.fetch);
    expect(tab).toEqual({ sheetId: 42, title: "Data" });
    expect(table).toEqual({ columns: ["region", "column1", "region_1"], rows: [["EMEA", "10", "TRUE"]] });
    expect(textTableToCsv(table)).toBe("region,column1,region_1\nEMEA,10,TRUE\n");
  });
});
