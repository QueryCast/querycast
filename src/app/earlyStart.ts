import { runLiveQuery } from "../data/liveQuery";
import { readThrough, withSource } from "../data/sourceRequest";
import { isDataWidget } from "../document/selectors";
import { isLiveSource, type Report } from "../document/types";
import { sqlSourceFor } from "../hooks/useSqlSource";
import type { ReportPreview, StoredReport } from "../persistence/repositories";
import { resolveCalendar, todayIso } from "../query/calendar";
import { isControlType } from "../query/interaction";
import { projectWidgetForQuery, scopeWidgetInteraction } from "../query/liveProtocol";
import { appliedFilters, savedFilterPredicates } from "../query/savedFilters";
import { filtersFromUrlPresets, presetParamsFromLocation } from "../query/urlPresets";
import { planWidget } from "../query/widgetData";
import { sendsDraftQueries } from "../ui/store";
import { CHART_META, isChartType } from "../widgets/meta";
import { specIssue } from "../widgets/spec";

export type InitialReportLoad = {
  stored: StoredReport;
  offline: boolean;
};

const REPORT_ROUTE_RE = /^\/r\/([^/]+)\/?$/;
const SAVED_SOURCE_ROUTE_RE = /^\/data\/([^/]+)\/?$/;
// `/s/<token>` is a view link's own page; `/e/<token>` is the same link's embed page, the one other sites may frame.
const SHARE_ROUTE_RE = /^\/[se]\/([^/]+)\/?$/;
const VERSION_ROUTE_RE = /^\/r\/([^/]+)\/versions\/([^/]+)\/?$/;

export function versionPreviewPath(reportId: string, versionId: string): string {
  return `/r/${encodeURIComponent(reportId)}/versions/${encodeURIComponent(versionId)}`;
}

export function parseVersionRoute(pathname: string): { reportId: string; versionId: string } | null {
  const match = VERSION_ROUTE_RE.exec(pathname);
  if (!match) return null;
  try {
    return { reportId: decodeURIComponent(match[1]!), versionId: decodeURIComponent(match[2]!) };
  } catch {
    return null;
  }
}

const PROPOSAL_ROUTE_RE = /^\/r\/([^/]+)\/proposals\/([^/]+)\/?$/;

export function proposalPreviewPath(reportId: string, changeId: string): string {
  return `/r/${encodeURIComponent(reportId)}/proposals/${encodeURIComponent(changeId)}`;
}

export function parseProposalRoute(pathname: string): { reportId: string; changeId: string } | null {
  const match = PROPOSAL_ROUTE_RE.exec(pathname);
  if (!match) return null;
  try {
    return { reportId: decodeURIComponent(match[1]!), changeId: decodeURIComponent(match[2]!) };
  } catch {
    return null;
  }
}

export const parseReportRouteId = (pathname: string): string | null => idIn(REPORT_ROUTE_RE, pathname);
export const parseSavedSourceRouteId = (pathname: string): string | null => idIn(SAVED_SOURCE_ROUTE_RE, pathname);

function idIn(route: RegExp, pathname: string): string | null {
  const match = route.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

export function parseShareRouteToken(pathname: string): string | null {
  const match = SHARE_ROUTE_RE.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

export function isEmbedRoute(pathname: string): boolean {
  return pathname.startsWith("/e/") && parseShareRouteToken(pathname) !== null;
}

export function reportHasECharts(report: Report): boolean {
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (isDataWidget(widget) && isChartType(widget.type) && CHART_META[widget.type].echarts) return true;
    }
  }
  return false;
}

/**
 * Starts page-one chart queries as soon as the report arrives so `/live/batch` runs in parallel with IndexedDB
 * recovery, ECharts chunk loading, and React mount. Keys match `WidgetContent` so mounted widgets join the in-flight batch.
 */
