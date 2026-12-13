import type { CSSProperties, MouseEvent, ReactNode, Ref, TouchEvent } from "react";
import { findWidget, isDecoration } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import { useUiStore } from "../../ui/store";
import { useViewportStore } from "../../ui/viewport";
import { finishWidgetMouseUp, selectWidgetOnMouseDown } from "../../widgets/actions";
import { WidgetBoundary } from "../canvas/WidgetBoundary";
import { Icon } from "../ui/Icon";
import { DecorationFrame } from "./DecorationFrame";

type Props = {
  ref?: Ref<HTMLDivElement>;
  widgetId: string;
  zIndex?: number;
  onWidgetContextMenu?: (widgetId: string, x: number, y: number) => void;
  style?: CSSProperties;
  className?: string;
  onMouseDown?: (e: MouseEvent<HTMLDivElement>) => void;
  onMouseUp?: (e: MouseEvent<HTMLDivElement>) => void;
  onTouchEnd?: (e: TouchEvent<HTMLDivElement>) => void;
  onTouchStart?: (e: TouchEvent<HTMLDivElement>) => void;
  /** react-grid-layout appends the resize handles here. */
  children?: ReactNode;
};

export function DecorationCell({
  ref,
  widgetId,
  zIndex,
  onWidgetContextMenu,
  style,
  className = "",
  onMouseDown,
  onMouseUp,
  children,
  ...rest
}: Props) {
  const kind = useDocumentStore((s) => {
    const w = findWidget(s.report, widgetId);
    return w && isDecoration(w) ? w.kind : undefined;
  });
  const locked = useDocumentStore((s) => Boolean(findWidget(s.report, widgetId)?.locked));
  const selected = useUiStore((s) => s.selectedWidgetIds.includes(widgetId));
  const viewing = useUiStore((s) => s.mode === "view");
  const mergedStyle = zIndex !== undefined ? { ...style, zIndex } : style;
  return (
    <div
      {...rest}
      ref={ref}
      style={mergedStyle}
      className={`${className} qc-cell qc-deco-cell`}
      data-widget-id={widgetId}
      data-kind={kind}
      data-selected={selected || undefined}
      data-locked={locked || undefined}
      data-view={viewing || undefined}
      onMouseDown={(e) => {
        if (!viewing) {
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
        if (e.defaultPrevented || e.nativeEvent.defaultPrevented) return;
        if ((e.target as HTMLElement).isContentEditable) return;
        e.preventDefault();
        onWidgetContextMenu(widgetId, e.clientX, e.clientY);
      }}
    >
      <WidgetBoundary id={widgetId}>
        <DecorationFrame id={widgetId} />
      </WidgetBoundary>
      {!viewing && locked && (
        <span className="qc-lock-badge pointer-events-none" data-testid="lock-badge" title="Locked" aria-label="Locked">
          <Icon name="lock" size={11} />
        </span>
      )}
      {children}
    </div>
  );
}
