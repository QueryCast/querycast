import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { CalendarSettings, Granularity } from "../../document/types";
import { Icon } from "../ui/Icon";

export const GRANULARITIES: { value: Granularity; label: string }[] = [
  { value: "year", label: "Year" },
  { value: "quarter", label: "Quarter" },
  { value: "month", label: "Month" },
  { value: "week", label: "Week" },
  { value: "day", label: "Day" },
  { value: "fiscalYear", label: "Fiscal year" },
  { value: "fiscalQuarter", label: "Fiscal quarter" },
  { value: "fiscalPeriod", label: "Fiscal period" },
];

const FISCAL_GRANULARITIES: ReadonlySet<Granularity> = new Set<Granularity>(["fiscalYear", "fiscalQuarter", "fiscalPeriod"]);

export function granularitiesFor(
  calendar: Partial<CalendarSettings> | undefined,
  current?: Granularity,
): { value: Granularity; label: string }[] {
  if ((calendar?.fiscalYearStartMonth ?? 1) !== 1) return GRANULARITIES;
  return GRANULARITIES.filter((g) => !FISCAL_GRANULARITIES.has(g.value) || g.value === current);
}

// The move is committed once, on release. The grip is also a button, so Arrow Up / Down reorder from the keyboard.
export function useSortable(count: number, onMove: (from: number, to: number) => void) {
  const items = useRef<(HTMLElement | null)[]>([]);
  const grips = useRef<(HTMLButtonElement | null)[]>([]);
  const [drag, setDrag] = useState<{ from: number; to: number; dy: number; rects: DOMRect[]; startY: number } | null>(null);
  const focusAfterMove = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (focusAfterMove.current === null) return;
    grips.current[focusAfterMove.current]?.focus();
    focusAfterMove.current = null;
  });

  const targetFor = (from: number, dy: number, rects: DOMRect[]) => {
    const r = rects[from]!;
    const mid = r.top + r.height / 2 + dy;
    let to = from;
    rects.forEach((o, j) => {
      const oMid = o.top + o.height / 2;
      // Non-strict: the lifted row is held inside the list, so at the very end its middle can only just reach the last
      // row's middle.
      if (j < from && mid <= oMid) to = Math.min(to, j);
      if (j > from && mid >= oMid) to = Math.max(to, j);
    });
    return to;
  };

  const shiftFor = (i: number): number => {
    if (!drag) return 0;
    const { from, to, dy, rects } = drag;
    if (i === from) return dy;
    const step = rects[from]!.height + (rects.length > 1 ? rects[1]!.top - rects[0]!.bottom : 0);
    if (from < to && i > from && i <= to) return -step;
    if (to < from && i >= to && i < from) return step;
    return 0;
  };

  return {
    dragging: drag !== null,
    item: (i: number) => ({
      ref: (el: HTMLElement | null) => void (items.current[i] = el),
      "data-sort-dragging": drag?.from === i || undefined,
      style: drag
        ? {
            transform: `translateY(${shiftFor(i)}px)`,
            transition: drag.from === i ? "none" : "transform 150ms ease",
            position: "relative" as const,
            zIndex: drag.from === i ? 10 : undefined,
          }
        : undefined,
    }),
    handle: (i: number, label: string): HandleProps => ({
      label,
      hidden: count < 2,
      active: drag?.from === i,
      gripRef: (el: HTMLButtonElement | null) => void (grips.current[i] = el),
      onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
        if (count < 2 || e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        const rects = items.current.slice(0, count).map((el) => el!.getBoundingClientRect());
        setDrag({ from: i, to: i, dy: 0, rects, startY: e.clientY });
      },
      onPointerMove: (e: PointerEvent<HTMLButtonElement>) => {
        setDrag((d) => {
          if (!d || d.from !== i) return d;
          const first = d.rects[0]!;
          const last = d.rects[count - 1]!;
          const own = d.rects[i]!;
          const dy = Math.max(first.top - own.top, Math.min(last.bottom - own.bottom, e.clientY - d.startY));
          return { ...d, dy, to: targetFor(i, dy, d.rects) };
        });
      },
      onPointerUp: () => {
        if (drag && drag.from === i && drag.to !== i) onMove(i, drag.to);
        setDrag(null);
      },
      onPointerCancel: () => setDrag(null),
      onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => {
        const to = e.key === "ArrowUp" ? i - 1 : e.key === "ArrowDown" ? i + 1 : null;
        if (to === null) return;
        e.preventDefault();
        if (to < 0 || to >= count) return;
        focusAfterMove.current = to;
        onMove(i, to);
      },
    }),
  };
}

export type HandleProps = {
  label: string;
  hidden: boolean;
  active: boolean;
  gripRef: (el: HTMLButtonElement | null) => void;
  onPointerDown: (e: PointerEvent<HTMLButtonElement>) => void;
  onPointerMove: (e: PointerEvent<HTMLButtonElement>) => void;
  onPointerUp: () => void;
  onPointerCancel: () => void;
  onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
};

export function DragHandle({ label, hidden, active, gripRef, ...events }: HandleProps) {
  if (hidden) return null;
  return (
    <button
      ref={gripRef}
      type="button"
      aria-label={label}
      title="Drag to reorder"
      {...events}
      className={`-ml-1 flex h-7 w-4 shrink-0 touch-none items-center justify-center rounded text-zinc-300 transition-colors hover:text-zinc-500 focus-visible:text-zinc-600 ${
        active ? "cursor-grabbing text-zinc-600" : "cursor-grab"
      }`}
    >
      <Icon name="grip" size={14} />
    </button>
  );
}
