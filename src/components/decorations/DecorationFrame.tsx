import { use, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { getCachedImageUrl, imageUrlKey, loadImageUrl } from "../../app/imageUrls";
import { resolveColor } from "../../document/colors";
import { DEFAULT_TEXT, lineOf, shapeOf, textOf } from "../../document/decorations";
import { findWidget, isDecoration } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { DecorationWidget, ImageContent, ImageFit, LineContent, TextBlock, Theme } from "../../document/types";
import { useElementSize } from "../../hooks/useElementSize";
import { PrintTheme } from "../../ui/print";
import { useUiStore } from "../../ui/store";
import { useViewportStore } from "../../ui/viewport";
import { RichTextEditor } from "./RichTextEditor";
import { RichTextView } from "./RichTextView";

// Selects only its own widget so unrelated edits never re-render it.
export function DecorationFrame({ id }: { id: string }) {
  const widget = useDocumentStore((s) => {
    const w = findWidget(s.report, id);
    return w && isDecoration(w) ? w : undefined;
  });
  const printTheme = use(PrintTheme);
  const reportTheme = useDocumentStore((s) => s.report.theme);
  const theme = printTheme ?? reportTheme;
  const selected = useUiStore((s) => s.selectedWidgetIds.includes(id)) && !printTheme;
  const soleSelected = useUiStore((s) => s.selectedWidgetId === id && s.selectedWidgetIds.length === 1) && !printTheme;
  const editing = useUiStore((s) => s.mode === "edit") && !printTheme;
  const wide = useViewportStore((s) => s.breakpoint === "wide");
  const [editingText, setEditingText] = useState(false);
  const [boxEl, setBoxEl] = useState<HTMLDivElement | null>(null);
  const pressRef = useRef<{ x: number; y: number; wasSelected: boolean } | null>(null);

  if (editingText && (!soleSelected || !editing || !wide)) {
    setEditingText(false);
  }

  if (!widget) return null;
  const canEditText = widget.kind === "text" && editing && wide;
  const activeText = canEditText && editingText && soleSelected;
  const draggable = editing && !activeText && !widget.locked;

  return (
    <div
      ref={setBoxEl}
      className={`qc-deco ${draggable ? "qc-drag" : ""}`}
      data-kind={widget.kind}
      data-selected={selected || undefined}
      data-editing={editing || undefined}
      data-text-active={activeText || undefined}
      onMouseDown={(e) => {
        if (!canEditText || activeText || e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey) return;
        pressRef.current = { x: e.clientX, y: e.clientY, wasSelected: soleSelected };
      }}
      onClick={(e) => {
        if (!canEditText || activeText) return;
        const press = pressRef.current;
        pressRef.current = null;
        if (press && press.wasSelected && Math.hypot(e.clientX - press.x, e.clientY - press.y) < 4) {
          setEditingText(true);
        }
      }}
      onDoubleClick={() => {
        if (canEditText) setEditingText(true);
      }}
    >
      <DecorationContent
        widget={widget}
        theme={theme}
        editing={editing}
        activeText={activeText}
        anchorEl={boxEl}
        onExitText={() => setEditingText(false)}
      />
    </div>
  );
}

function DecorationContent({
  widget,
  theme,
  editing,
  activeText,
  anchorEl,
  onExitText,
}: {
  widget: DecorationWidget;
  theme: Theme;
  editing: boolean;
  activeText: boolean;
  anchorEl: HTMLElement | null;
  onExitText: () => void;
}) {
  const updateDecoration = useDocumentStore((s) => s.updateDecoration);
  if (widget.kind === "text") {
    const content = textOf(widget);
    if (activeText) {
      return (
        <RichTextEditor
          content={content}
          theme={theme}
          anchorEl={anchorEl}
          onChange={(blocks: TextBlock[], coalesceKey?: string) => {
            updateDecoration(
              widget.id,
              (d) => {
                const prev = d.text ?? DEFAULT_TEXT;
                d.text = { ...prev, blocks };
              },
              coalesceKey,
            );
          }}
          onExit={onExitText}
        />
      );
    }
    return (
      <MeasuredText
        widgetId={widget.id}
        content={content}
        theme={theme}
        placeholder={editing ? "Double-click to edit text" : undefined}
        interactiveLinks={!editing}
      />
    );
  }
  if (widget.kind === "shape") {
    const shape = shapeOf(widget);
    return (
      <div
        className="absolute inset-0"
        data-shape={shape.form}
        style={{
          background: resolveColor(shape.fill, theme),
          border: shape.borderWidth > 0 ? `${shape.borderWidth}px solid ${resolveColor(shape.border, theme)}` : undefined,
          borderRadius: shape.form === "ellipse" ? "50%" : shape.radius,
          boxSizing: "border-box",
        }}
      />
    );
  }
  if (widget.kind === "line") return <LineContentView line={lineOf(widget)} theme={theme} />;
  if (widget.kind === "image") return <ImageContentView image={widget.image} />;
  return null;
}

// Text wraps onto more lines as the page narrows, so PageView grows a reflowed text box to the height reported here.
function MeasuredText({ widgetId, ...props }: { widgetId: string } & ComponentProps<typeof RichTextView>) {
  const [contentRef, { height }] = useElementSize<HTMLDivElement>();
  const setTextHeight = useViewportStore((s) => s.setTextHeight);
  const printing = use(PrintTheme) !== null;
  useLayoutEffect(() => {
    if (!printing) setTextHeight(widgetId, height);
  }, [widgetId, height, printing, setTextHeight]);
  return <RichTextView {...props} contentRef={contentRef} />;
}

const OBJECT_FIT: Record<ImageFit, "contain" | "cover" | "fill"> = { fit: "contain", fill: "cover", stretch: "fill" };

function useImageUrl(image: ImageContent | undefined): { url: string | null; loading: boolean } {
  const reportId = useDocumentStore((s) => s.report.id);
  const fileId = image?.fileId;
  const inlineSrc = image?.src ?? null;
  const key = fileId ? imageUrlKey(reportId, fileId) : null;
  const cached = fileId ? getCachedImageUrl(reportId, fileId) : undefined;
  const [resolved, setResolved] = useState<{ key: string; url: string | null } | null>(null);

  useEffect(() => {
    if (!fileId || !key || cached) return;
    let cancelled = false;
    void loadImageUrl(reportId, fileId).then((url) => {
      if (!cancelled) setResolved({ key, url });
    });
    return () => {
      cancelled = true;
    };
  }, [reportId, fileId, key, cached]);

  if (inlineSrc) return { url: inlineSrc, loading: false };
  if (!fileId || !key) return { url: null, loading: false };
  if (cached) return { url: cached, loading: false };
  if (resolved && resolved.key === key) return { url: resolved.url, loading: false };
  return { url: null, loading: true };
}

function ImageContentView({ image }: { image: ImageContent | undefined }) {
  const { url, loading } = useImageUrl(image);
  if (!image) {
    return (
      <div className="absolute inset-0 grid place-items-center rounded border border-dashed border-zinc-300 text-xs text-zinc-400" data-image-empty>
        No image
      </div>
    );
  }
  if (loading) {
    return <div className="absolute inset-0" data-image-loading />;
  }
  if (!url) {
    return (
      <div className="absolute inset-0 grid place-items-center rounded border border-dashed border-zinc-300 text-xs text-zinc-400" data-image-missing>
        Image missing
      </div>
    );
  }
  return (
    <img
      src={url}
      alt={image.alt}
      draggable={false}
      data-image-fit={image.fit}
      className="absolute inset-0 size-full select-none"
      style={{ objectFit: OBJECT_FIT[image.fit] }}
    />
  );
}

function LineContentView({ line, theme }: { line: LineContent; theme: Theme }) {
  const [ref, { width, height }] = useElementSize<HTMLDivElement>();
  const color = resolveColor(line.color, theme);
  const horizontal = width >= height;
  const length = horizontal ? width : height;
  const cross = (horizontal ? height : width) / 2;
  const head = Math.min(Math.max(8, line.width * 4), length);
  const arrow = line.form === "arrow";
  // The shaft stops where the head starts, so a thick line does not poke through the tip.
  const shaftEnd = arrow ? length - head * 0.6 : length;
  // Pad the line a stroke-half from the ends so round caps are not clipped by the box.
  const pad = line.width / 2;
  const point = (along: number, across: number) => (horizontal ? `${along},${across}` : `${across},${along}`);
  return (
    <div ref={ref} className="absolute inset-0" data-line={line.form}>
      {width > 0 && height > 0 && (
        <svg width={width} height={height} className="block overflow-visible" aria-hidden>
          <line
            x1={horizontal ? pad : cross}
            y1={horizontal ? cross : pad}
            x2={horizontal ? Math.max(pad, shaftEnd - pad) : cross}
            y2={horizontal ? cross : Math.max(pad, shaftEnd - pad)}
            stroke={color}
            strokeWidth={line.width}
            strokeLinecap="round"
          />
          {arrow && (
            <polygon
              points={[point(length, cross), point(length - head, cross - head / 2), point(length - head, cross + head / 2)].join(" ")}
              fill={color}
              stroke={color}
              strokeWidth={1}
              strokeLinejoin="round"
            />
          )}
        </svg>
      )}
    </div>
  );
}
