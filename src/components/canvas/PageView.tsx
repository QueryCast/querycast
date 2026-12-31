import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type Ref } from "react";
import GridLayout, {
  type EventCallback,
  type Layout,
  type LayoutItem as GridLayoutItem,
  type ResizeHandleAxis,
} from "react-grid-layout";
import { noOverlapCompactor, setTransform, transformStrategy, type PositionStrategy } from "react-grid-layout/core";
import { isDataWidget, isDecoration, resolvePage } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { DataWidget, DecorationWidget, Page, Widget, WidgetLayout } from "../../document/types";
import { useBoxWidth } from "../../hooks/useBoxWidth";
import { useUiStore } from "../../ui/store";
import { DEVICE_WIDTH, useViewportStore } from "../../ui/viewport";
import { insertChart } from "../../widgets/actions";
import { alignmentGuides, decorationPaintOrder, moveGroup } from "../../widgets/canvasTools";
import { GRID_COLS, GRID_MARGIN, GRID_ROW_HEIGHT, minSizeFor } from "../../widgets/meta";
import { holdIntentAt, resolveMove, resolveResize, type HoldIntent } from "../../widgets/placement";
import { placeReportControls, reportControlHiddenReason, widgetsOnPage } from "../../widgets/reportControls";
import {
  BREAKPOINT_COLS,
  breakpointFor,
  deriveLayout,
  EDIT_THRESHOLDS,
  flowingDecorations,
  PAGE_MAX_WIDTH,
  readingOrder,
  VIEW_THRESHOLDS,
  visibleDecorations,
  type Breakpoint,
  type LayoutItem,
} from "../../widgets/responsive";
import { DecorationCell } from "../decorations/DecorationCell";
import { ElementContextMenu } from "./ElementContextMenu";
import { EmptyPage } from "./EmptyPage";
import { FIELD_DRAG_MIME, readDraggedField } from "./fieldDrag";
import { GridCell } from "./GridCell";
import { buildWidgetMenuItems } from "./widgetMenu";
import "./canvas.css";

const DRAG_THRESHOLD_PX = 4;
const INSERT_HOLD_MS = 300;
const GRID_MARGIN_PAIR: readonly [number, number] = [GRID_MARGIN, GRID_MARGIN];
const ZERO_PADDING: readonly [number, number] = [0, 0];

const HANDLES: readonly ResizeHandleAxis[] = ["n", "e", "s", "w", "ne", "nw", "se", "sw"];

type GuideLine = { axis: "x" | "y"; at: number; px: number };
type ShiftMap = Record<string, { x: number; y: number }>;

type GroupDragState = {
  draggedId: string;
  origin: WidgetLayout;
  memberIds: string[];
  hasLocked: boolean;
};

const renderHandle = (axis: ResizeHandleAxis, ref: Ref<HTMLElement>) => (
  <span ref={ref} className={`qc-handle qc-handle-${axis}`} />
);

function eventClientPoint(e: Event): { x: number; y: number } | null {
  if ("clientX" in e && "clientY" in e && typeof e.clientX === "number" && typeof e.clientY === "number") {
    return { x: e.clientX, y: e.clientY };
  }
  return null;
}

function samePositions(a: Layout, b: Layout): boolean {
  if (a.length !== b.length) return false;
  const byId = new Map(b.map((item) => [item.i, item]));
  return a.every((item) => {
    const other = byId.get(item.i);
    return other !== undefined && item.x === other.x && item.y === other.y && item.w === other.w && item.h === other.h;
  });
}

function sameShifts(a: ShiftMap, b: ShiftMap): boolean {
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every((k) => b[k] !== undefined && a[k]!.x === b[k]!.x && a[k]!.y === b[k]!.y);
}

function guideLines(rect: WidgetLayout, others: readonly WidgetLayout[], pitch: { x: number; y: number }): GuideLine[] {
  return alignmentGuides(rect, others).map((g) => {
    if (g.axis === "x") {
      let px: number;
      if (g.at === rect.x) px = g.at * pitch.x;
      else if (g.at === rect.x + rect.w) px = g.at * pitch.x - GRID_MARGIN;
      else px = g.at * pitch.x - GRID_MARGIN / 2;
      return { axis: "x", at: g.at, px };
    }
    let px: number;
    if (g.at === rect.y) px = g.at * pitch.y;
    else if (g.at === rect.y + rect.h) px = g.at * pitch.y - GRID_MARGIN;
    else px = g.at * pitch.y - GRID_MARGIN / 2;
    return { axis: "y", at: g.at, px };
  });
}

