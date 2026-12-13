import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { withCatalog } from "../test/duckdbNode";
import { sheetValuesToTable } from "./sheetValues";
import { textTableToParquet } from "./textParquet";

// Real DuckDB-WASM, read the way createRawTable reads a stored data snapshot: what the server writes for a bound sheet must
// open in the browser as exactly the text table it was written from.
const table = sheetValuesToTable([
  ["region", "", "Region", " note ", "amount"],
  ["EMEA", "x", "it's \"quoted\", ok", "line\nbreak", "1,234.50"],
  [],
  ["  padded  ", "", "", "", "7"],
  ["日本"],
  ...Array.from({ length: 37 }, (_, i) => [`r${i}`, i % 3 === 0 ? "" : `v${i}`, "", "", String(i)]),
]);

async function read(bytes: Uint8Array) {
  return withCatalog(async (e) => {
    await e.putFile("snapshot.parquet", bytes);
    await e.exec("CREATE TABLE raw AS SELECT * FROM read_parquet('snapshot.parquet')");
    const types = await e.query("SELECT column_type FROM (DESCRIBE raw)");
    return { ...(await e.query("SELECT * FROM raw")), types: types.rows.map((r) => r[0]) };
  });
}

it("opens in DuckDB as the same all-text table, uncompressed and gzipped", async () => {
  for (const bytes of [textTableToParquet(table), textTableToParquet(table, { compress: (b) => gzipSync(b) })]) {
    const got = await read(bytes);
    expect(got.columns).toEqual(table.columns);
    expect(got.rows).toEqual(table.rows);
    expect(new Set(got.types)).toEqual(new Set(["VARCHAR"]));
  }
});

it("writes a header-only sheet as a table with no rows", async () => {
  const got = await read(textTableToParquet(sheetValuesToTable([["a", "b"]])));
  expect(got.columns).toEqual(["a", "b"]);
  expect(got.rows).toEqual([]);
});

it("is deterministic: the same table gives the same bytes", () => {
  expect(textTableToParquet(table)).toEqual(textTableToParquet(sheetValuesToTable([["region", "", "Region", " note ", "amount"], ...table.rows.map((r) => r.map((c) => c ?? ""))])));
});
