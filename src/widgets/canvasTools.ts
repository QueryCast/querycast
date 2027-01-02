// Decorations live in a background layer and may overlap anything; data widgets never overlap each other.
// Operations that would make two data widgets overlap return `null` rather than pushing widgets around.
import { isBackgroundKind, lineOf, shapeOf, textOf } from "../document/decorations";
import { isDataWidget, isDecoration } from "../document/selectors";
import type {
  ChartType,
  ColorRef,
  DecorationWidget,
  LineContent,
  Page,
  ShapeContent,
  Widget,
  WidgetLayout,
  WidgetStyle,
} from "../document/types";
import { isControlType } from "../query/interaction";
import { disambiguateUrlName } from "../query/urlNames";
import { GRID_COLS, isChartType } from "./meta";
import { clampLayout, findFreeSpot } from "./placement";

export function rectsOverlap(a: WidgetLayout, b: WidgetLayout): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export type DataIdMatcher = ReadonlySet<string> | readonly string[] | ((id: string) => boolean);

function resolveDataIds(layoutsById: Readonly<Record<string, WidgetLayout>>, dataIds?: DataIdMatcher): string[] {
  const keys = Object.keys(layoutsById);
  if (!dataIds) return keys;
  if (typeof dataIds === "function") return keys.filter(dataIds);
  const set = dataIds instanceof Set ? dataIds : new Set(dataIds);
  return keys.filter((id) => set.has(id));
}

export function dataOverlaps(
  layoutsById: Readonly<Record<string, WidgetLayout>>,
  dataIds: ReadonlySet<string> | readonly string[],
): boolean {
  const ids = resolveDataIds(layoutsById, dataIds);
  for (let i = 0; i < ids.length; i++) {
    const a = layoutsById[ids[i]!]!;
    for (let j = i + 1; j < ids.length; j++) {
      if (rectsOverlap(a, layoutsById[ids[j]!]!)) return true;
    }
  }
  return false;
}

function movedDataOverlaps(
  layoutsById: Readonly<Record<string, WidgetLayout>>,
  movedIds: ReadonlySet<string>,
  dataIds?: DataIdMatcher,
): boolean {
  const allData = resolveDataIds(layoutsById, dataIds);
  const movedData = allData.filter((id) => movedIds.has(id));
  if (movedData.length === 0) return false;
  for (const id of movedData) {
    const a = layoutsById[id]!;
    for (const otherId of allData) {
      if (otherId === id) continue;
      if (rectsOverlap(a, layoutsById[otherId]!)) return true;
    }
  }
  return false;
}

export type DecorationOrderOp = "front" | "forward" | "backward" | "back";

// Without `z`, shapes and lines sit behind text and images, as PageView paints them.
function defaultDecorationZ(kind: DecorationWidget["kind"]): number {
  return isBackgroundKind(kind) ? 0 : 1;
}

export function decorationPaintOrder<T extends Pick<DecorationWidget, "id" | "kind" | "z">>(
  decorations: readonly T[],
): T[] {
  return decorations
    .map((d, index) => ({ d, index, z: d.z ?? defaultDecorationZ(d.kind) }))
    .sort((a, b) => a.z - b.z || a.index - b.index)
    .map((entry) => entry.d);
}

export function reorderDecoration(
  decorations: readonly Pick<DecorationWidget, "id" | "kind" | "z">[],
  id: string,
  op: DecorationOrderOp,
): Record<string, number> {
  const order = decorationPaintOrder(decorations);
  const idx = order.findIndex((d) => d.id === id);
  if (idx < 0 || order.length <= 1) return {};

  const last = order.length - 1;
  let targetIdx = idx;
  if (op === "front") targetIdx = last;
  else if (op === "forward") targetIdx = Math.min(last, idx + 1);
  else if (op === "backward") targetIdx = Math.max(0, idx - 1);
  else if (op === "back") targetIdx = 0;

  if (targetIdx === idx) return {};

  const next = [...order];
  const [moved] = next.splice(idx, 1);
  next.splice(targetIdx, 0, moved!);

  const changes: Record<string, number> = {};
  for (let i = 0; i < next.length; i++) {
    const d = next[i]!;
    if (d.z !== i) changes[d.id] = i;
  }
  return changes;
}

