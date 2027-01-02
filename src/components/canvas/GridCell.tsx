import type { CSSProperties, MouseEvent, ReactNode, Ref, TouchEvent } from "react";
import { findDataWidget, findWidget, isDataWidget, isReportControl } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import { notePress } from "../../ui/interaction";
import { useUiStore } from "../../ui/store";
import { useViewportStore } from "../../ui/viewport";
import { finishWidgetMouseUp, selectWidgetOnMouseDown } from "../../widgets/actions";
import { Icon } from "../ui/Icon";
import { WidgetBoundary } from "./WidgetBoundary";
import { WidgetFrame } from "./WidgetFrame";

type Props = {
  ref?: Ref<HTMLDivElement>;
  widgetId: string;
  onWidgetContextMenu?: (widgetId: string, x: number, y: number) => void;
  dimmedReason?: string | null;
  style?: CSSProperties;
  className?: string;
  onMouseDown?: (e: MouseEvent<HTMLDivElement>) => void;
  onMouseUp?: (e: MouseEvent<HTMLDivElement>) => void;
  onTouchEnd?: (e: TouchEvent<HTMLDivElement>) => void;
  onTouchStart?: (e: TouchEvent<HTMLDivElement>) => void;
  /** react-grid-layout appends the resize handles here. */
  children?: ReactNode;
};

function scopeBadgeLabel(count: number): string {
  if (count === 0) return "Filters no charts";
  return count === 1 ? "Filters 1 selected chart" : `Filters ${count} selected charts`;
}

// react-grid-layout clones this with positioning style, drag handlers and resize handles, so it must forward them all.
// The frame inside only gets the id, so React Compiler reuses its element and style churn while dragging never
// re-renders the chart.
export function GridCell({
  ref,
  widgetId,
  onWidgetContextMenu,
  dimmedReason,
  style,
  className = "",
  onMouseDown,
  onMouseUp,
  children,
  ...rest
}: Props) {
  const selected = useUiStore((s) => s.selectedWidgetIds.includes(widgetId));
  const singleSelectedId = useUiStore((s) => (s.selectedWidgetIds.length === 1 ? s.selectedWidgetId : null));
  const viewing = useUiStore((s) => s.mode === "view");
  const locked = useDocumentStore((s) => Boolean(findWidget(s.report, widgetId)?.locked));
  const shared = useDocumentStore((s) => {
    const w = findWidget(s.report, widgetId);
    return Boolean(w && isReportControl(w));
  });
  const targetCount = useDocumentStore((s) => {
    const w = findWidget(s.report, widgetId);
    return w && isDataWidget(w) && w.targetWidgetIds !== undefined ? w.targetWidgetIds.length : null;
  });
  const filterTarget = useDocumentStore((s) => {
    if (viewing || !singleSelectedId || singleSelectedId === widgetId) return false;
    const selectedControl = findDataWidget(s.report, singleSelectedId);
    return selectedControl?.targetWidgetIds?.includes(widgetId) ?? false;
  });
  const dimmed = !viewing && Boolean(dimmedReason);
  return (
    <div
      {...rest}
      ref={ref}
      style={style}
      className={`${className} qc-cell`}
      title={dimmed ? dimmedReason! : undefined}
      data-widget-id={widgetId}
      data-selected={selected || undefined}
      data-filter-target={filterTarget || undefined}
      data-locked={locked || undefined}
      data-report-control={shared || undefined}
      data-dimmed={dimmed || undefined}
      data-view={viewing || undefined}
      onMouseDown={(e) => {
        // Select on press (not release) so dragging an unselected widget selects it first.
        if (!viewing) {
          notePress(widgetId); // before selecting: a click on an unselected widget only selects it
          const wide = useViewportStore.getState().breakpoint === "wide";
          selectWidgetOnMouseDown(widgetId, {
            additive: wide && (e.shiftKey || e.ctrlKey || e.metaKey),
            button: e.button,
            clientX: e.clientX,
            clientY: e.clientY,
          });
        }
        onMouseDown?.(e);
      }}
      onMouseUp={(e) => {
        if (!viewing && e.button === 0) {
          finishWidgetMouseUp(widgetId, e.clientX, e.clientY);
        }
        onMouseUp?.(e);
      }}
      onContextMenu={(e) => {
        if (viewing || !onWidgetContextMenu) return;
        // Preserve chart element context menus (Filter by / Drill into) when they handled the event.
        if (e.defaultPrevented || e.nativeEvent.defaultPrevented) return;
        e.preventDefault();
        onWidgetContextMenu(widgetId, e.clientX, e.clientY);
      }}
    >
      <WidgetBoundary id={widgetId}>
        <WidgetFrame id={widgetId} />
      </WidgetBoundary>
      {!viewing && (locked || shared || targetCount !== null) && (
        <span className="qc-cell-badges">
          {targetCount !== null && (
            <span
              className="qc-scope-badge"
              data-testid="scope-badge"
              title={scopeBadgeLabel(targetCount)}
              aria-label={scopeBadgeLabel(targetCount)}
            >
              <Icon name="filter" size={10} />
              <span>{targetCount}</span>
            </span>
          )}
          {shared && (
            <span className="qc-shared-badge" data-testid="shared-badge" title="Shown on every page" aria-label="Shown on every page">
              <Icon name="layers" size={12} />
            </span>
          )}
          {locked && (
            <span className="qc-lock-badge pointer-events-none" data-testid="lock-badge" title="Locked" aria-label="Locked">
              <Icon name="lock" size={11} />
            </span>
          )}
        </span>
      )}
      {children}
    </div>
  );
}
