import { formatExactTime, formatRelativeTime } from "../app/formatTime";
import { useBoundSources } from "../app/sheetBindings";
import { useDocumentStore } from "../document/store";
import { useNow } from "../hooks/useUntracked";
import { useUiStore } from "../ui/store";
import { IconButton } from "./ui/Button";
import { Icon } from "./ui/Icon";

type CantRefresh = { id: string; name: string; asOf: string | null };

// Empty for viewers: the server tells editors only.
export function useCantRefreshSources(): CantRefresh[] {
  const mode = useUiStore((s) => s.mode);
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  const bound = useBoundSources((s) => s.bound);
  const dismissed = useBoundSources((s) => s.bannerDismissed);
  const sources = useDocumentStore((s) => s.report.dataSources);
  // Out of the way while a source is open in the data editor (which says why, and what to do).
  const editing = useUiStore((s) => s.activeDataSourceId !== null);
  if (mode !== "edit" || shareViewOnly || dismissed || editing) return [];
  return sources
    .filter((ds) => bound[ds.id]?.failure?.kind === "broken")
    .map((ds) => ({ id: ds.id, name: ds.name, asOf: ds.snapshot?.createdAt ?? null }));
}

export function RefreshFailureBanner({ sources }: { sources: CantRefresh[] }) {
  const now = useNow();
  const openDataSource = useUiStore((s) => s.openDataSource);
  const dismiss = useBoundSources((s) => s.dismissBanner);
  if (sources.length === 0) return null;
  const oldest = sources
    .map((s) => s.asOf)
    .filter((asOf): asOf is string => asOf !== null)
    .sort()[0];
  const count = sources.length === 1 ? "1 data source can't refresh." : `${sources.length} data sources can't refresh.`;
  return (
    <div
      role="alert"
      data-testid="refresh-failure-banner"
      className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900 shadow-sm"
    >
      <Icon name="warning" size={16} className="mt-1.5 shrink-0 text-amber-600" />
      <div className="min-w-0 flex-1 py-1">
        <div className="break-words">
          {count}
          {oldest && (
            <>
              {" "}
              Data as of{" "}
              <time dateTime={oldest} title={formatExactTime(oldest)} className="font-medium tabular-nums">
                {formatRelativeTime(oldest, now)}
              </time>
              .
            </>
          )}
        </div>
        <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">
          {sources.map((source) => (
            <button
              key={source.id}
              type="button"
              onClick={() => openDataSource(source.id)}
              className="inline-flex max-w-full items-center gap-1 rounded text-xs font-semibold text-amber-900 underline decoration-amber-400 underline-offset-2 transition-colors duration-200 hover:text-amber-950 hover:decoration-amber-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              <Icon name="table" size={12} className="shrink-0" />
              <span className="truncate">Open {source.name}</span>
            </button>
          ))}
        </div>
      </div>
      <IconButton label="Dismiss notice" className="shrink-0" onClick={dismiss}>
        <Icon name="x" size={14} />
      </IconButton>
    </div>
  );
}
