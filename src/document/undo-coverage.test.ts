import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DECORATION_PRESETS } from "./decorations";
import { changeControlDataSource, changeControlField, deleteWidget, duplicateWidget, insertControl, insertDecoration, insertImage, nudgeWidget } from "../widgets/actions";
import { removeSlot } from "../widgets/querySpec";
import { removeMetricStyle } from "../widgets/metricStyle";
import { setAreaStacking } from "../components/panel/StyleTab";
import { applyAxisRangeEdit } from "../components/panel/style/AxisRangeSection";
import { setComboSeries } from "../components/panel/style/ComboSeriesSection";
import { referenceLineEdits } from "../components/panel/style/ReferenceLinesSection";
import { createEmptyReport, createPage } from "./factory";
import { useUiStore } from "../ui/store";
import { useDocumentStore } from "./store";
import { themeById } from "./themes";
import type { DataSource, DataWidget, Widget } from "./types";

const doc = useDocumentStore.getState;
const source: DataSource = {
  id: "csv",
  kind: "csv",
  name: "Sales",
  fileName: "sales.csv",
  fields: [{ id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" }],
};
const chart: Widget = {
  id: "bar",
  type: "bar",
  dataSourceId: source.id,
  layout: { x: 0, y: 0, w: 8, h: 6 },
  query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "*", agg: "count" }], filters: [], sort: [] },
  style: {},
};
const control: Widget = { ...chart, id: "dropdown", type: "dropdown", layout: { ...chart.layout, x: 8 } };
const decoration: Widget = { id: "box", kind: "shape", layout: { x: 2, y: 2, w: 6, h: 4 } };
const lineId = "rule";
const rule: Widget = { id: lineId, kind: "line", layout: { x: 0, y: 14, w: 24, h: 1 }, line: { form: "line", color: "border", width: 1 } };
const textId = "title";
const textBox: Widget = { id: textId, kind: "text", layout: { x: 0, y: 0, w: 12, h: 3 }, text: { blocks: [{ type: "paragraph", runs: [{ text: "Title" }] }] } };
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PIXEL_WEBP = PIXEL.replace("image/png", "image/webp");
const photo: Widget = { id: "photo", kind: "image", layout: { x: 12, y: 14, w: 6, h: 6 }, image: { fileId: "img_photo1", fit: "fit", alt: "" } };
const firstPage = () => doc().report.pages[0]!.id;

