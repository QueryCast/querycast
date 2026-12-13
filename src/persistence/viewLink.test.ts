import { describe, expect, it } from "vitest";
import { isViewMode } from "./viewLink";

describe("isViewMode", () => {
  it("recognizes #view hashes and ignores unrelated hashes", () => {
    expect(isViewMode("#view")).toBe(true);
    expect(isViewMode("view")).toBe(true);
    expect(isViewMode("#VIEW")).toBe(true);
    expect(isViewMode("#view?page=2")).toBe(true);
    expect(isViewMode("#view/summary")).toBe(true);

    expect(isViewMode("")).toBe(false);
    expect(isViewMode("#")).toBe(false);
    expect(isViewMode("#gallery")).toBe(false);
    expect(isViewMode("#viewer")).toBe(false);
    expect(isViewMode("#preview")).toBe(false);
  });
});