export function moveGroup(
  widgets: readonly Widget[],
  memberIds: ReadonlySet<string> | readonly string[],
  dx: number,
  dy: number,
  cols = GRID_COLS,
): Record<string, WidgetLayout> | null {
  const memberSet = memberIds instanceof Set ? memberIds : new Set(memberIds);
  const members = widgets.filter((w) => memberSet.has(w.id));
  if (members.length === 0) return {};

  const nextMemberLayouts: Record<string, WidgetLayout> = {};
  for (const m of members) {
    const next: WidgetLayout = { x: m.layout.x + dx, y: m.layout.y + dy, w: m.layout.w, h: m.layout.h };
    if (next.x < 0 || next.x + next.w > cols || next.y < 0) return null;
    nextMemberLayouts[m.id] = next;
  }

  const allLayouts: Record<string, WidgetLayout> = {};
  const dataIds = new Set<string>();
  for (const w of widgets) {
    allLayouts[w.id] = nextMemberLayouts[w.id] ?? w.layout;
    if (isDataWidget(w)) dataIds.add(w.id);
  }
  if (movedDataOverlaps(allLayouts, memberSet, dataIds)) return null;

  return nextMemberLayouts;
}

export type AlignmentGuide = { axis: "x" | "y"; at: number };

// Edges and centres of `rect` that line up exactly with another widget's.
export function alignmentGuides(rect: WidgetLayout, others: readonly WidgetLayout[]): AlignmentGuide[] {
  const x = new Set<number>();
  const y = new Set<number>();
  for (const o of others) {
    if (rect.x === o.x) x.add(rect.x);
    if (rect.x + rect.w / 2 === o.x + o.w / 2) x.add(rect.x + rect.w / 2);
    if (rect.x + rect.w === o.x + o.w) x.add(rect.x + rect.w);
    if (rect.y === o.y) y.add(rect.y);
    if (rect.y + rect.h / 2 === o.y + o.h / 2) y.add(rect.y + rect.h / 2);
    if (rect.y + rect.h === o.y + o.h) y.add(rect.y + rect.h);
  }
  const sorted = (s: Set<number>) => [...s].sort((a, b) => a - b);
  return [
    ...sorted(x).map((at): AlignmentGuide => ({ axis: "x", at })),
    ...sorted(y).map((at): AlignmentGuide => ({ axis: "y", at })),
  ];
}

export type AlignOp = "left" | "center" | "right" | "top" | "middle" | "bottom";
export type DistributeAxis = "horizontal" | "vertical";

export function alignLayouts(
  layouts: Readonly<Record<string, WidgetLayout>>,
  ids: readonly string[],
  op: AlignOp,
  dataIds?: DataIdMatcher,
): Record<string, WidgetLayout> | null {
  const uniqueIds = [...new Set(ids)].filter((id) => layouts[id] !== undefined);
  if (uniqueIds.length < 2) return {};

  const items = uniqueIds.map((id) => ({ id, l: layouts[id]! }));
  const minX = Math.min(...items.map((i) => i.l.x));
  const maxX = Math.max(...items.map((i) => i.l.x + i.l.w));
  const minY = Math.min(...items.map((i) => i.l.y));
  const maxY = Math.max(...items.map((i) => i.l.y + i.l.h));

  const next: Record<string, WidgetLayout> = {};
  for (const { id, l } of items) {
    let x = l.x;
    let y = l.y;
    switch (op) {
      case "left":
        x = minX;
        break;
      case "right":
        x = maxX - l.w;
        break;
      case "center":
        x = Math.round((minX + maxX - l.w) / 2);
        break;
      case "top":
        y = minY;
        break;
      case "bottom":
        y = maxY - l.h;
        break;
      case "middle":
        y = Math.round((minY + maxY - l.h) / 2);
        break;
    }
    next[id] = { x, y, w: l.w, h: l.h };
  }

  const merged = { ...layouts, ...next };
  if (movedDataOverlaps(merged, new Set(uniqueIds), dataIds)) return null;
  return next;
}

