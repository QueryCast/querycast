import { describe, expect, it } from "vitest";
import { SheetError } from "./sheetErrors";
import { parseA1Range, sheetValuesToTable } from "./sheetValues";

describe("parseA1Range", () => {
  it("turns an A1 range into zero-based, end-exclusive grid indices", () => {
    expect(parseA1Range("A1:F500")).toEqual({ startRowIndex: 0, endRowIndex: 500, startColumnIndex: 0, endColumnIndex: 6 });
    expect(parseA1Range("C5")).toEqual({ startRowIndex: 4, endRowIndex: 5, startColumnIndex: 2, endColumnIndex: 3 });
    expect(parseA1Range(" aa10:ab20 ")).toEqual({ startRowIndex: 9, endRowIndex: 20, startColumnIndex: 26, endColumnIndex: 28 });
  });

  it("leaves an open side open: whole columns, whole rows, or no end row", () => {
    expect(parseA1Range("A:C")).toEqual({ startColumnIndex: 0, endColumnIndex: 3 });
    expect(parseA1Range("2:10")).toEqual({ startRowIndex: 1, endRowIndex: 10 });
    expect(parseA1Range("B2:D")).toEqual({ startRowIndex: 1, startColumnIndex: 1, endColumnIndex: 4 });
  });

  it("puts corners given the wrong way round in order", () => {
    expect(parseA1Range("F500:A1")).toEqual(parseA1Range("A1:F500"));
  });

  it("an empty range is the whole tab", () => {
    expect(parseA1Range("")).toEqual({});
    expect(parseA1Range("   ")).toEqual({});
  });

  it("refuses anything else, including a range that names its tab", () => {
    for (const bad of ["Sheet1!A1:B2", "A0", "1A", "A1:B2:C3", "A1:", "ZZZZ1", "A1;B2"]) {
      expect(() => parseA1Range(bad), bad).toThrow(SheetError);
    }
    expect(() => parseA1Range("Sheet1!A1:B2")).toThrow(/A1:F500/);
  });
});

describe("sheetValuesToTable", () => {
  it("converts a sheet of hundreds of thousands of rows (no call-stack limit on its row count)", () => {
    const values = [["a", "b"], ...Array.from({ length: 300_000 }, (_, i) => [String(i), i % 2 ? "x" : ""])];
    const table = sheetValuesToTable(values);
    expect(table.rows).toHaveLength(300_000);
    expect(table.rows[299_999]).toEqual(["299999", "x"]);
  });

  it("pads ragged rows to the widest row and reads empty cells as null", () => {
    // The Sheets API drops trailing empty cells of each row, so rows come back with different lengths.
    const table = sheetValuesToTable([["region", "revenue", "note"], ["EMEA", "10"], [], ["APAC", "", "late"]]);
    expect(table).toEqual({
      columns: ["region", "revenue", "note"],
      rows: [
        ["EMEA", "10", null],
        [null, null, null],
        ["APAC", null, "late"],
      ],
    });
  });

  it("keeps numbers, dates and booleans as text, exactly as formatted", () => {
    const { rows } = sheetValuesToTable([
      ["amount", "ordered", "paid", "code"],
      ["1,234.50", "28/11/2026", "TRUE", "00042"],
      [1234.5, "2026-11-28 09:30:00", false, 0],
      ["$-3", "Nov 2026", true, "1e3"],
    ]);
    expect(rows).toEqual([
      ["1,234.50", "28/11/2026", "TRUE", "00042"],
      ["1234.5", "2026-11-28 09:30:00", "FALSE", "0"],
      ["$-3", "Nov 2026", "TRUE", "1e3"],
    ]);
  });

  // Expected names are what DuckDB's CSV reader gave these headers when a private sheet was exported as CSV (before the Sheets
  // API), so saved fields keep matching their columns.
  describe("header row", () => {
    it("trims spaces, names blank headers by position, and numbers repeats case-insensitively", () => {
      const { columns } = sheetValuesToTable([["a", "", "b", "a", "a", "A", " a ", "a_1"], ["1"]]);
      expect(columns).toEqual(["a", "column1", "b", "a_1", "a_2", "A_3", "a_4", "a_1_1"]);
    });

    it("pads the position of a blank header to the width of the last position", () => {
      expect(sheetValuesToTable([Array(10).fill("")]).columns).toEqual(Array.from({ length: 10 }, (_, i) => `column${i}`));
      expect(sheetValuesToTable([Array(11).fill("")]).columns.slice(0, 2)).toEqual(["column00", "column01"]);
    });

    it("names columns past the end of a short header row, and a generated name can itself repeat", () => {
      expect(sheetValuesToTable([["x"], ["1", "2"]]).columns).toEqual(["x", "column1"]);
      expect(sheetValuesToTable([["column1", "", "x"]]).columns).toEqual(["column1", "column1_1", "x"]);
      expect(sheetValuesToTable([["a", "a_1", "a"]]).columns).toEqual(["a", "a_1", "a_1_1"]);
    });

    it("keeps tabs and other characters in a header as they are", () => {
      expect(sheetValuesToTable([[" ", "\tb\t", "Revenue (€)"]]).columns).toEqual(["column0", "\tb\t", "Revenue (€)"]);
    });

    it("an empty tab has no columns and no rows", () => {
      expect(sheetValuesToTable([])).toEqual({ columns: [], rows: [] });
      expect(sheetValuesToTable(undefined)).toEqual({ columns: [], rows: [] });
    });
  });
});
