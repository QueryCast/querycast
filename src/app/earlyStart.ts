import { isDataWidget } from "../document/selectors";
import type { Report } from "../document/types";
import type { StoredReport } from "../persistence/repositories";
import { CHART_META, isChartType } from "../widgets/meta";

export type InitialReportLoad = {
  stored: StoredReport;
  offline: boolean;
};

const REPORT_ROUTE_RE = /^\/r\/([^/]+)\/?$/;
const SHARE_ROUTE_RE = /^\/s\/([^/]+)\/?$/;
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

export function parseReportRouteId(pathname: string): string | null {
  const match = REPORT_ROUTE_RE.exec(pathname);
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

export function reportHasECharts(report: Report): boolean {
  for (const page of report.pages) {
    for (const widget of page.widgets) {
      if (isDataWidget(widget) && isChartType(widget.type) && CHART_META[widget.type].echarts) return true;
    }
  }
  return false;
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
