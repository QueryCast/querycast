import { expect, it } from "vitest";
import { withCatalog } from "../test/duckdbNode";
import { fileFormatOf } from "./fileFormats";
import { sheetValuesToTable, textTableToCsv } from "./sheetValues";

// The way the server reads an uploaded CSV: it must end up with exactly the table the Sheets API's values make.
it("a sheet's CSV reads back as exactly its text table", async () => {
  const table = sheetValuesToTable([
    ["region", "", "Region", " note ", "amount"],
    ["EMEA", "x", "it's \"quoted\", ok", "line\nbreak", "1,234.50"],
    [],
    ["  padded  ", "", "", "", 7],
    ["日本"],
  ]);
  const read = await withCatalog(async (e) => {
    const path = await e.putFile("sheet.csv", new TextEncoder().encode(textTableToCsv(table)));
    return e.query(fileFormatOf({ name: "sheet.csv", type: "text/csv" }).select(path, { oneThread: true }));
  });
  expect(read.columns).toEqual(["region", "column1", "Region_1", "note", "amount"]);
  expect(read.columns).toEqual(table.columns);
  expect(read.rows).toEqual(table.rows);
});