export function prefetchInitialQueries(
  report: Report,
  reportId: string,
  opts: { shareViewOnly: boolean; preview: ReportPreview | null },
): void {
  const page = report.pages[0];
  if (!page) return;
  const presets = typeof window !== "undefined" ? presetParamsFromLocation(window.location) : new URLSearchParams();
  const calendar = resolveCalendar({ calendar: report.calendar });
  const today = todayIso(undefined, calendar.timeZone);
  const filters = filtersFromUrlPresets(report, presets, { today });
  const namedPeriods = report.namedPeriods;
  const viewing = { shareViewOnly: opts.shareViewOnly, preview: opts.preview, parameters: {} };
  const sendsDrafts = sendsDraftQueries(viewing);

  for (const widget of page.widgets) {
    if (!isDataWidget(widget) || isControlType(widget.type)) continue;
    const ds = report.dataSources.find((source) => source.id === widget.dataSourceId);
    if (!ds || (!isLiveSource(ds) && !ds.snapshot)) continue;
    if (specIssue(widget.type, widget.query, ds.fields)) continue;
    const source = sqlSourceFor(ds, report.calendar, {});
    if (!source) continue;
    const savedFilters = savedFilterPredicates(appliedFilters(report, page.id, widget));
    const interaction = { filters, drill: {}, tablePage: 0 };
    const plan = planWidget({ widget, source, calendar, interaction, today, savedFilters, namedPeriods });
    if (plan.kind === "error") continue;
    if (plan.kind === "anchor") {
      void runLiveQuery(
        withSource(ds, viewing, {
          kind: "range" as const,
          widgetId: widget.id,
          dimension: { fieldId: plan.anchorFieldId },
          calendar,
          ...(sendsDrafts && widget.query.filters.length > 0 && { filters: widget.query.filters }),
          ...(savedFilters.length > 0 && { savedFilters: savedFilters.map((p) => p.filter) }),
        }),
        { reportId: readThrough(opts.preview, ds.id, reportId) },
      ).catch(() => undefined);
    }
    if ((plan.kind === "ready" || plan.kind === "anchor") && plan.queries) {
      void runLiveQuery(
        withSource(ds, viewing, {
          kind: "widget" as const,
          widgetId: widget.id,
          widget: projectWidgetForQuery(widget),
          calendar,
          interaction: scopeWidgetInteraction(widget, interaction),
          ...(savedFilters.length > 0 && { savedFilters: savedFilters.map((p) => p.filter) }),
          ...(namedPeriods && namedPeriods.length > 0 && { namedPeriods }),
          today,
        }),
        { reportId: readThrough(opts.preview, ds.id, reportId) },
      ).catch(() => undefined);
    }
  }
}

export async function loadInitialReport(
  id: string,
  deps: {
    getReport: (id: string) => Promise<StoredReport | null>;
    recoverOffline: (id: string) => Promise<StoredReport | null>;
  },
): Promise<InitialReportLoad | null> {
  try {
    const stored = await deps.getReport(id);
    return stored ? { stored, offline: false } : null;
  } catch (err) {
    const offline = await deps.recoverOffline(id);
    if (offline) return { stored: offline, offline: true };
    throw err;
  }
}

export type ResolvedBootReport = {
  stored: StoredReport | null;
  hasUnsaved: boolean;
  error: unknown;
};

export async function resolveBootReport(
  id: string,
  preloaded: InitialReportLoad | undefined,
  deps: {
    getReport: (id: string) => Promise<StoredReport | null>;
    migrateImages: (stored: StoredReport) => Promise<StoredReport>;
    recover: (stored: StoredReport) => Promise<StoredReport | null>;
    recoverOffline: (id: string) => Promise<StoredReport | null>;
  },
): Promise<ResolvedBootReport> {
  if (preloaded?.offline) {
    return { stored: preloaded.stored, hasUnsaved: true, error: null };
  }
  try {
    const loaded = preloaded ? preloaded.stored : await deps.getReport(id);
    let stored = loaded ? await deps.migrateImages(loaded) : null;
    let hasUnsaved = false;
    const recovered = stored ? await deps.recover(stored) : null;
    if (recovered) {
      stored = recovered;
      hasUnsaved = true;
    }
    return { stored, hasUnsaved, error: null };
  } catch (err) {
    const offline = await deps.recoverOffline(id);
    if (offline) {
      return { stored: offline, hasUnsaved: true, error: null };
    }
    return { stored: null, hasUnsaved: false, error: err };
  }
}