// RGL draws a widget mid-gesture at raw pointer pixels. Drawing it on the cell it will drop into makes the dots the
// thresholds: an edge jumps to the next dot once the pointer is past halfway, and lands where it is drawn.
function gridSnapStrategy(pitch: { x: number; y: number }, cols: number): PositionStrategy {
  // A west or north resize keeps the far edge on its grid line and RGL derives the start from the size, so anchor on
  // that edge when it sits on a line; rounding both ends independently can disagree at the halfway pixel.
  const snap = (start: number, size: number, step: number) => {
    const cells = Math.max(1, Math.round((size + GRID_MARGIN) / step));
    const end = start + size + GRID_MARGIN;
    const endCell = Math.round(end / step);
    const from = Math.abs(endCell * step - end) <= 1 ? endCell - cells : Math.round(start / step);
    return { from, cells };
  };
  // Same rounding as RGL for resting widgets, so every gutter stays exactly GRID_MARGIN wide.
  const span = (from: number, cells: number, step: number) => Math.round((from + cells) * step) - Math.round(from * step) - GRID_MARGIN;
  return {
    ...transformStrategy,
    calcStyle: ({ left, top, width, height }) => {
      const sx = snap(left, width, pitch.x);
      const sy = snap(top, height, pitch.y);
      const w = Math.min(sx.cells, cols);
      const x = Math.min(Math.max(0, sx.from), cols - w);
      const y = Math.max(0, sy.from);
      return setTransform({
        left: Math.round(x * pitch.x),
        top: Math.round(y * pitch.y),
        width: span(x, w, pitch.x),
        height: span(y, sy.cells, pitch.y),
      });
    },
  };
}

function reportControlHiddenReasons(pages: Page[], page: Page): Map<string, string> {
  const out = new Map<string, string>();
  for (const { control } of placeReportControls({ pages }, page)) {
    const reason = reportControlHiddenReason(control, page);
    if (reason) out.set(control.id, reason);
  }
  return out;
}

// The height is rounded to whole pixels, so allow one more.
const rowsFor = (height: number) => Math.ceil((height + 1 + GRID_MARGIN) / (GRID_ROW_HEIGHT + GRID_MARGIN));

function gridLayout(widgets: DataWidget[], flowing: DecorationWidget[], bp: Breakpoint, textHeights: Record<string, number>): Layout {
  if (bp === "wide") {
    return widgets.map((w) => {
      const min = minSizeFor(w.type);
      return {
        i: w.id,
        x: w.layout.x,
        y: w.layout.y,
        w: w.layout.w,
        h: w.layout.h,
        minW: min.w,
        minH: min.h,
        ...(w.locked ? { isDraggable: false, isResizable: false } : {}),
      };
    });
  }
  const items: LayoutItem[] = [
    ...widgets,
    ...flowing.map((d) => ({
      id: d.id,
      type: (d.kind === "image" ? "image" : "text") as LayoutItem["type"],
      layout: d.layout,
      contentRows: rowsFor(textHeights[d.id] ?? 0),
    })),
  ];
  const derived = deriveLayout(items, bp);
  return items.map((w) => ({ i: w.id, ...derived[w.id]!, static: true }));
}

function menuItemsFor(pages: Page[], allWidgets: Widget[], widgetId: string, selectedIds: readonly string[]) {
  const primary = allWidgets.find((w) => w.id === widgetId);
  if (!primary) return null;
  const selected = selectedIds.map((id) => allWidgets.find((w) => w.id === id)).filter((w): w is Widget => w !== undefined);
  return buildWidgetMenuItems(pages, primary, selected.some((w) => w.id === primary.id) ? selected : [primary]);
}

