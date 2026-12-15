import { query } from "../data/duckdb";
import { runLiveQuery } from "../data/liveQuery";
import { useDataStatus } from "../data/status";
import { findDataWidget, resolvePage } from "../document/selectors";
import { useDocumentStore } from "../document/store";
import type { DataWidget } from "../document/types";
import { sqlSourceFor } from "../hooks/useSqlSource";
import { downloadBlob } from "../persistence/fileIO";
import { resolveCalendar, todayIso } from "../query/calendar";
import {
  liveQuerySchemaSignature,
  projectFieldsForQuery,
  projectParametersForQuery,
  projectWidgetForQuery,
  resolveSourceParameters,
  scopeWidgetInteraction,
  type LiveWidgetQueryRequest,
} from "../query/liveProtocol";
import type { QueryResult } from "../query/result";
import { appliedFilters, savedFilterPredicates } from "../query/savedFilters";
import { planWidget, widgetForDownload } from "../query/widgetData";
import { queriesOnServer, useUiStore } from "../ui/store";
import { widgetCsv } from "../widgets/csv";
import { autoTitle } from "../widgets/title";

export type WidgetDownload = { rows: number; truncated: boolean };

function fileName(widget: DataWidget, title: string): string {
  const base = (widget.style.title?.trim() || title).replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ").trim().slice(0, 100);
  return `${base || "data"}.csv`;
}

/** Downloads what the chart or table shows now (filters, drill level, date range), every page of a paged table. */
export async function downloadWidgetData(widgetId: string): Promise<WidgetDownload> {
  const report = useDocumentStore.getState().report;
  const ui = useUiStore.getState();
  const widget = findDataWidget(report, widgetId);
  const ds = report.dataSources.find((d) => d.id === widget?.dataSourceId);
  if (!widget || !ds) throw new Error("This chart has no data to download.");
  const state = useDataStatus.getState().sources[ds.id]?.state;
  if (state !== "ready") {
    throw new Error(state === "needs-file" || state === "none" ? "This chart's data isn't available." : "The data is still loading. Try again in a moment.");
  }

  const live = queriesOnServer(ds, ui);
  const calendar = resolveCalendar(report);
  const today = todayIso(undefined, calendar.timeZone);
  const pageId = resolvePage(report.pages, ui.activePageId)?.id ?? null;
  const savedFilters = savedFilterPredicates(appliedFilters(report, pageId, widget));
  const { filters, drill, metricChoice } = ui;
  const tableSort = widget.type === "table" && ui.mode === "view" && ui.tableSort[widget.id] !== undefined
    ? { [widget.id]: ui.tableSort[widget.id]! }
    : undefined;
  const interaction = { filters, drill, ...(tableSort && { tableSort }), ...(metricChoice && { metricChoice }) };
  const source = sqlSourceFor(ds, report.calendar, ui.parameters);
  if (!source) throw new Error("This chart has no data to download.");

  // Planned here for live sources too: it gives the shown column names and rejects what the dialect can't express.
  const plan = planWidget({
    widget: widgetForDownload(widget),
    source,
    calendar,
    interaction,
    today,
    savedFilters,
    ...(report.namedPeriods && { namedPeriods: report.namedPeriods }),
  });
  if (plan.kind === "error") throw new Error(plan.message);
  const main = plan.kind === "ready" || plan.kind === "anchor" ? plan.queries?.main : undefined;
  if (main === undefined || !("spec" in plan)) throw new Error("This chart has no data to download yet.");

  let result: QueryResult;
  if (live) {
    // Signed-in editors send their unsaved fields and parameters, like the chart's own query; the server ignores them from viewers.
    const draft = !ui.shareViewOnly;
    const parameters = resolveSourceParameters(ds, ui.parameters);
    const sourceParameters = draft ? projectParametersForQuery(ds.parameters) : undefined;
    const request: LiveWidgetQueryRequest = {
      kind: "widget",
      dataSourceId: ds.id,
      sourceRevision: liveQuerySchemaSignature(ds),
      widgetId: widget.id,
      widget: projectWidgetForQuery(widget),
      calendar,
      interaction: scopeWidgetInteraction(widget, interaction),
      download: true,
      ...(savedFilters.length > 0 && { savedFilters: savedFilters.map((p) => p.filter) }),
      ...(report.namedPeriods && report.namedPeriods.length > 0 && { namedPeriods: report.namedPeriods }),
      ...(parameters && { parameters }),
      ...(draft && { fields: projectFieldsForQuery(ds.fields) }),
      ...(sourceParameters && { sourceParameters }),
      today,
    };
    const response = await runLiveQuery(request);
    if (!response.results.main) throw new Error("This chart has no data to download yet.");
    result = response.results.main;
  } else {
    result = await query(main);
  }

  const { csv, rows } = widgetCsv({ type: widget.type, spec: plan.spec, fields: ds.fields, result, fiscalYearStartMonth: calendar.fiscalYearStartMonth });
  // The byte order mark makes Excel read the file as UTF-8.
  downloadBlob(new Blob([`﻿${csv}`], { type: "text/csv;charset=utf-8" }), fileName(widget, autoTitle(widget, ds.fields)));
  return { rows, truncated: result.truncated === true };
}
