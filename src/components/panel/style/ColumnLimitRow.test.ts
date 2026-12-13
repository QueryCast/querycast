import { describe, expect, it } from "vitest";
import { parseColumnLimit } from "./ColumnLimitRow";

describe("parseColumnLimit", () => {
  it("keeps digits only, at most three, clamped to 1..max", () => {
    expect(parseColumnLimit("", 100)).toBeUndefined();
    expect(parseColumnLimit("abc", 100)).toBeUndefined();
    expect(parseColumnLimit("12", 100)).toBe(12);
    expect(parseColumnLimit("1a5", 100)).toBe(15);
    expect(parseColumnLimit("0", 100)).toBe(1);
    expect(parseColumnLimit("150", 100)).toBe(100);
    expect(parseColumnLimit("9999", 200)).toBe(200);
  });
});
