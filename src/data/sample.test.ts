import { describe, expect, it } from "vitest";
import { generateSampleCsv, SAMPLE_HEADER } from "./sample";

describe("generateSampleCsv", () => {
  it("writes a header and the requested number of rows", () => {
    const lines = generateSampleCsv(200).trim().split("\n");
    expect(lines[0]).toBe(SAMPLE_HEADER.join(","));
    expect(lines).toHaveLength(201);
    expect(lines[1]!.split(",")).toHaveLength(SAMPLE_HEADER.length);
  });

  it("is deterministic for a given end date", () => {
    expect(generateSampleCsv(50, undefined, "2026-11-24")).toBe(generateSampleCsv(50, undefined, "2026-11-24"));
  });

  it("covers the three years up to its end date (yesterday by default)", () => {
    const dates = generateSampleCsv(2000, undefined, "2026-11-24").trim().split("\n").slice(1).map((l) => l.split(",")[0]!).sort();
    expect(dates.at(-1)! <= "2026-11-24").toBe(true);
    expect(dates.at(-1)! >= "2026-11-01").toBe(true);
    expect(dates[0]! >= "2023-11-26").toBe(true);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const latest = generateSampleCsv(2000).trim().split("\n").slice(1).map((l) => l.split(",")[0]!).sort().at(-1)!;
    const twoWeeksBefore = new Date(Date.now() - 15 * 86_400_000).toISOString().slice(0, 10);
    expect(latest <= yesterday && latest >= twoWeeksBefore).toBe(true);
  });

  it("uses ISO dates and plain numbers", () => {
    const row = generateSampleCsv(5).split("\n")[1]!.split(",");
    expect(row[0]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(row[7]).toMatch(/^\d+\.\d{2}$/);
    expect(["true", "false"]).toContain(row[8]);
  });
});
