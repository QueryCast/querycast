/** A report as an AI tool reads it: the document's own shape, less what only the app needs. */
import { markdownFromBlocks } from "../../src/document/markdown";
import { isDataWidget } from "../../src/document/selectors";
import type { DataSource, Field, Page, Report, Widget } from "../../src/document/types";
import { autoTitle } from "../../src/widgets/title";

/** Past this, a report is read a page at a time. */
const WHOLE_REPORT_CHARS = 60_000;

const fieldView = ({ id, name, type, role, semantic, description, formula, defaultAgg, numberFormat, currency }: Field) => ({
  id,
  ...(name !== id && { name }),
  type,
  role,
  ...(semantic && { semantic }),
  ...(description && { description }),
  ...(formula !== undefined && { formula }),
  ...(defaultAgg && { defaultAgg }),
  ...(numberFormat && { numberFormat }),
  ...(currency && { currency }),
});

const KIND_NAMES: Record<DataSource["kind"], string> = { csv: "file", sheets: "Google Sheet", bigquery: "BigQuery", postgres: "PostgreSQL", clickhouse: "ClickHouse", mysql: "MySQL", motherduck: "MotherDuck" };

export const sourceView = (ds: DataSource) => ({
  id: ds.id,
  name: ds.name,
  ...(ds.description && { description: ds.description }),
  kind: KIND_NAMES[ds.kind],
  ...(ds.rowCount !== undefined && { rowCount: ds.rowCount }),
  fields: ds.fields.map(fieldView),
  ...(ds.parameters?.length && { parameters: ds.parameters }),
});

function widgetView(widget: Widget) {
  if (isDataWidget(widget) || !widget.text) return widget;
  const { text: { blocks, ...look }, ...rest } = widget;
  return { ...rest, markdown: markdownFromBlocks(blocks), ...(Object.keys(look).length > 0 && { text: look }) };
}

function outline(report: Report, page: Page) {
  const fieldsOf = (id: string) => report.dataSources.find((ds) => ds.id === id)?.fields ?? [];
  return {
    ...page,
    widgets: page.widgets.map((widget) =>
      isDataWidget(widget)
        ? { id: widget.id, type: widget.type, title: widget.style.title || autoTitle(widget, fieldsOf(widget.dataSourceId)) }
        : { id: widget.id, kind: widget.kind },
    ),
  };
}

export function reportView(report: Report, pageId?: string) {
  const { version: _version, id: _id, dataSources, pages, theme, ...rest } = report;
  const whole = (page: Page) => ({ ...page, widgets: page.widgets.map(widgetView) });
  const shared = { ...rest, theme: { id: theme.id, name: theme.name, palette: theme.palette }, dataSources: dataSources.map(sourceView) };
  if (pageId === undefined) {
    const full = { ...shared, pages: pages.map(whole) };
    if (JSON.stringify(full).length <= WHOLE_REPORT_CHARS) return full;
    return { ...shared, pages: pages.map((page) => outline(report, page)), note: "This report is long, so each page lists only its widgets' titles. Read a page with pageId to see how its widgets are set up." };
  }
  return { ...shared, pages: pages.map((page) => (page.id === pageId ? whole(page) : { id: page.id, name: page.name })) };
}