describe("document history coverage", () => {
  beforeEach(() => {
    const report = createEmptyReport();
    report.dataSources.push(source);
    report.pages[0]!.widgets = [chart, control, decoration, rule, textBox, photo];
    report.pages.push(createPage("Details"));
    doc().loadReport(report);
    vi.stubGlobal("requestAnimationFrame", () => 0);
  });
  afterEach(() => vi.unstubAllGlobals());

  const edits: [string, () => unknown][] = [
    ["apply a recipe", () => doc().apply((report) => { report.name = "Updated"; })],
    ["rename report", () => doc().setReportName("Revenue")],
    ["change theme", () => doc().setTheme(themeById("midnight"))],
    ["change page width", () => doc().setPageWidth("full")],
    ["change page navigation", () => doc().setNavigation("left")],
    ["hide page in view mode", () => doc().setPageHidden(doc().report.pages[1]!.id, true)],
    ["reorder decoration z-order", () => doc().setDecorationOrder(decoration.id, "front")],
    ["lock widgets", () => doc().setLocked([chart.id, decoration.id], true)],
    ["group widgets", () => doc().groupWidgets([chart.id, decoration.id])],
    ["apply multi-widget layouts", () => doc().applyLayouts(firstPage(), { [chart.id]: { ...chart.layout, x: 2 }, [control.id]: { ...control.layout, x: 10 } })],
    ["show a control on every page", () => doc().setReportControl(control.id, null)],
    ["paste style onto widget", () => doc().pasteStyle({ kind: "text", color: "accent" }, [textId])],
    ["paste widgets onto page", () => doc().pasteWidgets(doc().report.pages[1]!.id, [chart, decoration])],
    ["change calendar settings", () => doc().setCalendar({ fiscalYearStartMonth: 7, weekStart: "sunday" })],
    ["add data source", () => doc().addDataSource({ ...source, id: "other" })],
    ["edit data source", () => doc().updateDataSource(source.id, { name: "Orders" })],
    ["edit field type", () => doc().updateField(source.id, "region", { type: "number", typeOverridden: true })],
    ["edit field properties", () => doc().updateField(source.id, "region", { name: "Market" })],
    ["pick a semantic field type", () => doc().updateField(source.id, "region", { semantic: "country", typeOverridden: true })],
    ["pick a currency type with its code", () => doc().updateField(source.id, "region", { type: "number", semantic: "currency", currency: "AUD", typeOverridden: true })],
    ["edit a field description", () => doc().updateField(source.id, "region", { description: "Sales region" }, { coalesceKey: "field:region:description" })],
    ["refresh fields", () => doc().replaceFields(source.id, [])],
    ["delete data source and its widgets", () => doc().removeDataSource(source.id)],
    ["add page", () => doc().addPage()],
    ["rename page", () => doc().renamePage(firstPage(), "Overview")],
    ["delete page", () => doc().removePage(firstPage())],
    ["add widget", () => doc().addWidget(firstPage(), { ...chart, id: "new" })],
    ["add a fixed-size list", () => insertControl("fixedlist", { dataSourceId: source.id })],
    ["duplicate widget", () => duplicateWidget(chart.id)],
    ["delete widget", () => deleteWidget(chart.id)],
    ["add decoration", () => doc().addWidget(firstPage(), { id: "line", kind: "line", layout: { x: 0, y: 12, w: 12, h: 1 } })],
    ["duplicate decoration", () => duplicateWidget(decoration.id)],
    ["delete decoration", () => deleteWidget(decoration.id)],
    ...DECORATION_PRESETS.map((preset): [string, () => unknown] => [`add ${preset} from the Add menu`, () => insertDecoration(preset)]),
    ["edit shape colours", () => doc().updateDecoration(decoration.id, (d) => { d.shape = { form: "rectangle", fill: "palette:1", border: "#ff0000", borderWidth: 2, radius: 4 }; })],
    ["edit line style", () => doc().updateDecoration(lineId, (d) => { d.line = { form: "arrow", color: "accent", width: 4 }; })],
    ["edit text decoration content", () => doc().updateDecoration(textId, (d) => { d.text = { blocks: [{ type: "heading", level: 1, align: "center", runs: [{ text: "Q4", bold: true }] }], color: "accent" }; })],
    ["add an image", () => insertImage({ fileId: "img_logo1", fit: "fit", alt: "Logo" }, { width: 600, height: 300 })],
    ["add an embedded image", () => insertImage({ src: PIXEL, fit: "fit", alt: "Logo" }, { width: 600, height: 300 })],
    ["replace an image with a new file", () => doc().updateDecoration(photo.id, (d) => { d.image = { fit: d.image!.fit, alt: d.image!.alt, fileId: "img_photo2" }; })],
    ["replace an image with an embedded url", () => doc().updateDecoration(photo.id, (d) => { d.image = { fit: d.image!.fit, alt: d.image!.alt, src: PIXEL_WEBP }; })],
    ["edit image fit", () => doc().updateDecoration(photo.id, (d) => { d.image = { ...d.image!, fit: "fill" }; })],
    ["edit image alt text", () => doc().updateDecoration(photo.id, (d) => { d.image = { ...d.image!, alt: "Team photo" }; })],
    ["duplicate an image", () => duplicateWidget(photo.id)],
    ["delete an image", () => deleteWidget(photo.id)],
    ["nudge decoration", () => nudgeWidget(decoration.id, 1, 0)],
    ["move decoration under a data widget", () => doc().setLayouts(firstPage(), { [decoration.id]: { ...decoration.layout, x: 0, y: 0 } })],
    ["drag and push widgets", () => doc().setLayouts(firstPage(), {
      [chart.id]: { ...chart.layout, x: 1 },
      [control.id]: { ...control.layout, y: 6 },
    })],
    ["resize widget", () => doc().setLayouts(firstPage(), { [chart.id]: { ...chart.layout, h: 8 } })],
    ["nudge widget", () => nudgeWidget(chart.id, 1, 0)],
    ["edit widget query", () => doc().updateWidget(chart.id, (widget) => { widget.query.limit = 20; })],
    ["edit multi-column sort", () => doc().updateWidget(chart.id, (widget) => {
      widget.query.sort = [{ column: "d0", dir: "asc" }, { column: "m0", dir: "desc" }];
    })],
    ["add breakdown dimension", () => doc().updateWidget(chart.id, (widget) => {
      widget.query.dimensions.push({ fieldId: "region" });
    })],
    ["set breakdown Top N", () => doc().updateWidget(chart.id, (widget) => {
      widget.query.dimensions.push({ fieldId: "region" });
      widget.query.breakdownLimit = 5;
    }, "breakdownLimit")],
    ["turn on breakdown Others", () => doc().updateWidget(chart.id, (widget) => {
      widget.query.breakdownOthers = true;
    })],
    ["remove main dimension of a breakdown chart", () => doc().updateWidget(chart.id, (widget) => {
      widget.query.dimensions.push({ fieldId: "region" });
      removeSlot(widget.query, "d", 0, { breakdown: true });
    })],
    ["edit widget date range dimension", () => doc().updateWidget(chart.id, (widget) => { widget.dateRangeDimension = "ordered"; })],
    ["edit widget date range", () => doc().updateWidget(chart.id, (widget) => {
      widget.dateRange = { kind: "relative", preset: "last30" };
    })],
    ["edit widget comparison", () => doc().updateWidget(chart.id, (widget) => { widget.comparison = "previousYear"; })],
    ["edit scorecard delta display", () => doc().updateWidget(chart.id, (widget) => { widget.style.deltaDisplay = "both"; })],
    ["edit table comparison display", () => doc().updateWidget(chart.id, (widget) => { widget.style.comparisonDisplay = "deltaAndPercent"; })],
    ["edit lower is better", () => doc().updateWidget(chart.id, (widget) => { widget.style.lowerIsBetter = true; })],
    ["toggle scorecard sparkline", () => doc().updateWidget(chart.id, (widget) => { widget.style.showSparkline = true; })],
    ["edit widget style", () => doc().updateWidget(chart.id, (widget) => { widget.style.title = "Orders"; })],
    ["toggle table totals row", () => doc().updateWidget(chart.id, (widget) => { widget.style.showTotals = true; })],
    ["edit table heatmap", () => doc().updateWidget(chart.id, (widget) => {
      widget.style.heatmaps = [{ field: { fieldId: "revenue", agg: "sum" }, low: "surface", high: "accent" }];
    })],
    ["set table page size", () => doc().updateWidget(chart.id, (widget) => { widget.style.pageSize = 25; })],
    ["move the legend", () => doc().updateWidget(chart.id, (widget) => { widget.style.legendPosition = "bottom"; })],
    ["turn on a log scale", () => doc().updateWidget(chart.id, (widget) => { widget.style.logScale = true; })],
    ["pick a missing-data policy", () => doc().updateWidget(chart.id, (widget) => { widget.style.missingData = "zero"; })],
    ["add a trend line", () => doc().updateWidget(chart.id, (widget) => { widget.style.trendLine = { kind: "movingAverage", period: 14 }; })],
    ["add a secondary sort", () => doc().updateWidget(chart.id, (widget) => {
      widget.query.sort = [{ column: "m0", dir: "desc" }, { column: "d0", dir: "asc" }];
    })],
    ["change to a pivot table with a column dimension", () => doc().updateWidget(chart.id, (widget) => {
      widget.type = "pivot";
      widget.query.dimensions.push({ fieldId: "region" });
      widget.query.pivotColumns = 1;
      widget.query.columnLimit = 12;
    })],
    ["turn off pivot totals", () => doc().updateWidget(chart.id, (widget) => {
      widget.style.pivotRowTotals = false;
      widget.style.pivotColumnTotals = false;
    })],
    ["edit gauge range and bands", () => doc().updateWidget(chart.id, (widget) => {
      Object.assign(widget.style, { gaugeDisplay: "bullet", gaugeMin: 0, gaugeMax: 100, gaugeBands: [{ to: 50, color: "negative" }] });
    }, "gaugeMax")],
    ["set a fixed gauge target", () => doc().updateWidget(chart.id, (widget) => { widget.style.gaugeTarget = 120; }, "gauge:target")],
    ["pick a heatmap colour scale", () => doc().updateWidget(chart.id, (widget) => { widget.style.heatmapScale = "diverging"; })],
    ["pick a map", () => doc().updateWidget(chart.id, (widget) => { widget.style.mapScope = "AU"; })],
    ["hide the waterfall total", () => doc().updateWidget(chart.id, (widget) => { widget.style.waterfallTotal = false; })],
    ["add an area chart", () => doc().addWidget(firstPage(), { ...chart, id: "area", type: "area" })],
    ["add a scatter chart", () => doc().addWidget(firstPage(), { ...chart, id: "scatter", type: "scatter" })],
    ["set 100% stacking on an area chart", () => doc().updateWidget(chart.id, (widget) => {
      widget.type = "area";
      setAreaStacking(widget.style, "percent");
    })],
    ["draw a combo metric as bars on the left axis", () => doc().updateWidget(chart.id, (widget) => {
      widget.type = "combo";
      setComboSeries(widget.style, 1, { type: "bar", axis: "left" });
    })],
    ["add a reference line", () => doc().updateWidget(chart.id, (widget) => referenceLineEdits.add(widget.style))],
    ["type a reference line value", () => doc().updateWidget(chart.id, (widget) => {
      widget.style.referenceLines = [{ kind: "constant", value: 5000, label: "Target" }];
    }, "ref:0:value")],
    ["fix an axis range", () => doc().updateWidget(chart.id, (widget) => {
      applyAxisRangeEdit(widget.style, { min: "axisMin", max: "axisMax" }, { min: 0, max: 100 });
    }, "axis:axisMin:max")],
    ["remove a metric with its reference line", () => doc().updateWidget(chart.id, (widget) => {
      widget.style.referenceLines = [{ kind: "average" }];
      const count = widget.query.metrics.length;
      removeSlot(widget.query, "m", 0);
      removeMetricStyle(widget, 0, count);
    })],
    ["save control default", () => doc().updateWidget(control.id, (widget) => {
      widget.defaultFilter = { kind: "in", dimension: { fieldId: "region" }, values: ["West"] };
    })],
    ["edit control URL name", () => doc().updateWidget(control.id, (widget) => {
      widget.urlName = "sales_region";
    })],
    ["change control field", () => changeControlField(control.id, "country")],
    ["configure drill", () => doc().updateWidget(chart.id, (widget) => {
      widget.drill = { hierarchy: [{ fieldId: "region" }, { fieldId: "region" }] };
    })],
  ];

  test.each(edits)("%s undoes and redoes in one step", async (_name, edit) => {
    const before = structuredClone(doc().report);
    await edit();
    const after = structuredClone(doc().report);
    expect(after).not.toStrictEqual(before);
    expect(doc().history.past).toHaveLength(1);

    doc().undo();
    expect(doc().report).toStrictEqual(before);
    expect(doc().canUndo).toBe(false);

    doc().redo();
    expect(doc().report).toStrictEqual(after);
    expect(doc().canRedo).toBe(false);
  });

  test("a calendar patch equal to the current settings records no undo step", () => {
    const { calendar: _calendar, ...withoutCalendar } = doc().report;
    doc().loadReport(withoutCalendar);
    doc().setCalendar({ fiscalYearStartMonth: 1, weekStart: "monday" });
    expect(doc().report.calendar).toBeUndefined();
    expect(doc().history.past).toHaveLength(0);
  });

  test("a decoration has no data source, so deleting a data source keeps it", () => {
    doc().removeDataSource(source.id);
    expect(doc().report.pages[0]!.widgets).toStrictEqual([decoration, rule, textBox, photo]);
  });

  test("an added image keeps its content, is shaped like the picture and is selected", () => {
    const id = insertImage({ src: PIXEL, fit: "fill", alt: "Banner" }, { width: 1600, height: 300 })!;
    const added = doc().report.pages[0]!.widgets.find((w) => w.id === id);
    expect(added).toMatchObject({ kind: "image", image: { src: PIXEL, fit: "fill", alt: "Banner" } });
    expect(added!.layout.w).toBeGreaterThan(added!.layout.h);
    expect(useUiStore.getState().selectedWidgetId).toBe(id);
  });

  test("typing alt text coalesces into one undo step", () => {
    const before = structuredClone(doc().report);
    for (const alt of ["T", "Te", "Tea", "Team"]) {
      doc().updateDecoration(photo.id, (d) => { d.image = { ...d.image!, alt }; }, "alt");
    }
    expect(doc().history.past).toHaveLength(1);
    doc().undo();
    expect(doc().report).toStrictEqual(before);
  });

  test("typing a field description, or a currency code, coalesces into one undo step each", () => {
    const before = structuredClone(doc().report);
    for (const description of ["S", "Sa", "Sales", "Sales region"]) {
      doc().updateField(source.id, "region", { description }, { coalesceKey: "field:region:description" });
    }
    expect(doc().history.past).toHaveLength(1);
    for (const currency of ["A", "AU", "AUD"]) {
      doc().updateField(source.id, "region", { currency }, { coalesceKey: "field:region:currency" });
    }
    expect(doc().history.past).toHaveLength(2);
    doc().updateField(source.id, "region", { description: undefined });
    expect(doc().report.dataSources[0]!.fields[0]).not.toHaveProperty("description");
    doc().undo();
    doc().undo();
    doc().undo();
    expect(doc().report).toStrictEqual(before);
  });

  test("typing a fixed gauge target coalesces into one undo step", () => {
    const before = structuredClone(doc().report);
    for (const target of [1, 12, 120]) {
      doc().updateWidget(chart.id, (widget) => { widget.style.gaugeTarget = target; }, "gauge:target");
    }
    expect(doc().history.past).toHaveLength(1);
    expect((doc().report.pages[0]!.widgets.find((w) => w.id === chart.id) as DataWidget).style.gaugeTarget).toBe(120);
    doc().undo();
    expect(doc().report).toStrictEqual(before);
  });

  test("data-widget edits skip decorations", () => {
    const before = structuredClone(doc().report);
    doc().updateWidget(decoration.id, (widget) => { widget.style.title = "nope"; });
    expect(doc().report).toStrictEqual(before);
    expect(doc().canUndo).toBe(false);
  });

  test("data-widget edits do not apply to a decoration, and decoration edits skip data widgets", () => {
    const before = structuredClone(doc().report);
    doc().updateDecoration(chart.id, (d) => { d.shape = { form: "ellipse", fill: "accent", border: "accent", borderWidth: 1, radius: 0 }; });
    expect(doc().report).toStrictEqual(before);
    expect(doc().canUndo).toBe(false);
  });

  test("dragging a colour picker coalesces into one undo step", () => {
    const before = structuredClone(doc().report);
    for (const fill of ["#111111", "#222222", "#333333"]) {
      doc().updateDecoration(decoration.id, (d) => { d.shape = { form: "rectangle", fill, border: "border", borderWidth: 1, radius: 8 }; }, "fill");
    }
    expect(doc().history.past).toHaveLength(1);
    doc().undo();
    expect(doc().report).toStrictEqual(before);
  });

  test("a shape from the Add menu may overlap a chart, but never moves data widgets", () => {
    const charts = structuredClone(doc().report.pages[0]!.widgets.filter((w) => "type" in w));
    const id = insertDecoration("rectangle")!;
    const page = doc().report.pages[0]!;
    expect(page.widgets.find((w) => w.id === id)).toMatchObject({ kind: "shape" });
    expect(page.widgets.filter((w) => "type" in w)).toStrictEqual(charts);
  });

  test("opening or starting a report resets the history", () => {
    doc().setReportName("Edited");
    const imported = createEmptyReport("Imported");
    doc().loadReport(imported);
    expect(doc().report).toStrictEqual(imported);
    expect(doc().canUndo).toBe(false);

    doc().setReportName("Edited again");
    doc().undo();
    expect(doc().canRedo).toBe(true);
    doc().newReport();
    expect(doc().report.dataSources).toEqual([]);
    expect(doc().canUndo).toBe(false);
    expect(doc().canRedo).toBe(false);
  });

  test("inserting controls assigns field-name slugs unique across all pages of the report", async () => {
    useUiStore.getState().setActivePage(doc().report.pages[0]!.id);
    const firstId = await insertControl("dropdown", { dataSourceId: source.id });
    const first = doc().report.pages[0]!.widgets.find((w) => w.id === firstId);
    expect(first && "urlName" in first ? first.urlName : undefined).toBe("region");

    useUiStore.getState().setActivePage(doc().report.pages[1]!.id);
    const secondId = await insertControl("multiselect", { dataSourceId: source.id });
    const second = doc().report.pages[1]!.widgets.find((w) => w.id === secondId);
    expect(second && "urlName" in second ? second.urlName : undefined).toBe("region_2");

    const dupNamedId = duplicateWidget(firstId!);
    const dupNamed = doc().report.pages[0]!.widgets.find((w) => w.id === dupNamedId);
    expect(dupNamed && "urlName" in dupNamed ? dupNamed.urlName : undefined).toBe("region_3");

    const dupUnnamedId = duplicateWidget(control.id);
    const dupUnnamed = doc().report.pages[0]!.widgets.find((w) => w.id === dupUnnamedId);
    expect(dupUnnamed && "urlName" in dupUnnamed ? dupUnnamed.urlName : undefined).toBeUndefined();
  });

  test("changing a control's field updates auto-derived URL names in one undo step, preserves custom ones and leaves legacy controls unnamed", async () => {
    const report = createEmptyReport();
    const multiFieldSource: DataSource = {
      ...source,
      fields: [
        { id: "region", sourceName: "region", name: "Region", type: "text", role: "dimension" },
        { id: "country", sourceName: "country", name: "Country", type: "text", role: "dimension" },
      ],
    };
    report.dataSources.push(multiFieldSource);
    report.pages[0]!.widgets = [control];
    doc().loadReport(report);
    useUiStore.getState().setActivePage(doc().report.pages[0]!.id);
    const firstId = (await insertControl("dropdown", { dataSourceId: multiFieldSource.id }))!;
    const secondId = (await insertControl("multiselect", { dataSourceId: multiFieldSource.id }))!;
    const widgetById = (id: string) =>
      doc().report.pages.flatMap((p) => p.widgets).find((w) => w.id === id) as DataWidget | undefined;
    expect(widgetById(firstId)?.urlName).toBe("country");
    expect(widgetById(secondId)?.urlName).toBe("region");

    const beforeSteps = doc().history.past.length;
    changeControlField(firstId, "region");
    expect(doc().history.past.length).toBe(beforeSteps + 1);
    expect(widgetById(firstId)?.query.dimensions[0]?.fieldId).toBe("region");
    expect(widgetById(firstId)?.urlName).toBe("region_2");

    changeControlField(firstId, "country");
    expect(widgetById(firstId)?.urlName).toBe("country");

    doc().undo();
    expect(widgetById(firstId)?.query.dimensions[0]?.fieldId).toBe("region");
    expect(widgetById(firstId)?.urlName).toBe("region_2");
    doc().undo();
    expect(widgetById(firstId)?.query.dimensions[0]?.fieldId).toBe("country");
    expect(widgetById(firstId)?.urlName).toBe("country");

    doc().updateWidget(firstId, (w) => {
      w.urlName = "market";
    });
    changeControlField(firstId, "region");
    expect(widgetById(firstId)?.query.dimensions[0]?.fieldId).toBe("region");
    expect(widgetById(firstId)?.urlName).toBe("market");

    expect(widgetById(control.id)?.urlName).toBeUndefined();
    changeControlField(control.id, "country");
    expect(widgetById(control.id)?.query.dimensions[0]?.fieldId).toBe("country");
    expect(widgetById(control.id)?.urlName).toBeUndefined();

    const otherSource: DataSource = {
      id: "csv2",
      kind: "csv",
      name: "Orders",
      fileName: "orders.csv",
      fields: [{ id: "channel", sourceName: "channel", name: "Channel", type: "text", role: "dimension" }],
    };
    doc().addDataSource(otherSource);
    const stepsBeforeSource = doc().history.past.length;
    changeControlDataSource(secondId, otherSource.id);
    expect(doc().history.past.length).toBe(stepsBeforeSource + 1);
    expect(widgetById(secondId)?.dataSourceId).toBe(otherSource.id);
    expect(widgetById(secondId)?.urlName).toBe("channel");
    doc().undo();
    expect(widgetById(secondId)?.dataSourceId).toBe(multiFieldSource.id);
    expect(widgetById(secondId)?.urlName).toBe("region");
  });
});
