import { expect, it } from "vitest";
import { withCatalog } from "../test/duckdbNode";
import { sheetValuesToTable, textTableToCsv } from "./sheetValues";

// Real DuckDB-WASM, read the way createRawTable reads a CSV: the browser must end up with exactly the table the server
// (which never runs DuckDB) builds from the same values.
it("a sheet's CSV loads in the browser as exactly its text table", async () => {
  const table = sheetValuesToTable([
    ["region", "", "Region", " note ", "amount"],
    ["EMEA", "x", "it's \"quoted\", ok", "line\nbreak", "1,234.50"],
    [],
    ["  padded  ", "", "", "", 7],
    ["日本"],
  ]);
  const read = await withCatalog(async (e) => {
    await e.putFile("sheet.csv", new TextEncoder().encode(textTableToCsv(table)));
    return e.query("SELECT * FROM read_csv('sheet.csv', header = true, all_varchar = true, null_padding = true)");
  });
  expect(read.columns).toEqual(["region", "column1", "Region_1", "note", "amount"]);
  expect(read.columns).toEqual(table.columns);
  expect(read.rows).toEqual(table.rows);
});
