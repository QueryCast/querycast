import { useEffect, useState, type ReactNode } from "react";
import { formatExactTime, formatRelativeTime } from "../app/formatTime";
import { useElementSize } from "../hooks/useElementSize";
import { resolvePage } from "../document/selectors";
import { useDocumentStore } from "../document/store";
import { useDataStatus, type SourceStatus } from "../data/status";
import type { DataSource } from "../document/types";
import { useUiStore } from "../ui/store";
import { VIEW_THRESHOLDS } from "../widgets/responsive";
import { CanvasNoticePill } from "./canvas/CanvasNoticePill";
import { CanvasToolbar } from "./canvas/CanvasToolbar";
import { FilterBar } from "./canvas/FilterBar";
import { NewDataPill } from "./canvas/NewDataPill";
import { PageTabs } from "./canvas/PageTabs";
import { PageView } from "./canvas/PageView";
import { DropZone } from "./DropZone";
import { LoadingCard } from "./LoadingCard";
import { ReattachButton } from "./ReattachButton";
import { refreshDataSourceFields } from "../data/actions";
import { refreshFieldsMessage } from "./datasource/refreshFieldsMessage";
import { ReportColumn } from "./ReportColumn";
import { Button } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

type FieldsFeedback = ReadonlyMap<string, "pending" | "seen">;

function advanceFieldsFeedback(feedback: FieldsFeedback, statuses: Record<string, SourceStatus>) {
  let next: Map<string, "pending" | "seen"> | null = null;
  for (const [id, phase] of feedback) {
    const active = Boolean(statuses[id]?.refreshingFields || statuses[id]?.refreshFieldsResult);
    if (active && phase === "pending") {
      next ??= new Map(feedback);
      next.set(id, "seen");
    } else if (!active && phase === "seen") {
      next ??= new Map(feedback);
      next.delete(id);
    }
  }
  return next;
}

