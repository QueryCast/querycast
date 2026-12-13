import { beforeEach, describe, expect, test } from "vitest";
import { createEmptyReport } from "./factory";
import { useDocumentStore } from "./store";
import type { DataSource, DataWidget, Parameter } from "./types";

const doc = useDocumentStore.getState;

const ds: DataSource = {
  id: "ds1",
  kind: "csv",
  name: "Sales",
  fileName: "sales.csv",
  fields: [
    { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  ],
};

const discount: Parameter = {
  id: "param_disc",
  name: "Discount",
  type: "number",
  defaultValue: 0,
  allowed: { kind: "range", min: 0, max: 1, step: 0.1 },
};

const paramControl: DataWidget = {
  id: "w_param",
  type: "parameter",
  dataSourceId: "ds1",
  layout: { x: 0, y: 0, w: 12, h: 3 },
  query: { dimensions: [], metrics: [], filters: [], sort: [] },
  style: { showTitle: true },
  parameterId: "param_disc",
};

describe("document store parameters", () => {
  beforeEach(() => {
    const report = createEmptyReport();
    report.dataSources = [ds];
    doc().loadReport(report);
  });

  test("addParameter, updateParameter, and removeParameter each undo and redo in one step", () => {
    const expectOneStep = (edit: () => void) => {
      const before = structuredClone(doc().report);
      const pastBefore = doc().history.past.length;
      edit();
      const after = structuredClone(doc().report);
      expect(after).not.toStrictEqual(before);
      expect(doc().history.past.length).toBe(pastBefore + 1);
      doc().undo();
      expect(doc().report).toStrictEqual(before);
      doc().redo();
      expect(doc().report).toStrictEqual(after);
    };

    expectOneStep(() => doc().addParameter("ds1", discount));
    expect(doc().report.dataSources[0]!.parameters).toStrictEqual([discount]);

    expectOneStep(() => doc().updateParameter("ds1", "param_disc", { ...discount, name: "Promo Discount", defaultValue: 0.1 }));
    expect(doc().report.dataSources[0]!.parameters?.[0]?.name).toBe("Promo Discount");
    expect(doc().report.dataSources[0]!.parameters?.[0]?.defaultValue).toBe(0.1);

    doc().addWidget(doc().report.pages[0]!.id, paramControl);
    expectOneStep(() => doc().removeParameter("ds1", "param_disc"));
    expect(doc().report.dataSources[0]).not.toHaveProperty("parameters");
    expect(doc().report.pages[0]!.widgets[0]).not.toHaveProperty("parameterId");
  });

  test("removeParameter is refused (no-op, no undo step) while a calculated field references it", () => {
    doc().addParameter("ds1", discount);
    doc().replaceFields("ds1", [
      ...ds.fields,
      { id: "net_rev", sourceName: "", name: "Net Revenue", type: "number", role: "metric", formula: "[revenue] * (1 - [@param_disc])" },
    ]);
    const before = structuredClone(doc().report);
    const pastBefore = doc().history.past.length;

    doc().removeParameter("ds1", "param_disc");
    expect(doc().history.past.length).toBe(pastBefore);
    expect(doc().report).toStrictEqual(before);
  });
});