// RGL would push any widget the dragged one touches below it, swapping neighbours. Instead the grid allows overlap
// for the gesture and `resolveMove` decides the outcome. Charts that make way slide with the CSS `translate`
// property because RGL owns `transform`.
type MoveState = {
  origin: GridLayoutItem | null;
  over: string | null;
  held: HoldIntent | null;
  timer?: ReturnType<typeof setTimeout>;
  last?: { l: Layout; n: GridLayoutItem };
};

// The page's widgets and its two grid layouts. Its own hook so PageView's gesture callbacks receive frozen values,
// which React Compiler can memoize across PageView's later hooks.
export function usePageGrid(page: Page, editing: boolean, bp: Breakpoint) {
  const pages = useDocumentStore((s) => s.report.pages);
  const textHeights = useViewportStore((s) => s.textHeights);
  // Data widgets never overlap; decorations live in a background grid that allows overlap. Below the wide breakpoint,
  // shapes and lines are hidden while text boxes and images flow in reading order with data widgets.
  const hiddenReasons = reportControlHiddenReasons(pages, page);
  const shown = widgetsOnPage({ pages }, page);
  const allWidgets = editing || hiddenReasons.size === 0 ? shown : shown.filter((w) => !hiddenReasons.has(w.id));

  const widgets = allWidgets.filter(isDataWidget);
  const decorations = allWidgets.filter(isDecoration);
  const background = bp === "wide" ? decorationPaintOrder(visibleDecorations(decorations, bp)) : [];
  const flowing = flowingDecorations(decorations, bp);
  const bgLayout: Layout = background.map((d) => ({
    i: d.id,
    x: d.layout.x,
    y: d.layout.y,
    w: d.layout.w,
    h: d.layout.h,
    minW: d.kind === "text" ? 4 : 1,
    minH: d.kind === "text" ? 3 : 1,
    ...(d.locked ? { isDraggable: false, isResizable: false } : {}),
  }));
  // Wide is the saved layout (the only editable one); the others are derived from it and never written back.
  const layout = gridLayout(widgets, flowing, bp, textHeights);
  // Tab and screen readers follow the DOM, so cells render in the reading order every breakpoint lays them out in.
  const cells = readingOrder([...widgets, ...flowing].map((w, i) => ({ id: w.id, layout: w.layout, decoration: i >= widgets.length })));
  return { hiddenReasons, allWidgets, widgets, background, flowing, bgLayout, layout, cells };
}