export function distributeLayouts(
  layouts: Readonly<Record<string, WidgetLayout>>,
  ids: readonly string[],
  axis: DistributeAxis,
  dataIds?: DataIdMatcher,
): Record<string, WidgetLayout> | null {
  const uniqueIds = [...new Set(ids)].filter((id) => layouts[id] !== undefined);
  if (uniqueIds.length < 3) return {};

  const horizontal = axis === "horizontal";
  const sorted = uniqueIds
    .map((id) => ({ id, l: layouts[id]! }))
    .sort((a, b) =>
      horizontal
        ? a.l.x - b.l.x || a.l.y - b.l.y || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        : a.l.y - b.l.y || a.l.x - b.l.x || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );

  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const firstStart = horizontal ? first.l.x : first.l.y;
  const lastEnd = horizontal ? last.l.x + last.l.w : last.l.y + last.l.h;
  const sumSize = sorted.reduce((acc, item) => acc + (horizontal ? item.l.w : item.l.h), 0);
  const totalGap = lastEnd - firstStart - sumSize;
  const gapCount = sorted.length - 1;

  const next: Record<string, WidgetLayout> = {};
  let prefixSize = 0;
  for (let i = 0; i < sorted.length; i++) {
    const { id, l } = sorted[i]!;
    const size = horizontal ? l.w : l.h;
    const pos =
      i === 0
        ? firstStart
        : i === sorted.length - 1
          ? lastEnd - size
          : Math.round(firstStart + prefixSize + (totalGap * i) / gapCount);
    if (pos < 0) return null;
    next[id] = horizontal ? { x: pos, y: l.y, w: l.w, h: l.h } : { x: l.x, y: pos, w: l.w, h: l.h };
    prefixSize += size;
  }

  const merged = { ...layouts, ...next };
  if (movedDataOverlaps(merged, new Set(uniqueIds), dataIds)) return null;
  return next;
}

const FIELD_BOUND_STYLE_KEYS = ["conditionalFormatting", "heatmaps", "comboSeries", "referenceLines"] as const;

export type CopiedStyle =
  | { kind: "chart"; chartType: ChartType; style: WidgetStyle }
  | { kind: "shape"; shape: ShapeContent }
  | { kind: "line"; line: LineContent }
  | { kind: "text"; color?: ColorRef; background?: ColorRef };

export type StylePatch =
  | { kind: "chart"; style: WidgetStyle }
  | { kind: "shape"; shape: ShapeContent }
  | { kind: "line"; line: LineContent }
  | { kind: "text"; color?: ColorRef; background?: ColorRef };

export function isCopiedStyle(value: Widget | CopiedStyle): value is CopiedStyle {
  return !("layout" in value);
}

export function copyableStyle(source: Widget): CopiedStyle | null {
  if (isDataWidget(source)) {
    if (!isChartType(source.type)) return null;
    const style = structuredClone(source.style);
    delete style.title;
    return { kind: "chart", chartType: source.type, style };
  }
  switch (source.kind) {
    case "shape":
      return { kind: "shape", shape: { ...shapeOf(source) } };
    case "line":
      return { kind: "line", line: { ...lineOf(source) } };
    case "text": {
      const t = textOf(source);
      return {
        kind: "text",
        ...(t.color !== undefined ? { color: t.color } : {}),
        ...(t.background !== undefined ? { background: t.background } : {}),
      };
    }
    case "image":
      return null;
  }
}

export function pasteStyle(source: Widget | CopiedStyle, target: Widget): StylePatch | null {
  const copied = isCopiedStyle(source) ? source : copyableStyle(source);
  if (!copied) return null;

  if (copied.kind === "chart") {
    if (!isDataWidget(target) || !isChartType(target.type)) return null;
    const next: WidgetStyle = structuredClone(copied.style);
    delete next.title;
    if (target.style.title !== undefined) next.title = target.style.title;

    if (copied.chartType !== target.type) {
      // Field-bound rules only transfer between charts of the same type; keep target's own rules otherwise.
      for (const key of FIELD_BOUND_STYLE_KEYS) {
        delete next[key];
        const existing = target.style[key];
        if (existing !== undefined) {
          (next as Record<string, unknown>)[key] = structuredClone(existing);
        }
      }
    }
    return { kind: "chart", style: next };
  }

  if (!isDecoration(target) || target.kind !== copied.kind) return null;

  if (copied.kind === "shape") {
    return { kind: "shape", shape: { ...copied.shape } };
  }
  if (copied.kind === "line") {
    return { kind: "line", line: { ...copied.line } };
  }
  return {
    kind: "text",
    ...(copied.color !== undefined ? { color: copied.color } : {}),
    ...(copied.background !== undefined ? { background: copied.background } : {}),
  };
}

export type PasteWidgetsOptions = {
  cols?: number;
  takenUrlNames?: ReadonlySet<string>;
};

