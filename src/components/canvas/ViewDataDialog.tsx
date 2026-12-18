import { useId, useState, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { cn } from "cn";
import type { DataSource, DataWidget } from "../../document/types";
import type { ComparisonSuppression } from "../../query/comparisonSpec";
import { useUiStore } from "../../ui/store";
import type { ChartData, ChartDataRow } from "../../widgets/chartData";
import { isDrawnChart } from "../../widgets/meta";
import { specIssue } from "../../widgets/spec";
import { ModalShell } from "../datasource/ModalShell";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Spinner } from "../ui/Spinner";
import { chartOverlayButtonClass, formatRowCount, useWidgetDownload } from "./DownloadDataButton";
import { ElementContextMenu, type ElementMenuItem } from "./ElementContextMenu";

export const VIEW_DATA_MAX_ROWS = 1000;

type RowElement = NonNullable<ChartDataRow["element"]>;

// The dialog is portalled out of the grid cell, but React events still bubble to the cell's select and drag handlers.
const stop = (e: SyntheticEvent) => e.stopPropagation();

export function ViewDataButton({ widget, ds, floating = false }: { widget: DataWidget; ds: DataSource | undefined; floating?: boolean }) {
  const open = useUiStore((s) => s.setViewDataWidget);
  if (!isDrawnChart(widget.type) || specIssue(widget.type, widget.query, ds?.fields)) return null;
  return (
    <IconButton
      tone="report"
      size="sm"
      label="View data"
      aria-haspopup="dialog"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        open(widget.id);
      }}
      className={chartOverlayButtonClass(false, floating)}
    >
      <Icon name="table" size={14} />
    </IconButton>
  );
}

/**
 * The rows a drawn chart shows, as a table. `rowMenu` gives a row the chart's element menu (filter, drill), so
 * keyboard and screen reader users can do what a click on the chart does.
 */
