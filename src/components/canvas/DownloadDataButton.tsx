import { useState } from "react";
import { cn } from "cn";
import { downloadWidgetData } from "../../app/widgetDownload";
import type { DataSource, DataWidget } from "../../document/types";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { specIssue } from "../../widgets/spec";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Popover } from "../ui/Popover";
import { Spinner } from "../ui/Spinner";

export const formatRowCount = (n: number) => `${n.toLocaleString()} ${n === 1 ? "row" : "rows"}`;

/** Revealed on widget hover or focus (always shown without hover), backed when floating over the chart. */
export const chartOverlayButtonClass = (shown: boolean, floating: boolean) =>
  cn(
    "qc-nodrag transition-[opacity,background-color,color]",
    shown
      ? "pointer-events-auto"
      : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
    floating && "bg-[var(--qc-surface)]/90",
  );

/** Downloads what the chart shows as CSV; a download a live source cut short reports how much it got. */
export function useWidgetDownload(widgetId: string) {
  const [truncated, setTruncated] = useState(false);
  const action = useAsyncAction();
  const download = async () => {
    setTruncated(false);
    const result = await action.run(() => downloadWidgetData(widgetId), {
      successMessage: (r) => (r.truncated ? null : `Downloaded ${formatRowCount(r.rows)}.`),
    });
    if (result?.truncated) {
      setTruncated(true);
      action.setOutcome({ kind: "error", message: `Downloaded the first ${formatRowCount(result.rows)}, the most this data source returns. Add a filter to download the rest.` });
    }
  };
  return { running: action.running, outcome: action.outcome, truncated, clearOutcome: action.clearOutcome, download };
}

export function DownloadDataButton({ widget, ds, floating = false }: { widget: DataWidget; ds: DataSource | undefined; floating?: boolean }) {
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null);
  const { running, outcome, truncated, clearOutcome, download } = useWidgetDownload(widget.id);
  if (specIssue(widget.type, widget.query, ds?.fields)) return null;

  return (
    <span ref={setAnchor} className="inline-flex shrink-0">
      <IconButton
        tone="report"
        size="sm"
        label={running ? "Downloading CSV…" : "Download data as CSV"}
        disabled={running}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          void download();
        }}
        className={chartOverlayButtonClass(running || outcome !== null, floating)}
      >
        {running ? <Spinner size={13} /> : <Icon name="download" size={14} />}
      </IconButton>
      <Popover label="Download" anchor={anchor} open={outcome !== null} onClose={clearOutcome} align="end" width={260} className="pointer-events-auto">
        {outcome && (
          <div
            role={outcome.kind === "success" ? "status" : "alert"}
            data-testid="download-outcome"
            className="flex items-start gap-2 px-3 py-2.5 text-xs leading-snug"
          >
            <Icon
              name={outcome.kind === "success" ? "check" : "warning"}
              size={13}
              className={cn("mt-px shrink-0", outcome.kind === "success" ? "text-emerald-600" : truncated ? "text-amber-600" : "text-red-600")}
            />
            <span className="min-w-0 flex-1">{outcome.message}</span>
          </div>
        )}
      </Popover>
    </span>
  );
}