/** `embedBar`: on a view link's embed page, page navigation and active filters sit in one bottom bar that ends with this. */
export function Canvas({ embedBar }: { embedBar?: ReactNode }) {
  const sources = useDocumentStore((s) => s.report.dataSources);
  const pages = useDocumentStore((s) => s.report.pages);
  const navigation = useDocumentStore((s) => s.report.layout?.navigation ?? "tabs");
  const statuses = useDataStatus((s) => s.sources);
  const loading = Object.values(statuses).find((x) => x.state === "loading");
  const editing = useUiStore((s) => s.mode === "edit");
  const activePageId = useUiStore((s) => s.activePageId);
  const setActivePage = useUiStore((s) => s.setActivePage);
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  const draftLoading = useUiStore((s) => s.draftLoading);
  const [now, setNow] = useState(() => Date.now());

  // Measure the outer `<main>` (outside the left nav sidebar) so collapsing "left" to "top" below medium never oscillates.
  const [mainRef, { width: mainWidth }] = useElementSize<HTMLElement>();

  useEffect(() => {
    if (editing) return;
    const active = resolvePage(pages, activePageId);
    if (!active.hidden) return;
    const firstVisible = pages.find((p) => !p.hidden);
    if (firstVisible) setActivePage(firstVisible.id);
  }, [editing, pages, activePageId, setActivePage]);
  // `"seen"` once the run (or its result) appears in `statuses`, then dropped once both clear.
  const [fieldsFeedback, setFieldsFeedback] = useState<FieldsFeedback>(() => new Map());
  const nextFeedback = advanceFieldsFeedback(fieldsFeedback, statuses);
  if (nextFeedback) setFieldsFeedback(nextFeedback);

  const snapshotSources = sources.filter(
    (source) => source.kind === "sheets" && source.snapshot,
  );

  useEffect(() => {
    if (snapshotSources.length === 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [snapshotSources.length]);

  if (editing && sources.length === 0) {
    return (
      <main className="min-w-0 flex-1 overflow-auto bg-zinc-50">
        {loading ? (
          <div className="flex h-full items-center justify-center">
            <LoadingCard status={loading} />
          </div>
        ) : draftLoading ? null : (
          <DropZone />
        )}
      </main>
    );
  }
  const canEditFields = editing && !shareViewOnly;
  const notices = sources.filter((source) => hasNotice(statuses[source.id]) || (canEditFields && fieldsFeedback.has(source.id)));
  const viewNav = embedBar ? "tabs" : navigation === "left" && mainWidth > 0 && mainWidth < VIEW_THRESHOLDS.mediumMin ? "top" : navigation;
  return (
    <main ref={mainRef} className="flex min-w-0 flex-1 flex-col">
      {editing && <CanvasToolbar />}
      {!embedBar && <FilterBar />}
      {snapshotSources.length > 0 && (
        <div
          aria-label="Data snapshot timestamps"
          className="shrink-0 border-b border-[var(--qc-border)] bg-[var(--qc-bg)] text-[var(--qc-muted)]"
        >
          <ReportColumn className="flex-wrap gap-2 py-1.5">
            {snapshotSources.map((source) => {
              const createdAt = source.snapshot!.createdAt;
              return (
                <span
                  key={source.id}
                  data-snapshot-badge
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--qc-border)] bg-[var(--qc-surface)] px-2.5 py-0.5 text-xs text-[var(--qc-muted)]"
                >
                  <Icon name="clock" size={12} className="shrink-0 opacity-75" />
                  <span className="truncate font-medium text-[var(--qc-text)]">{source.name}</span>
                  <span aria-hidden="true" className="opacity-50">·</span>
                  <span className="shrink-0">
                    Data as of{" "}
                    <time dateTime={createdAt} title={formatExactTime(createdAt)} className="tabular-nums">
                      {formatRelativeTime(createdAt, now)}
                    </time>
                  </span>
                </span>
              );
            })}
          </ReportColumn>
        </div>
      )}
      {notices.length > 0 && (
        <section aria-label="Data source notices" className="shrink-0 space-y-2 border-b border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900">
          {notices.map((source) => {
            const status = statuses[source.id];
            return (
              <div key={source.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {hasNotice(status) && (
                  <>
                    <Icon name="warning" size={16} className="shrink-0" />
                    <span role="status">{noticeText(source, status)}</span>
                  </>
                )}
                {((!shareViewOnly && status?.state === "needs-file") || (source.kind === "sheets" && (status?.refreshError || status?.needsAuth || status?.needsGrant || status?.noAccess))) && (
                  <ReattachButton source={source} />
                )}
                {canEditFields && (
                  <RefreshFieldsAction
                    source={source}
                    status={status}
                    showResult={fieldsFeedback.has(source.id)}
                    onRun={() => setFieldsFeedback((cur) => new Map(cur).set(source.id, "pending"))}
                  />
                )}
              </div>
            );
          })}
        </section>
      )}
      {!editing && viewNav === "top" && <PageTabs placement="top" />}
      <div className="relative flex min-h-0 flex-1">
        {!editing && viewNav === "left" && <PageTabs placement="left" />}
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <PageView />
          <NewDataPill />
          <CanvasNoticePill />
        </div>
      </div>
      {(editing || viewNav === "tabs") && <PageTabs placement="bottom" trailing={embedBar} />}
    </main>
  );
}

function hasNotice(status: SourceStatus | undefined): boolean {
  return Boolean(
    status?.state === "needs-file" || status?.warning || status?.refreshError || status?.needsAuth || status?.needsGrant || status?.noAccess || status?.snapshotError,
  );
}

// Repeat clicks share the run: `refreshDataSourceFields` is deduplicated per source.
function RefreshFieldsAction({
  source,
  status,
  showResult,
  onRun,
}: {
  source: DataSource;
  status: SourceStatus | undefined;
  showResult: boolean;
  onRun: () => void;
}) {
  const refreshing = Boolean(status?.refreshingFields);
  const result = status?.refreshFieldsResult;
  return (
    <>
      {(status?.warning || (refreshing && showResult)) && (
        <Button
          className="whitespace-nowrap"
          disabled={refreshing || status?.state !== "ready"}
          aria-busy={refreshing || undefined}
          title="Re-detect the fields from the data. Your overrides are kept."
          onClick={() => {
            onRun();
            void refreshDataSourceFields(source.id);
          }}
        >
          {refreshing ? (
            <>
              <Spinner size={12} className="shrink-0 text-indigo-600" /> Refreshing…
            </>
          ) : (
            <>
              <Icon name="refresh" size={14} className="shrink-0" /> Refresh fields
            </>
          )}
        </Button>
      )}
      {showResult && !refreshing && result && (
        <span role="status" className={`inline-flex items-center gap-1 ${result.kind === "ok" ? "text-emerald-700" : "text-red-700"}`}>
          <Icon name={result.kind === "ok" ? "check" : "warning"} size={12} className="shrink-0" />
          {result.kind === "ok" ? `${source.name}: ${refreshFieldsMessage(result)}` : `Could not refresh fields: ${result.message}`}
        </span>
      )}
    </>
  );
}

function noticeText(source: DataSource, status: SourceStatus | undefined): string {
  if (status?.snapshotError && status.state !== "needs-file") return status.snapshotError;
  if (source.kind === "sheets") {
    const parts: string[] = [];
    if (status?.warning) parts.push(`${source.name}: ${status.warning}`);
    if (status?.noAccess) {
      parts.push(`${source.name}: You don't have access to this sheet.`);
    } else if (status?.needsGrant) {
      parts.push(
        status.state === "needs-file"
          ? `${source.name} is a private Google Sheet. Grant access in Google Drive to fetch it.`
          : `Showing the last copy of ${source.name}. Grant access in Google Drive to refresh.`,
      );
    } else if (status?.needsAuth) {
      parts.push(
        status.state === "needs-file"
          ? `${source.name} is a private Google Sheet. Sign in with Google to fetch it.`
          : `Showing the last copy of ${source.name}. Sign in with Google to refresh.`,
      );
    } else if (status?.refreshError) {
      parts.push(
        status.state === "needs-file"
          ? `Could not fetch ${source.name}: ${status.refreshError}`
          : `Could not refresh ${source.name}, showing the last copy: ${status.refreshError}`,
      );
    }
    return parts.join(" ") || `${source.name} has not been fetched yet.`;
  }
  if (status?.snapshotError && status.state !== "needs-file") return status.snapshotError;
  if (status?.warning) return `${source.fileName}: ${status.warning}`;
  return status?.error ? `Could not attach ${source.fileName}: ${status.error}` : "This report needs its data file to show the data.";
}