export function ViewDataDialog({
  widget,
  title,
  data,
  status,
  truncated,
  suppression,
  rowMenu,
  onClose,
}: {
  widget: DataWidget;
  title: string;
  data: ChartData | null;
  /** Shown instead of the table while there is no data. */
  status: string;
  truncated: boolean;
  suppression: ComparisonSuppression | null;
  rowMenu?: (element: RowElement) => ElementMenuItem[];
  onClose: () => void;
}) {
  const { running, outcome, truncated: downloadTruncated, download } = useWidgetDownload(widget.id);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<{ row: number; x: number; y: number; items: ElementMenuItem[] } | null>(null);
  const captionId = useId();
  const hasRows = Boolean(data && data.rows.length > 0);
  const rows = data?.rows ?? [];
  const dimCount = data?.columns.filter((c) => !c.numeric).length ?? 0;
  // A row whose menu would be empty (a view link can't filter by a histogram bin) gets no button.
  const menuOf = (row: ChartDataRow) => (row.element && rowMenu ? rowMenu(row.element) : []);
  const actionable = rows.map((row) => menuOf(row).length > 0);
  const actions = actionable.some(Boolean);

  const openMenu = (row: number, element: RowElement, anchor: HTMLElement) => {
    const items = rowMenu!(element).map((item) =>
      item.kind === "separator"
        ? item
        : {
            ...item,
            onSelect: () => {
              item.onSelect();
              onClose();
            },
          },
    );
    const r = anchor.getBoundingClientRect();
    if (items.length) setMenu({ row, x: r.left, y: r.bottom + 4, items });
  };

  return createPortal(
    <div onMouseDown={stop} onMouseUp={stop} onClick={stop} onContextMenu={stop} onTouchStart={stop} onTouchEnd={stop}>
      <ModalShell label={`Data for ${title}`} className="max-w-3xl" onClose={onClose}>
        <div ref={setRoot} className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-3.5">
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
              {data && <p className="mt-0.5 text-xs text-muted-foreground">{formatRowCount(data.totalRows)}, as shown on the chart</p>}
            </div>
            <IconButton label="Close" onClick={onClose}>
              <Icon name="x" size={16} />
            </IconButton>
          </div>
          {(suppression || truncated || rows.length < (data?.totalRows ?? 0)) && (
            <div className="flex flex-col gap-1.5 border-b border-border-subtle px-5 py-2.5">
              {suppression && (
                <Notice tone="info" role="none">
                  {suppression.message}
                </Notice>
              )}
              {truncated && (
                <Notice tone="warning" role="none">
                  This data source returned only the first rows. Add a filter to see the rest.
                </Notice>
              )}
              {data && rows.length < data.totalRows && (
                <Notice tone="info" role="none">
                  Showing the first {formatRowCount(rows.length)}. Download the CSV for all of them.
                </Notice>
              )}
            </div>
          )}
          {hasRows && data ? (
            <div
              className="min-h-0 flex-1 overflow-auto"
              // Without row buttons, the scrolling table itself takes focus so the keyboard can scroll it.
              {...(!actions && { tabIndex: 0, role: "region", "aria-labelledby": captionId })}
            >
              <table className="w-full border-collapse text-[13px] tabular-nums text-foreground">
                <caption id={captionId} className="sr-only">
                  {title}
                </caption>
                <thead className="sticky top-0 bg-background shadow-[inset_0_-1px_0_var(--color-border)]">
                  <tr>
                    {data.columns.map((c, i) => (
                      <th key={i} scope="col" className={cn("whitespace-nowrap px-3 py-2 text-xs font-medium text-muted-foreground", c.numeric ? "text-right" : "text-left")}>
                        {c.label}
                      </th>
                    ))}
                    {actions && (
                      <th scope="col" className="w-10">
                        <span className="sr-only">Actions</span>
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, r) => (
                    <tr key={r} className="border-b border-border-subtle last:border-0">
                      {row.cells.map((cell, i) =>
                        i === 0 && dimCount > 0 ? (
                          <th key={i} scope="row" className="whitespace-nowrap px-3 py-1.5 text-left font-normal">
                            {cell}
                          </th>
                        ) : (
                          <td key={i} className={cn("whitespace-nowrap px-3 py-1.5", data.columns[i]?.numeric ? "text-right" : "text-left")}>
                            {cell === "" ? (
                              <>
                                <span aria-hidden="true">—</span>
                                <span className="sr-only">No value</span>
                              </>
                            ) : (
                              cell
                            )}
                          </td>
                        ),
                      )}
                      {actions && (
                        <td className="px-2 py-0.5 text-right">
                          {actionable[r] && (
                            <IconButton
                              size="sm"
                              label={`Actions for ${row.cells.slice(0, dimCount).join(", ")}`}
                              aria-haspopup="menu"
                              aria-expanded={menu?.row === r}
                              onClick={(e) => openMenu(r, row.element!, e.currentTarget)}
                            >
                              <Icon name="more" size={14} />
                            </IconButton>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="px-5 py-8 text-center text-[13px] text-muted-foreground">{data ? "No data matches the current filters." : status}</p>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle bg-canvas px-5 py-3">
            {outcome && (
              <Notice tone={outcome.kind === "success" ? "success" : downloadTruncated ? "warning" : "error"} className="mr-auto" data-testid="download-outcome">
                {outcome.message}
              </Notice>
            )}
            <Button size="lg" onClick={() => void download()} disabled={running || !hasRows} aria-busy={running || undefined}>
              {running ? <Spinner size={12} className="shrink-0" /> : <Icon name="download" size={14} className="shrink-0" />}
              {running ? "Downloading…" : "Download CSV"}
            </Button>
          </div>
          {menu && root && <ElementContextMenu x={menu.x} y={menu.y} items={menu.items} container={root} returnFocus onClose={() => setMenu(null)} />}
        </div>
      </ModalShell>
    </div>,
    document.body,
  );
}
