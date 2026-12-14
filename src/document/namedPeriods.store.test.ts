import { beforeEach, describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "./factory";
import { dataWidgetsOf } from "./selectors";
import { parseReport, serializeReport } from "./serialize";
import { useDocumentStore } from "./store";
import type { DataSource, DataWidget, NamedPeriod } from "./types";

const doc = useDocumentStore.getState;

const source: DataSource = {
  id: "ds1",
  kind: "csv",
  name: "Sales",
  fileName: "sales.csv",
  fields: [
    { id: "ordered", sourceName: "ordered", name: "Order date", type: "date", role: "dimension" },
    { id: "amount", sourceName: "amount", name: "Amount", type: "number", role: "metric" },
  ],
};

const promo: NamedPeriod = { id: "p_promo", name: "Promo season", from: "2026-03-01", to: "2026-05-31" };
const winter: NamedPeriod = { id: "p_winter", name: "Winter sale", from: "2026-06-01", to: "2026-08-31" };

const makeScorecard = (id: string, dateRange?: DataWidget["dateRange"]): DataWidget => ({
  id,
  type: "scorecard",
  dataSourceId: source.id,
  layout: { x: 0, y: 0, w: 8, h: 4 },
  query: { dimensions: [], metrics: [{ fieldId: "amount", agg: "sum" }], filters: [], sort: [] },
  style: {},
  ...(dateRange && { dateRange }),
});

const makeDateControl = (id: string, defaultDateRange?: DataWidget["defaultDateRange"]): DataWidget => ({
  id,
  type: "daterange",
  dataSourceId: source.id,
  layout: { x: 8, y: 0, w: 12, h: 3 },
  query: { dimensions: [{ fieldId: "ordered" }], metrics: [], filters: [], sort: [] },
  style: {},
  ...(defaultDateRange && { defaultDateRange }),
});

describe("named periods store actions and undo", () => {
  beforeEach(() => {
    const report = createEmptyReport("Named Periods Test");
    report.dataSources.push(source);
    report.pages[0]!.widgets = [
      makeScorecard("card1"),
      makeDateControl("ctl1"),
    ];
    report.pages.push(createPage("Page 2"));
    doc().loadReport(report);
  });

  it("addNamedPeriod adds a period in one undo step and undo removes the key", () => {
    const before = structuredClone(doc().report);
    expect("namedPeriods" in before).toBe(false);

    doc().addNamedPeriod(promo);
    expect(doc().history.past).toHaveLength(1);
    expect(doc().report.namedPeriods).toEqual([promo]);

    doc().undo();
    expect(doc().report).toStrictEqual(before);
    expect("namedPeriods" in doc().report).toBe(false);

    doc().redo();
    expect(doc().report.namedPeriods).toEqual([promo]);
  });

  it("updateNamedPeriod edits a period in one undo step and ignores no-op updates", () => {
    doc().addNamedPeriod(promo);
    const afterAdd = structuredClone(doc().report);

    doc().updateNamedPeriod(promo.id, { ...promo });
    expect(doc().history.past).toHaveLength(1);

    doc().updateNamedPeriod(promo.id, { id: promo.id, name: "Spring promo", from: "2026-03-15", to: "2026-06-15" });
    expect(doc().history.past).toHaveLength(2);
    expect(doc().report.namedPeriods).toEqual([
      { id: promo.id, name: "Spring promo", from: "2026-03-15", to: "2026-06-15" },
    ]);

    doc().undo();
    expect(doc().report).toStrictEqual(afterAdd);
  });

  it("removeNamedPeriod converts chart dateRange and control defaultDateRange to fixed ranges in one undo step", () => {
    doc().addNamedPeriod(promo);
    doc().addNamedPeriod(winter);
    doc().updateWidget("card1", (w) => {
      w.dateRange = { kind: "named", periodId: promo.id };
    });
    doc().updateWidget("ctl1", (w) => {
      w.defaultDateRange = { kind: "named", periodId: promo.id };
    });
    doc().addWidget(doc().report.pages[1]!.id, makeScorecard("card2", { kind: "named", periodId: winter.id }));

    const beforeDelete = structuredClone(doc().report);
    const stepsBefore = doc().history.past.length;

    doc().removeNamedPeriod(promo.id);
    expect(doc().history.past).toHaveLength(stepsBefore + 1);
    expect(doc().report.namedPeriods).toEqual([winter]);

    const [card1, ctl1] = dataWidgetsOf(doc().report.pages[0]!);
    expect(card1?.dateRange).toEqual({ kind: "fixed", from: promo.from, to: promo.to });
    expect(ctl1?.defaultDateRange).toBeUndefined();
    expect(ctl1?.defaultFilter).toEqual({
      kind: "range",
      dimension: { fieldId: "ordered" },
      from: promo.from,
      to: promo.to,
    });
    expect(dataWidgetsOf(doc().report.pages[1]!)[0]?.dateRange).toEqual({ kind: "named", periodId: winter.id });

    expect(parseReport(serializeReport(doc().report)).ok).toBe(true);

    doc().undo();
    expect(doc().report).toStrictEqual(beforeDelete);
    const [restoredCard, restoredCtl] = dataWidgetsOf(doc().report.pages[0]!);
    expect(restoredCard?.dateRange).toEqual({ kind: "named", periodId: promo.id });
    expect(restoredCtl?.defaultDateRange).toEqual({ kind: "named", periodId: promo.id });
    expect(restoredCtl?.defaultFilter).toBeUndefined();

    doc().redo();
    expect(doc().report.namedPeriods).toEqual([winter]);
    expect(dataWidgetsOf(doc().report.pages[0]!)[0]?.dateRange).toEqual({ kind: "fixed", from: promo.from, to: promo.to });
    expect(dataWidgetsOf(doc().report.pages[0]!)[1]?.defaultFilter).toEqual({
      kind: "range",
      dimension: { fieldId: "ordered" },
      from: promo.from,
      to: promo.to,
    });
  });

  it("deleting the last named period removes the namedPeriods key cleanly", () => {
    doc().addNamedPeriod(promo);
    doc().removeNamedPeriod(promo.id);
    expect("namedPeriods" in doc().report).toBe(false);
    expect(parseReport(serializeReport(doc().report)).ok).toBe(true);
  });

  it("removeNamedPeriod strips deleted ids from widget periodAnnotations in one undo step", () => {
    doc().addNamedPeriod(promo);
    doc().addNamedPeriod(winter);
    doc().updateWidget("card1", (w) => {
      w.style.periodAnnotations = [promo.id, winter.id];
    });
    const beforeDelete = structuredClone(doc().report);
    const stepsBefore = doc().history.past.length;

    doc().removeNamedPeriod(promo.id);
    expect(doc().history.past).toHaveLength(stepsBefore + 1);
    expect(dataWidgetsOf(doc().report.pages[0]!)[0]?.style.periodAnnotations).toEqual([winter.id]);
    expect(parseReport(serializeReport(doc().report)).ok).toBe(true);

    doc().removeNamedPeriod(winter.id);
    expect(dataWidgetsOf(doc().report.pages[0]!)[0]?.style.periodAnnotations).toBeUndefined();
    expect(parseReport(serializeReport(doc().report)).ok).toBe(true);

    doc().undo();
    doc().undo();
    expect(doc().report).toStrictEqual(beforeDelete);
  });

  it("pasteWidgets prunes deleted named period references from dateRange, defaultDateRange, and periodAnnotations", () => {
    doc().addNamedPeriod(promo);
    doc().updateWidget("card1", (w) => {
      w.dateRange = { kind: "named", periodId: promo.id };
      w.style.periodAnnotations = [promo.id];
    });
    doc().updateWidget("ctl1", (w) => {
      w.defaultDateRange = { kind: "named", periodId: promo.id };
    });
    const clipboard = structuredClone(dataWidgetsOf(doc().report.pages[0]!));

    doc().removeNamedPeriod(promo.id);
    const pastedIds = doc().pasteWidgets(doc().report.pages[0]!.id, clipboard);
    expect(pastedIds).toHaveLength(2);

    const pastedWidgets = dataWidgetsOf(doc().report.pages[0]!).filter((w) => pastedIds.includes(w.id));
    const pastedCard = pastedWidgets.find((w) => w.type === "scorecard");
    const pastedCtl = pastedWidgets.find((w) => w.type === "daterange");
    expect(pastedCard?.dateRange).toBeUndefined();
    expect(pastedCard?.style.periodAnnotations).toBeUndefined();
    expect(pastedCtl?.defaultDateRange).toBeUndefined();
    expect(parseReport(serializeReport(doc().report)).ok).toBe(true);
  });
});