// `reportControl` is dropped: a pasted report control lands on the canvas.
export function pasteWidgets(
  clipboard: readonly Widget[],
  targetPageWidgets: readonly Widget[],
  makeId: () => string,
  makeGroupId: () => string,
  opts: PasteWidgetsOptions = {},
): Widget[] {
  if (clipboard.length === 0) return [];
  const cols = opts.cols ?? GRID_COLS;

  // Count how many clipboard widgets belong to each group; only groups with >= 2 pasted members stay grouped.
  const groupCounts = new Map<string, number>();
  for (const w of clipboard) {
    if (w.groupId) groupCounts.set(w.groupId, (groupCounts.get(w.groupId) ?? 0) + 1);
  }
  const groupRemap = new Map<string, string>();
  for (const [oldId, count] of groupCounts) {
    if (count >= 2) groupRemap.set(oldId, makeGroupId());
  }

  const idRemap = new Map<string, string>();
  for (const src of clipboard) idRemap.set(src.id, makeId());

  const occupiedData: WidgetLayout[] = targetPageWidgets.filter(isDataWidget).map((w) => w.layout);
  const takenNames = opts.takenUrlNames ? new Set(opts.takenUrlNames) : null;
  const pasted: Widget[] = [];

  for (const src of clipboard) {
    const copy: Widget = structuredClone(src);
    copy.id = idRemap.get(src.id)!;
    if (isDataWidget(copy)) {
      delete copy.reportControl;
      if (copy.targetWidgetIds !== undefined) {
        copy.targetWidgetIds = [...new Set(copy.targetWidgetIds.map((id) => idRemap.get(id) ?? id))];
      }
    }
    if (copy.groupId) {
      const remapped = groupRemap.get(copy.groupId);
      if (remapped) copy.groupId = remapped;
      else delete copy.groupId;
    }

    const desired = clampLayout(copy.layout, cols);
    if (isDecoration(copy)) {
      copy.layout = desired;
    } else {
      const fits = !occupiedData.some((o) => rectsOverlap(desired, o));
      copy.layout = fits
        ? desired
        : findFreeSpot(occupiedData, { w: desired.w, h: desired.h }, { cols, from: { x: desired.x, y: desired.y } });
      occupiedData.push(copy.layout);
      if (takenNames && isControlType(copy.type) && copy.urlName) {
        copy.urlName = disambiguateUrlName(copy.urlName, takenNames);
        takenNames.add(copy.urlName);
      }
    }
    pasted.push(copy);
  }

  return pasted;
}

export type GroupCheckResult =
  | { ok: true; homePageId: string; ids: string[] }
  | { ok: false; reason: string };

// Shared by `useDocumentStore.groupWidgets` and the UI menus so grouping rules cannot drift.
export function validateGrouping(
  pages: readonly Pick<Page, "id" | "widgets">[],
  ids: readonly string[],
): GroupCheckResult {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length < 2) {
    return { ok: false, reason: "Select 2 or more widgets to group" };
  }

  const found: { widget: Widget; pageId: string }[] = [];
  for (const id of uniqueIds) {
    let matched: { widget: Widget; pageId: string } | null = null;
    for (const page of pages) {
      const w = page.widgets.find((x) => x.id === id);
      if (w) {
        matched = { widget: w, pageId: page.id };
        break;
      }
    }
    if (!matched) return { ok: false, reason: "Widget not found" };
    found.push(matched);
  }

  if (found.some((entry) => isDataWidget(entry.widget) && entry.widget.reportControl)) {
    return { ok: false, reason: "Report controls in the filter bar can't be grouped" };
  }

  const homePageId = found[0]!.pageId;
  if (found.some((entry) => entry.pageId !== homePageId)) {
    return { ok: false, reason: "Widgets must belong to the same page to group" };
  }

  return { ok: true, homePageId, ids: uniqueIds };
}

export type SelectionSummary = {
  allLocked: boolean;
  sharedGroupId: string | null;
  groupBlockReason: string | null;
  canPasteStyle: boolean;
};

export function summarizeSelection(
  pages: readonly Pick<Page, "id" | "widgets">[],
  widgets: readonly Widget[],
  copiedStyle: CopiedStyle | null,
): SelectionSummary {
  const allLocked = widgets.length > 0 && widgets.every((w) => Boolean(w.locked));
  const firstGroup = widgets[0]?.groupId;
  const sharedGroupId =
    widgets.length > 0 && firstGroup && widgets.every((w) => w.groupId === firstGroup) ? firstGroup : null;
  const groupCheck = sharedGroupId
    ? null
    : validateGrouping(
        pages,
        widgets.map((w) => w.id),
      );
  const groupBlockReason = groupCheck && !groupCheck.ok ? groupCheck.reason : null;
  const canPasteStyle = copiedStyle !== null && widgets.some((w) => pasteStyle(copiedStyle, w) !== null);
  return { allLocked, sharedGroupId, groupBlockReason, canPasteStyle };
}
