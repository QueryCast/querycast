import { describe, expect, it } from "vitest";
import { parseSheetUrl, SheetError } from "./sheets";

describe("parseSheetUrl", () => {
  it("reads the sheet id and tab from an edit URL", () => {
    expect(parseSheetUrl("https://docs.google.com/spreadsheets/d/1AbC_dEf-123/edit#gid=456")).toEqual({
      id: "1AbC_dEf-123",
      published: false,
      gid: "456",
    });
  });

  it("reads the range from the fragment too", () => {
    expect(parseSheetUrl("https://docs.google.com/spreadsheets/d/1AbC_dEf-123/edit?gid=0#gid=7&range=A1:C20")).toEqual({
      id: "1AbC_dEf-123",
      published: false,
      gid: "7",
      range: "A1:C20",
    });
  });

  it("recognises a publish-to-web URL by its 2PACX id", () => {
    expect(parseSheetUrl("https://docs.google.com/spreadsheets/d/e/2PACX-1vQabc_def/pubhtml?gid=9&single=true")).toEqual({
      id: "2PACX-1vQabc_def",
      published: true,
      gid: "9",
    });
    expect(parseSheetUrl("https://docs.google.com/spreadsheets/d/e/2PACX-1vQabc_def/pub?output=csv")).toEqual({
      id: "2PACX-1vQabc_def",
      published: true,
    });
  });

  it("trims whitespace and accepts account-scoped paths", () => {
    expect(parseSheetUrl("  https://docs.google.com/spreadsheets/u/1/d/1AbC_dEf-123/edit  ")).toEqual({
      id: "1AbC_dEf-123",
      published: false,
    });
  });

  it.each(["", "not a url", "https://example.com/spreadsheets/d/1AbC/edit", "https://docs.google.com/document/d/1AbC/edit"])(
    "rejects %j",
    (input) => {
      expect(() => parseSheetUrl(input)).toThrow(SheetError);
    },
  );
});
