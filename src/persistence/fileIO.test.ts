import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import { serializeReport } from "../document/serialize";
import { readReportFile, reportFileName, slugifyReportName } from "./fileIO";

describe("slugifyReportName & reportFileName", () => {
  it("normalizes report names into clean kebab-case slugs", () => {
    expect(slugifyReportName("Q4 Sales Report (2024)!")).toBe("q4-sales-report-2024");
    expect(slugifyReportName("  Café & Résumé  ")).toBe("cafe-resume");
    expect(slugifyReportName("My__Report---Name")).toBe("my-report-name");
  });

  it("falls back to untitled-report for blank or symbol-only names", () => {
    expect(slugifyReportName("")).toBe("untitled-report");
    expect(slugifyReportName("   --- !!!  ")).toBe("untitled-report");
  });

  it("appends .querycast.json extension", () => {
    expect(reportFileName("Executive KPIs")).toBe("executive-kpis.querycast.json");
    expect(reportFileName("")).toBe("untitled-report.querycast.json");
  });
});

describe("readReportFile", () => {
  it("parses a valid serialized report File", async () => {
    const report = createEmptyReport("Monthly Metrics");
    const json = serializeReport(report);
    const file = new File([json], reportFileName(report.name), {
      type: "application/json",
    });

    const res = await readReportFile(file);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected valid report");
    expect(res.report).toEqual(report);
  });

  it("returns an error result for invalid JSON", async () => {
    const file = new File(["{not valid json"], "broken.querycast.json", {
      type: "application/json",
    });

    const res = await readReportFile(file);
    expect(res.ok).toBe(false);
    if (res.ok) throw new Error("expected parse error");
    expect(res.error).toContain("Invalid JSON");
  });

  it("returns an error result for schema-invalid report JSON", async () => {
    const file = new File([JSON.stringify({ version: 1, id: "" })], "bad.querycast.json", {
      type: "application/json",
    });

    const res = await readReportFile(file);
    expect(res.ok).toBe(false);
  });
});
