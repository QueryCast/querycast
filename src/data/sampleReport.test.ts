import { readFileSync } from "node:fs";
import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import { isDataWidget } from "../document/selectors";
import { parseReport, serializeReport } from "../document/serialize";
import { inferFields } from "./infer";
import { layOutSampleReport, shiftOrderDates } from "./sampleReport";

const csv = readFileSync(new URL("./sampleOrders.csv", import.meta.url), "utf8");

describe("shiftOrderDates", () => {
  it("ends the orders in the week before today and keeps their weekdays", () => {
    const shifted = shiftOrderDates(csv, new Date(2027, 2, 10));
    const firstBefore = csv.split("\n")[1]!.slice(0, 10);
    const firstAfter = shifted.split("\n")[1]!.slice(0, 10);
    const last = shifted.trimEnd().split("\n").at(-1)!.slice(0, 10);
    expect(last >= "2027-03-03" && last <= "2027-03-09").toBe(true);
    expect(new Date(firstAfter).getUTCDay()).toBe(new Date(firstBefore).getUTCDay());
    expect(shifted.split("\n").length).toBe(csv.split("\n").length);
  });
});

describe("layOutSampleReport", () => {
  it("builds a valid report from the fields inferred from the bundled orders", () => {
    const [header, ...rows] = csv.trimEnd().split("\n");
    const headers = header!.split(",");
    const columns = headers.map((_, i) => rows.slice(0, 500).map((r) => r.split(",")[i] ?? null));
    const fields = inferFields(headers, columns);
    const base = createEmptyReport();
    const report = produce(base, (r) => {
      r.dataSources.push({ id: "orders", name: "Sample orders", kind: "csv", fileName: "sample-orders.csv", fields });
      layOutSampleReport(r, "orders");
    });

    const parsed = parseReport(serializeReport(report));
    if (!parsed.ok) throw new Error(parsed.error);
    const widgets = parsed.report.pages[0]!.widgets.filter(isDataWidget);
    expect(widgets.map((w) => w.type).sort()).toEqual(
      ["bar", "daterange", "dropdown", "filledMap", "line", "scorecard", "scorecard", "scorecard", "scorecard", "table", "treemap"].sort(),
    );
  });
});