export function PageView() {
  const activePageId = useUiStore((s) => s.activePageId);
  const editing = useUiStore((s) => s.mode === "edit");
  const pages = useDocumentStore((s) => s.report.pages);
  const page = useDocumentStore((s) => resolvePage(s.report.pages, activePageId));
  const setLayouts = useDocumentStore((s) => s.setLayouts);
  const applyLayouts = useDocumentStore((s) => s.applyLayouts);
  const fullWidth = useDocumentStore((s) => s.report.layout?.width === "full");
  const device = useViewportStore((s) => (editing ? s.device : "desktop"));
  const deviceWidth = DEVICE_WIDTH[device];
  const pageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const scrollEpoch = useUiStore((s) => s.canvasScrollEpoch);
  // The scroll container is reused across mode, report and page switches.
  useLayoutEffect(() => {
    canvasRef.current?.scrollTo(0, 0);
  }, [scrollEpoch, page.id]);
  const [frameRef, frameWidth] = useBoxWidth<HTMLDivElement>();
  const [gridBoxRef, gridWidth] = useBoxWidth<HTMLDivElement>();
  const [dropping, setDropping] = useState(false);
  const [guides, setGuides] = useState<GuideLine[]>([]);
  const [widgetMenu, setWidgetMenu] = useState<{ x: number; y: number; widgetId: string } | null>(null);
  const closeWidgetMenu = () => setWidgetMenu(null);
  const openWidgetMenu = (widgetId: string, x: number, y: number) => {
    setWidgetMenu({ widgetId, x, y });
  };

  const [menuScope, setMenuScope] = useState({ pageId: page.id, editing });
  if (menuScope.pageId !== page.id || menuScope.editing !== editing) {
    setMenuScope({ pageId: page.id, editing });
    if (widgetMenu !== null) setWidgetMenu(null);
  }

  // A device preview emulates a real viewer's window, so it uses the view thresholds even while editing.
  // The gutter width is measured from where the frame starts, not from the scrollbar: browsers disagree on
  // `scrollbar-gutter: both-edges` arithmetic, and headless ones hide the scrollbar but still reserve the track.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const frame = frameRef.current;
    if (!canvas || !frame || deviceWidth) return;
    const track = Math.max(0, Math.round(frame.getBoundingClientRect().left - canvas.getBoundingClientRect().left));
    document.documentElement.style.setProperty("--qc-gutter", `${track}px`);
  }, [frameWidth, deviceWidth, frameRef]);

  const bp = breakpointFor(frameWidth, editing && !deviceWidth ? EDIT_THRESHOLDS : VIEW_THRESHOLDS);
  const wide = bp === "wide";
  const cols = BREAKPOINT_COLS[bp];
  const setBreakpoint = useViewportStore((s) => s.setBreakpoint);
  useEffect(() => {
    setBreakpoint(bp);
    return () => setBreakpoint("wide");
  }, [bp, setBreakpoint]);

  // RGL only resyncs its internal layout when the `layout` prop's identity changes. When a drop or resize snaps back to
  // its saved coordinates, mirror RGL's dropped layout for one effect cycle so clearing it snaps back.
  const [bgRevert, setBgRevert] = useState<Layout | null>(null);
  const [fgRevert, setFgRevert] = useState<Layout | null>(null);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- RGL must commit `bgRevert` before clearing it to trigger a resync
    if (bgRevert) setBgRevert(null);
  }, [bgRevert]);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- RGL must commit `fgRevert` before clearing it to trigger a resync
    if (fgRevert) setFgRevert(null);
  }, [fgRevert]);

  // Clear temporary `translate` shifts in the same render RGL syncs `props.layout` into its internal state,
  // so `transform` and `translate` transition together without a one-frame jump.
  const [shifts, setShifts] = useState<ShiftMap>({});
  const [clearingShifts, setClearingShifts] = useState(false);
  useEffect(() => {
    if (!clearingShifts) return;
    // oxlint-disable-next-line react/set-state-in-effect -- batch shift reset with RGL's post-commit layout sync effect
    setClearingShifts(false);
    setShifts({});
  }, [clearingShifts]);

  const groupDrag = useRef<GroupDragState | null>(null);
  const [gesture, setGesture] = useState<"move" | "resize" | null>(null);
  const [ghost, setGhost] = useState<GridLayoutItem | null>(null);
  const move = useRef<MoveState>({ origin: null, over: null, held: null });
  const resizeFrom = useRef<GridLayoutItem | null>(null);
  const selectedWidgetIds = useUiStore((s) => s.selectedWidgetIds);

  const { hiddenReasons, allWidgets, background, bgLayout, layout, cells } = usePageGrid(page, editing, bp);

  const gridConfig = { cols, rowHeight: GRID_ROW_HEIGHT, margin: GRID_MARGIN_PAIR, containerPadding: ZERO_PADDING };
  const dragConfig = { enabled: editing && wide, handle: ".qc-drag", cancel: ".qc-nodrag", threshold: DRAG_THRESHOLD_PX };
  const resizeConfig = { enabled: editing && wide, handles: HANDLES, handleComponent: renderHandle };

  // One history step for the whole gesture, pushed widgets included.
  const commit = (next: Layout, movedId: string) => {
    if (useUiStore.getState().mode !== "edit" || useViewportStore.getState().breakpoint !== "wide") return;
    const map: Record<string, WidgetLayout> = {};
    for (const l of next) map[l.i] = { x: l.x, y: l.y, w: l.w, h: l.h };
    setLayouts(page.id, map, { moved: [movedId] });
  };

  const commitOrRevert = (resolved: Layout, rglLayout: Layout, saved: Layout, movedId: string, setRevert: (l: Layout | null) => void) => {
    const editable = useUiStore.getState().mode === "edit" && useViewportStore.getState().breakpoint === "wide";
    if (!editable || samePositions(resolved, saved)) {
      if (!samePositions(rglLayout, saved)) setRevert(rglLayout);
      return;
    }
    commit(resolved, movedId);
  };

  const colWidth = (gridWidth - GRID_MARGIN * (cols - 1)) / cols;
  const pitch = { x: colWidth + GRID_MARGIN, y: GRID_ROW_HEIGHT + GRID_MARGIN, colWidth };
  const positionStrategy = gridSnapStrategy(pitch, cols);

  const otherLayoutsFor = (id: string): WidgetLayout[] => allWidgets.filter((w) => w.id !== id).map((w) => w.layout);

  const startGroupDragIfApplicable = (o: GridLayoutItem): boolean => {
    const sel = useUiStore.getState().selectedWidgetIds;
    const renderedIds = new Set(allWidgets.map((w) => w.id));
    const memberIds = sel.filter((id) => renderedIds.has(id));
    if (memberIds.length >= 2 && memberIds.includes(o.i)) {
      const hasLocked = allWidgets.some((w) => memberIds.includes(w.id) && Boolean(w.locked));
      groupDrag.current = {
        draggedId: o.i,
        origin: { x: o.x, y: o.y, w: o.w, h: o.h },
        memberIds,
        hasLocked,
      };
      return true;
    }
    groupDrag.current = null;
    return false;
  };

  const applyGroupShifts = (gd: GroupDragState, dx: number, dy: number) => {
    const nextShifts: ShiftMap = {};
    if (dx !== 0 || dy !== 0) {
      const x = Math.round(dx * pitch.x);
      const y = Math.round(dy * pitch.y);
      for (const id of gd.memberIds) {
        if (id !== gd.draggedId) nextShifts[id] = { x, y };
      }
    }
    setShifts((prev) => (sameShifts(prev, nextShifts) ? prev : nextShifts));
  };

  const finishGroupDrag = (next: Layout, n: GridLayoutItem, saved: Layout, setRevert: (l: Layout | null) => void) => {
    const gd = groupDrag.current!;
    groupDrag.current = null;
    setClearingShifts(true);
    const dx = n.x - gd.origin.x;
    const dy = n.y - gd.origin.y;
    if (dx === 0 && dy === 0) {
      if (!samePositions(next, saved)) setRevert(next);
      return;
    }

    if (gd.hasLocked) {
      setRevert(next);
      useUiStore.getState().showCanvasNotice("Unlock all selected widgets to move them together");
      return;
    }

    const moved = moveGroup(allWidgets, gd.memberIds, dx, dy, cols);
    if (!moved) {
      setRevert(next);
      const outOfBounds = allWidgets
        .filter((w) => gd.memberIds.includes(w.id))
        .some((w) => w.layout.x + dx < 0 || w.layout.x + dx + w.layout.w > cols || w.layout.y + dy < 0);
      useUiStore
        .getState()
        .showCanvasNotice(
          outOfBounds ? "Can't move outside the page grid" : "Can't move here: it would overlap another chart or control",
        );
      return;
    }

    applyLayouts(page.id, moved, { moved: gd.memberIds });
  };

  const onBgDragStart: EventCallback = (_l, o) => {
    if (!o) return;
    setClearingShifts(false);
    setBgRevert(null);
    startGroupDragIfApplicable(o);
  };
  const onBgDrag: EventCallback = (_l, _o, n) => {
    if (!n) return;
    if (groupDrag.current) {
      applyGroupShifts(groupDrag.current, n.x - groupDrag.current.origin.x, n.y - groupDrag.current.origin.y);
      return;
    }
    setGuides(guideLines(n, otherLayoutsFor(n.i), pitch));
  };
  const onBgDragStop: EventCallback = (next, _o, n) => {
    setGuides([]);
    if (!n) return;
    if (groupDrag.current) {
      finishGroupDrag(next, n, bgLayout, setBgRevert);
      return;
    }
    commitOrRevert(next, next, bgLayout, n.i, setBgRevert);
  };

  const onBgResizeStart: EventCallback = () => setBgRevert(null);
  const onBgResize: EventCallback = (_l, _o, n) => {
    if (n) setGuides(guideLines(n, otherLayoutsFor(n.i), pitch));
  };
  const onBgResizeStop: EventCallback = (next, _o, n) => {
    setGuides([]);
    if (n) commitOrRevert(next, next, bgLayout, n.i, setBgRevert);
  };

  // One dot per column and row, in the middle of the gutter before each, so every card edge sits half a gutter inside
  // a line of dots.
  const showDots = editing && wide && !deviceWidth;
  const empty = allWidgets.length === 0;

  const resolve = (l: Layout, n: GridLayoutItem) =>
    resolveMove(l, n.i, { x: n.x, y: n.y }, { hold: move.current.held, origin: move.current.origin ?? undefined, cols, pitch });

  const showPreview = (l: Layout, n: GridLayoutItem) => {
    const out = resolve(l, n);
    const nextShifts: ShiftMap = {};
    out.forEach((r, k) => {
      const was = l[k]!;
      if (r.i !== n.i && (r.x !== was.x || r.y !== was.y)) nextShifts[r.i] = { x: (r.x - was.x) * pitch.x, y: (r.y - was.y) * pitch.y };
    });
    const nextGhost = out.find((r) => r.i === n.i)!;
    setGhost((prev) =>
      prev && prev.x === nextGhost.x && prev.y === nextGhost.y && prev.w === nextGhost.w && prev.h === nextGhost.h ? prev : nextGhost,
    );
    setShifts((prev) => (sameShifts(prev, nextShifts) ? prev : nextShifts));
    setGuides(guideLines(nextGhost, otherLayoutsFor(n.i), pitch));
  };

  const onMoveStart: EventCallback = (_l, o) => {
    if (!o) return;
    setClearingShifts(false);
    setFgRevert(null);
    const isGroup = startGroupDragIfApplicable(o);
    move.current = { origin: { ...o }, over: null, held: null };
    setGesture("move");
    if (isGroup) setGhost(null);
  };
  const onMove: EventCallback = (l, _o, n, _p, e) => {
    if (!n) return;
    if (groupDrag.current) {
      applyGroupShifts(groupDrag.current, n.x - groupDrag.current.origin.x, n.y - groupDrag.current.origin.y);
      return;
    }
    const m = move.current;
    m.last = { l, n };
    const rect = gridBoxRef.current?.getBoundingClientRect();
    const pt = eventClientPoint(e);
    const intent = rect && pt && m.origin ? holdIntentAt(l, m.origin, { x: (pt.x - rect.left) / pitch.x, y: (pt.y - rect.top) / pitch.y }) : null;
    const key = intent ? `${intent.id}:${intent.kind}` : null;
    if (key !== m.over) {
      clearTimeout(m.timer);
      m.over = key;
      m.held = null;
      if (intent)
        m.timer = setTimeout(() => {
          m.held = intent;
          if (m.last) showPreview(m.last.l, m.last.n);
        }, INSERT_HOLD_MS);
    }
    showPreview(l, n);
  };
  const onMoveStop: EventCallback = (next, _o, n) => {
    clearTimeout(move.current.timer);
    if (groupDrag.current) {
      move.current = { origin: null, over: null, held: null };
      setGhost(null);
      setGesture(null);
      setGuides([]);
      if (n) finishGroupDrag(next, n, layout, setFgRevert);
      else {
        groupDrag.current = null;
        setClearingShifts(true);
      }
      return;
    }
    const out = n ? resolve(next, n) : null;
    move.current = { origin: null, over: null, held: null };
    setGhost(null);
    setGesture(null);
    setGuides([]);
    setClearingShifts(true);
    if (n && out) commitOrRevert(out, next, layout, n.i, setFgRevert);
  };

  const showResizePreview = (l: Layout, n: GridLayoutItem) => {
    if (!resizeFrom.current) return;
    setGuides(guideLines(n, otherLayoutsFor(n.i), pitch));
    const out = resolveResize(l, n.i, resizeFrom.current, cols);
    const nextShifts: ShiftMap = {};
    out.forEach((r, k) => {
      const was = l[k]!;
      if (r.i !== n.i && (r.x !== was.x || r.y !== was.y)) nextShifts[r.i] = { x: (r.x - was.x) * pitch.x, y: (r.y - was.y) * pitch.y };
    });
    setShifts((prev) => (sameShifts(prev, nextShifts) ? prev : nextShifts));
  };
  const onResizeStart: EventCallback = (_l, o) => {
    if (!o) return;
    setClearingShifts(false);
    setFgRevert(null);
    resizeFrom.current = { ...o };
    setGesture("resize");
  };
  const onResize: EventCallback = (l, _o, n) => {
    if (n) showResizePreview(l, n);
  };
  const onResizeStop: EventCallback = (next, _o, n) => {
    const origin = resizeFrom.current;
    resizeFrom.current = null;
    setGesture(null);
    setGuides([]);
    setClearingShifts(true);
    if (!n) return;
    const out = origin ? resolveResize(next, n.i, origin, cols) : next;
    commitOrRevert(out, next, layout, n.i, setFgRevert);
  };

  const onDragOver = (e: DragEvent) => {
    if (!editing || !wide || !e.dataTransfer.types.includes(FIELD_DRAG_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dropping) setDropping(true);
  };
  const onDrop = (e: DragEvent) => {
    setDropping(false);
    if (!editing || !wide) return;
    const dragged = readDraggedField(e.dataTransfer);
    if (!dragged) return;
    e.preventDefault();
    const rect = gridBoxRef.current?.getBoundingClientRect();
    const field = useDocumentStore.getState().report.dataSources.find((d) => d.id === dragged.dataSourceId)?.fields.find((f) => f.id === dragged.fieldId);
    if (!rect || !field) return;
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * GRID_COLS);
    const y = Math.floor((e.clientY - rect.top) / (GRID_ROW_HEIGHT + GRID_MARGIN));
    void insertChart("bar", { dataSourceId: dragged.dataSourceId, field, at: { x: Math.max(0, x), y: Math.max(0, y) } });
  };

  const widgetMenuItems = widgetMenu && editing ? menuItemsFor(pages, allWidgets, widgetMenu.widgetId, selectedWidgetIds) : null;

  useLayoutEffect(() => {
    const pageEl = pageRef.current;
    const grid = gridBoxRef.current;
    if (!pageEl || !grid || !showDots || gridWidth <= 0) return;
    const p = pageEl.getBoundingClientRect();
    const g = grid.getBoundingClientRect();
    const set = (name: string, px: number) => pageEl.style.setProperty(name, `${px}px`);
    set("--qc-dot-w", pitch.x);
    set("--qc-dot-h", pitch.y);
    set("--qc-dots-left", g.left - p.left - GRID_MARGIN / 2);
    set("--qc-dots-top", g.top - p.top - GRID_MARGIN / 2);
    set("--qc-dots-width", g.width + GRID_MARGIN + 1);
  }, [showDots, pitch.x, pitch.y, gridWidth, frameWidth, empty, gridBoxRef]);

  // Slide widgets that make way (or follow a group drag). On drop the shift clears in the same render RGL syncs
  // the saved layout, so both transitions run together without jumping.
  useLayoutEffect(() => {
    const items = pageRef.current?.querySelectorAll<HTMLElement>(".qc-cell[data-widget-id]") ?? [];
    for (const el of items) {
      const d = shifts[el.dataset.widgetId!];
      el.style.translate = d ? `${d.x}px ${d.y}px` : "";
    }
  }, [shifts]);

  return (
    <div
      ref={canvasRef}
      className="qc-canvas min-h-0 flex-1 overflow-auto"
      data-preview={(editing && deviceWidth !== null) || undefined}
      data-drop={(editing && dropping) || undefined}
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest("[data-widget-id]")) useUiStore.getState().selectWidget(null);
      }}
      onDragOver={onDragOver}
      onDragLeave={() => setDropping(false)}
      onDrop={onDrop}
    >
      <div
        ref={frameRef}
        className="qc-frame mx-auto flex min-h-full w-full flex-col"
        style={{ maxWidth: deviceWidth ?? undefined }}
        data-device={deviceWidth ? device : undefined}
        data-grid={showDots || undefined}
      >
        <div
          ref={pageRef}
          className={`qc-page relative mx-auto w-full flex-1 pb-48 pt-6 ${bp === "narrow" ? "px-3" : "px-6"}`}
          style={{ maxWidth: fullWidth ? undefined : PAGE_MAX_WIDTH }}
          data-bp={bp}
          data-page-width={fullWidth ? "full" : "fixed"}
          data-grid={showDots || undefined}
        >
          {showDots && <div className="qc-dots" aria-hidden="true" />}
          {editing && empty && <EmptyPage />}
          <div ref={gridBoxRef} className="qc-stack">
            {gridWidth > 0 && background.length > 0 && (
              <div className="qc-bg" data-testid="background-layer">
                <GridLayout
                  className="qc-grid"
                  width={gridWidth}
                  layout={bgRevert ?? bgLayout}
                  gridConfig={gridConfig}
                  positionStrategy={positionStrategy}
                  dragConfig={dragConfig}
                  resizeConfig={resizeConfig}
                  compactor={noOverlapCompactor}
                  onDragStart={onBgDragStart}
                  onDrag={onBgDrag}
                  onDragStop={onBgDragStop}
                  onResizeStart={onBgResizeStart}
                  onResize={onBgResize}
                  onResizeStop={onBgResizeStop}
                >
                  {background.map((d, index) => (
                    <DecorationCell
                      key={d.id}
                      widgetId={d.id}
                      zIndex={index + 1}
                      onWidgetContextMenu={editing ? openWidgetMenu : undefined}
                    />
                  ))}
                </GridLayout>
              </div>
            )}
            <div className="qc-fg" data-move={gesture === "move" || undefined}>
              {ghost && gesture === "move" && (
                <div
                  className="qc-move-ghost"
                  data-testid="move-ghost"
                  style={{
                    transform: `translate(${Math.round(ghost.x * pitch.x)}px, ${Math.round(ghost.y * pitch.y)}px)`,
                    width: Math.round(pitch.colWidth * ghost.w + (ghost.w - 1) * GRID_MARGIN),
                    height: Math.round(GRID_ROW_HEIGHT * ghost.h + (ghost.h - 1) * GRID_MARGIN),
                  }}
                />
              )}
              {gridWidth > 0 && (
                <GridLayout
                  className="qc-grid"
                  width={gridWidth}
                  layout={fgRevert ?? layout}
                  gridConfig={gridConfig}
                  positionStrategy={positionStrategy}
                  dragConfig={dragConfig}
                  resizeConfig={resizeConfig}
                  compactor={noOverlapCompactor}
                  onDragStart={onMoveStart}
                  onDrag={onMove}
                  onDragStop={onMoveStop}
                  onResizeStart={onResizeStart}
                  onResize={onResize}
                  onResizeStop={onResizeStop}
                >
                  {cells.map((c) =>
                    c.decoration ? (
                      <DecorationCell key={c.id} widgetId={c.id} onWidgetContextMenu={editing ? openWidgetMenu : undefined} />
                    ) : (
                      <GridCell
                        key={c.id}
                        widgetId={c.id}
                        dimmedReason={hiddenReasons.get(c.id)}
                        onWidgetContextMenu={editing ? openWidgetMenu : undefined}
                      />
                    ),
                  )}
                </GridLayout>
              )}
            </div>
            {guides.length > 0 && (
              <div className="qc-guides" data-testid="alignment-guides" aria-hidden="true">
                {guides.map((g, i) => (
                  <div
                    key={`${g.axis}:${g.at}:${i}`}
                    className={g.axis === "x" ? "qc-guide qc-guide-x" : "qc-guide qc-guide-y"}
                    data-axis={g.axis}
                    style={g.axis === "x" ? { left: `${Math.round(g.px)}px` } : { top: `${Math.round(g.px)}px` }}
                  />
                ))}
              </div>
            )}
          </div>
          {widgetMenu && widgetMenuItems && (
            <ElementContextMenu
              x={widgetMenu.x}
              y={widgetMenu.y}
              items={widgetMenuItems}
              onClose={closeWidgetMenu}
              ariaLabel="Widget actions"
              testId="widget-menu"
            />
          )}
        </div>
      </div>
    </div>
  );
}
