import { describe, expect, it } from "vitest";
import { writeZip } from "../persistence/zip";
import { withCatalog } from "../test/duckdbNode";
import { fileFormatOf } from "./fileFormats";
import { listWorkbookSheets, workbookSheetToCsv } from "./xlsx";

const text = new TextEncoder();

// Every format must land as the same all-text table.
async function readRaw(file: File, sheet?: string) {
  const format = fileFormatOf(file);
  const bytes = format.id === "excel" ? new Uint8Array(await new Blob((await workbookSheetToCsv(file, sheet)).csv).arrayBuffer()) : new Uint8Array(await file.arrayBuffer());
  return withCatalog(async (e) => {
    await e.exec(`CREATE TABLE raw AS ${format.select(await e.putFile("source", bytes), { oneThread: true })}`);
    const types = await e.query("SELECT column_type FROM (DESCRIBE raw)");
    const { columns, rows } = await e.query("SELECT * FROM raw");
    return { format: format.id, columns, rows, types: new Set(types.rows.map((r) => r[0])) };
  });
}

/** A minimal workbook as Excel writes it: shared strings, a date style and a second, hidden sheet. */
function workbook(): File {
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const rel = (id: string, type: string, target: string) =>
    `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
  const parts: Record<string, string> = {
    "_rels/.rels": `<Relationships>${rel("rId1", "officeDocument", "xl/workbook.xml")}</Relationships>`,
    "xl/workbook.xml": `<workbook ${ns}><sheets><sheet name="Orders" sheetId="1" r:id="rId1"/><sheet name="Notes &amp; more" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${rel("rId1", "worksheet", "worksheets/sheet1.xml")}${rel("rId2", "worksheet", "/xl/worksheets/sheet2.xml")}${rel("rId3", "sharedStrings", "sharedStrings.xml")}${rel("rId4", "styles", "styles.xml")}</Relationships>`,
    "xl/sharedStrings.xml": `<sst ${ns}><si><t>Date</t></si><si><t>Region</t></si><si><r><t>North</t></r><r><rPr><b/></rPr><t xml:space="preserve"> &amp; "East", ok</t></r></si><si><t>line_x000D_
two</t></si></sst>`,
    "xl/styles.xml": `<styleSheet ${ns}><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/></numFmts><cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="4"/></cellXfs></styleSheet>`,
    "xl/worksheets/sheet1.xml": `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>
      <x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1" t="s"><x:v>1</x:v></x:c><x:c r="C1" t="inlineStr"><x:is><x:t>Amount</x:t></x:is></x:c><x:c r="D1" t="str"><x:v>Paid</x:v></x:c><x:c r="E1" t="str"><x:v>At</x:v></x:c></x:row>
      <x:row r="2"><x:c r="A2" s="1"><x:v>45306</x:v></x:c><x:c r="B2" t="s"><x:v>2</x:v></x:c><x:c r="C2" s="3"><x:v>1234.5</x:v></x:c><x:c r="D2" t="b"><x:v>1</x:v></x:c><x:c r="E2" s="2"><x:v>45306.5625</x:v></x:c></x:row>
      <x:row r="3"><x:c r="A3" s="1"/><x:c r="B3" t="s"><x:v>3</x:v></x:c><x:c r="D3" t="e"><x:v>#N/A</x:v></x:c><x:c r="G3"><x:v>7</x:v></x:c></x:row>
      <x:row r="5"><x:c r="A5" s="1"><x:v>1</x:v></x:c></x:row>
    </x:sheetData></x:worksheet>`,
    "xl/worksheets/sheet2.xml": `<worksheet ${ns}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>note</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>hi</t></is></c></row></sheetData></worksheet>`,
  };
  const bytes = writeZip(Object.entries(parts).map(([name, xml]) => ({ name, data: text.encode(xml) })));
  return new File([bytes as BlobPart], "Sales.xlsx");
}

describe("file formats", () => {
  it("reads one Excel sheet with its dates, shared and inline strings, booleans and blanks as text", async () => {
    expect(await listWorkbookSheets(workbook())).toEqual([
      { name: "Orders", hidden: false },
      { name: "Notes & more", hidden: true },
    ]);
    const got = await readRaw(workbook());
    expect(got.types).toEqual(new Set(["VARCHAR"]));
    expect(got.columns).toEqual(["Date", "Region", "Amount", "Paid", "At", "column5", "column6"]);
    expect(got.rows).toEqual([
      ["2024-01-15", 'North & "East", ok', "1234.5", "true", "2024-01-15 13:30:00", null, null],
      [null, "line\r\ntwo", null, null, null, null, "7"],
      ["1900-01-01", null, null, null, null, null, null],
    ]);
    expect((await readRaw(workbook(), "Notes & more")).rows).toEqual([["hi"]]);
    await expect(readRaw(workbook(), "Gone")).rejects.toThrow('Sales.xlsx has no sheet named "Gone".');
  });

  it("reads Parquet columns of any type as text", async () => {
    const parquet = await withCatalog(async (e) => {
      const path = e.file("typed.parquet");
      await e.exec(`COPY (SELECT 1 AS id, DATE '2024-03-01' AS day, 2.5::DOUBLE AS amount, true AS paid, [1, 2] AS tags) TO '${path}' (FORMAT PARQUET)`);
      return e.takeFile(path);
    });
    const got = await readRaw(new File([parquet as BlobPart], "orders.parquet"));
    expect(got).toMatchObject({ format: "parquet", columns: ["id", "day", "amount", "paid", "tags"], rows: [["1", "2024-03-01", "2.5", "true", "[1, 2]"]] });
    expect(got.types).toEqual(new Set(["VARCHAR"]));
  });

  it("reads a JSON array and newline-delimited JSON, including keys and types that only appear late", async () => {
    const late = Array.from({ length: 30_000 }, (_, i) => ({ id: i }));
    late.push({ id: "x", region: "South" } as never);
    const got = await readRaw(new File([JSON.stringify(late)], "late.json"));
    expect(got.columns).toEqual(["id", "region"]);
    expect(got.rows.at(-1)).toEqual(["x", "South"]);
    expect(got.types).toEqual(new Set(["VARCHAR"]));

    const ndjson = await readRaw(new File(['{"a":1,"n":{"k":2}}\n{"a":2.5,"d":"2024-02-03"}\n'], "rows.ndjson"));
    expect(ndjson).toMatchObject({ columns: ["a", "n", "d"], rows: [["1.0", '{"k":2}', null], ["2.5", null, "2024-02-03"]] });
  });

  it("reads TSV by its extension, keeping commas inside values", async () => {
    const got = await readRaw(new File(["region\tnote\nNorth\thello, world\n"], "notes.tsv"));
    expect(got).toMatchObject({ format: "tsv", columns: ["region", "note"], rows: [["North", "hello, world"]] });
  });
});
