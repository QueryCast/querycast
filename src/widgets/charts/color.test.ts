import { describe, expect, it } from "vitest";
import { contrastRatio, mixColor, readableTextOn } from "./color";

describe("mixColor", () => {
  it("blends two hex colours in sRGB", () => {
    expect(mixColor("#000000", "#ffffff", 0)).toBe("#000000");
    expect(mixColor("#000000", "#ffffff", 1)).toBe("#ffffff");
    expect(mixColor("#000000", "#ffffff", 0.5)).toBe("#808080");
    expect(mixColor("#000", "#fff", 0.25)).toBe("#404040");
  });

  it("clamps channels outside 0 to 255", () => {
    expect(mixColor("#000000", "#ffffff", 1.5)).toBe("#ffffff");
    expect(mixColor("#000000", "#ffffff", -1)).toBe("#000000");
  });

  it("falls back to the given colour, else the nearer end, when either is not hex", () => {
    expect(mixColor("rgb(0,0,0)", "#ffffff", 0.5, "rgb(0,0,0)")).toBe("rgb(0,0,0)");
    expect(mixColor("transparent", "#ffffff", 0.2)).toBe("transparent");
    expect(mixColor("transparent", "#ffffff", 0.8)).toBe("#ffffff");
  });
});

describe("readableTextOn", () => {
  it("picks black or white by contrast", () => {
    expect(readableTextOn("#ffffff")).toBe("#000");
    expect(readableTextOn("#111827")).toBe("#fff");
    // The 0.179 luminance boundary: just above it takes black, just below it white.
    expect(readableTextOn("#767676")).toBe("#000");
    expect(readableTextOn("#6f6f6f")).toBe("#fff");
  });

  it("picks the candidate with more contrast", () => {
    expect(readableTextOn("#1d4ed8", ["#111827", "#ffffff"])).toBe("#ffffff");
    expect(readableTextOn("#fde68a", ["#111827", "#ffffff"])).toBe("#111827");
    expect(contrastRatio("#000", "#fff")).toBeCloseTo(21);
  });
});
