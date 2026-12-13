export type PlotClickAxis = "x" | "y";

export type PlotCoordinateChart = {
  containPixel: (finder: "grid", value: number[]) => boolean;
  convertFromPixel: (
    finder: { xAxisIndex: 0 } | { yAxisIndex: 0 },
    value: number,
  ) => unknown;
};

export type NativeModifierEvent = {
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  button?: number;
  clientX?: number;
  clientY?: number;
  preventDefault?: () => void;
};

export type ClientPoint = {
  clientX: number;
  clientY: number;
};

export function extractNativeEvent(eventLike: unknown): NativeModifierEvent | undefined {
  if (!eventLike || typeof eventLike !== "object") return undefined;
  const candidate = eventLike as {
    event?: NativeModifierEvent & { event?: NativeModifierEvent };
  } & NativeModifierEvent;
  if (candidate.event && typeof candidate.event === "object") {
    if (candidate.event.event && typeof candidate.event.event === "object") {
      return candidate.event.event;
    }
    return candidate.event;
  }
  return candidate;
}

export function extractClientPoint(eventLike: unknown): ClientPoint | null {
  const native = extractNativeEvent(eventLike);
  if (
    native &&
    typeof native.clientX === "number" &&
    Number.isFinite(native.clientX) &&
    typeof native.clientY === "number" &&
    Number.isFinite(native.clientY)
  ) {
    return { clientX: native.clientX, clientY: native.clientY };
  }
  return null;
}

export function preventNativeDefault(eventLike: unknown): boolean {
  const native = extractNativeEvent(eventLike);
  if (native && typeof native.preventDefault === "function") {
    native.preventDefault();
    return true;
  }
  return false;
}

// One user interaction can fire both an ECharts element event (`chart.on`) and a ZRender canvas event (`zr.on`) in
// the same microtask turn.
export function createEventDeduper(): {
  isHandled: (nativeEvent: unknown) => boolean;
  markHandled: (nativeEvent: unknown) => void;
} {
  let handledThisTick = false;
  let lastHandledNativeEvent: unknown = null;
  return {
    isHandled(nativeEvent: unknown): boolean {
      return handledThisTick || (Boolean(nativeEvent) && nativeEvent === lastHandledNativeEvent);
    },
    markHandled(nativeEvent: unknown): void {
      handledThisTick = true;
      if (nativeEvent) lastHandledNativeEvent = nativeEvent;
      queueMicrotask(() => {
        handledThisTick = false;
        if (nativeEvent && lastHandledNativeEvent === nativeEvent) {
          lastHandledNativeEvent = null;
        }
      });
    },
  };
}

export function isAdditiveModifier(eventLike: unknown): boolean {
  const native = extractNativeEvent(eventLike);
  return Boolean(native?.ctrlKey || native?.metaKey || native?.shiftKey);
}

export function clampCategoryIndex(rawIndex: unknown, categoryCount: number): number | null {
  if (categoryCount <= 0) return null;
  if (typeof rawIndex !== "number" || !Number.isFinite(rawIndex)) return null;
  const rounded = Math.round(rawIndex);
  if (rounded <= 0) return 0;
  if (rounded >= categoryCount) return categoryCount - 1;
  return rounded;
}

export function isPointInPlotGrid(
  chart: Pick<PlotCoordinateChart, "containPixel">,
  point: [number, number],
): boolean {
  try {
    return Boolean(chart.containPixel("grid", point));
  } catch {
    return false;
  }
}

export function resolvePlotCategoryIndex(
  chart: PlotCoordinateChart,
  point: [number, number],
  axis: PlotClickAxis,
  categoryCount: number,
): number | null {
  if (categoryCount <= 0) return null;
  if (!isPointInPlotGrid(chart, point)) return null;
  try {
    const rawIndex =
      axis === "x"
        ? chart.convertFromPixel({ xAxisIndex: 0 }, point[0])
        : chart.convertFromPixel({ yAxisIndex: 0 }, point[1]);
    return clampCategoryIndex(rawIndex, categoryCount);
  } catch {
    return null;
  }
}

export function clampRowIndex(index: number, rowCount: number): number {
  if (rowCount <= 0) return -1;
  if (!Number.isFinite(index)) return 0;
  const truncated = Math.trunc(index);
  if (truncated <= 0) return 0;
  if (truncated >= rowCount) return rowCount - 1;
  return truncated;
}

export function nextRowIndexForKey(
  currentIndex: number,
  key: string,
  rowCount: number,
  pageSize = 10,
): number | null {
  if (rowCount <= 0) return null;
  const current = clampRowIndex(currentIndex, rowCount);
  const step = Math.max(1, Math.trunc(pageSize));
  switch (key) {
    case "ArrowDown":
      return clampRowIndex(current + 1, rowCount);
    case "ArrowUp":
      return clampRowIndex(current - 1, rowCount);
    case "Home":
      return 0;
    case "End":
      return rowCount - 1;
    case "PageDown":
      return clampRowIndex(current + step, rowCount);
    case "PageUp":
      return clampRowIndex(current - step, rowCount);
    default:
      return null;
  }
}

// The table body always exposes exactly one tab stop, even when the active row has scrolled out of the virtualised
// window.
export function resolveRovingTabStopIndex(
  activeIndex: number,
  renderedIndices: readonly number[],
  rowCount: number,
  fallbackVisibleIndex?: number,
): number {
  if (rowCount <= 0 || renderedIndices.length === 0) return -1;
  const clamped = clampRowIndex(activeIndex, rowCount);
  if (renderedIndices.includes(clamped)) return clamped;
  if (
    fallbackVisibleIndex !== undefined &&
    renderedIndices.includes(fallbackVisibleIndex)
  ) {
    return fallbackVisibleIndex;
  }
  return renderedIndices[0]!;
}

export function computeRowScrollTop(params: {
  rowIndex: number;
  rowHeight: number;
  headerHeight: number;
  totalsRowHeight?: number;
  viewportHeight: number;
  currentScrollTop: number;
}): number {
  const {
    rowIndex,
    rowHeight,
    headerHeight,
    totalsRowHeight = 0,
    viewportHeight,
    currentScrollTop,
  } = params;
  const safeRowIdx = Math.max(0, Math.trunc(rowIndex));
  const rowTopInBody = safeRowIdx * rowHeight;
  const rowBottomInBody = (safeRowIdx + 1) * rowHeight;
  const visibleBodyHeight = Math.max(rowHeight, viewportHeight - headerHeight - totalsRowHeight);

  if (rowTopInBody < currentScrollTop) {
    return rowTopInBody;
  }
  if (rowBottomInBody > currentScrollTop + visibleBodyHeight) {
    return Math.max(0, rowBottomInBody - visibleBodyHeight);
  }
  return currentScrollTop;
}
