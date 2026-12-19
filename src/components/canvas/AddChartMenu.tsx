import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { DECORATION_PRESETS, PRESET_META, type DecorationPreset } from "../../document/decorations";
import { insertDecoration, insertWidget } from "../../widgets/actions";
import { addImageFile, IMAGE_ACCEPT } from "../../widgets/imageFile";
import { CHART_META, CHART_TYPES, CONTROL_META, CONTROL_TYPES_LIST } from "../../widgets/meta";
import type { ChartType, WidgetType } from "../../document/types";
import { useAnchorGeometry } from "../../hooks/useAnchorGeometry";
import { Icon, type IconName } from "../ui/Icon";
import { Popover, returnFocus } from "../ui/Popover";

type AddChoice = WidgetType | DecorationPreset | typeof IMAGE_CHOICE;

export const IMAGE_CHOICE = "image";

const PRESET_ICON: Record<DecorationPreset, IconName> = {
  text: "text",
  rectangle: "rectangle",
  ellipse: "ellipse",
  straightLine: "lineTool",
  arrow: "arrowRight",
  divider: "divider",
};

const isPreset = (v: AddChoice): v is DecorationPreset => (DECORATION_PRESETS as readonly string[]).includes(v);

type SectionId = "numbers" | "compare" | "time" | "share" | "distribute" | "relate" | "maps" | "more" | "controls" | "decor";

const SECTIONS: { id: SectionId; label: string }[] = [
  { id: "numbers", label: "Numbers & tables" },
  { id: "compare", label: "Compare" },
  { id: "time", label: "Over time" },
  { id: "share", label: "Part of a whole" },
  { id: "distribute", label: "Distribution" },
  { id: "relate", label: "Relationships" },
  { id: "maps", label: "Maps" },
  { id: "more", label: "More charts" },
  { id: "controls", label: "Controls" },
  { id: "decor", label: "Text & shapes" },
];

// A chart type missing here falls into "More charts", so a new type always shows up.
const CHART_SECTION: Partial<Record<ChartType, SectionId>> = {
  scorecard: "numbers",
  gauge: "numbers",
  table: "numbers",
  pivot: "numbers",
  bar: "compare",
  combo: "compare",
  waterfall: "compare",
  line: "time",
  area: "time",
  pie: "share",
  treemap: "share",
  funnel: "share",
  scatter: "relate",
  heatmap: "relate",
  histogram: "distribute",
  boxplot: "distribute",
  filledMap: "maps",
  bubbleMap: "maps",
};

type AddOption = { value: AddChoice; label: string; hint: string; icon: IconName; section: SectionId; needsData: boolean };

export const ADD_OPTIONS: AddOption[] = (() => {
  const charts: AddOption[] = CHART_TYPES.map((t) => ({
    value: t,
    label: CHART_META[t].label,
    hint: CHART_META[t].hint,
    icon: CHART_META[t].icon,
    section: CHART_SECTION[t] ?? "more",
    needsData: true,
  }));
  const controls: AddOption[] = CONTROL_TYPES_LIST.map((t) => ({
    value: t,
    label: CONTROL_META[t].label,
    hint: CONTROL_META[t].hint,
    icon: CONTROL_META[t].icon,
    section: "controls",
    needsData: true,
  }));
  const decor: AddOption[] = DECORATION_PRESETS.map((p) => ({
    value: p,
    label: PRESET_META[p].label,
    hint: PRESET_META[p].hint,
    icon: PRESET_ICON[p],
    section: "decor",
    needsData: false,
  }));
  const image: AddOption = { value: IMAGE_CHOICE, label: "Image", hint: "Logo or picture", icon: "image", section: "decor", needsData: false };
  const all = [...charts, ...controls, ...decor, image];
  return SECTIONS.flatMap((s) => all.filter((o) => o.section === s.id));
})();

const COLS = 2;
const COMPACT_BELOW = 640;

const openListeners = new Set<() => void>();
const imagePickers = new Set<() => void>();

export function openAddMenu(): void {
  openListeners.forEach((open) => open());
}

export function addToPage(choice: AddChoice): void {
  if (choice === IMAGE_CHOICE) imagePickers.forEach((pick) => pick());
  else if (isPreset(choice)) insertDecoration(choice);
  else void insertWidget(choice);
}

export function AddChartMenu({ hasSource }: { hasSource: boolean }) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const imageInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const show = () => setOpen(true);
    const pick = () => imageInput.current?.click();
    openListeners.add(show);
    imagePickers.add(pick);
    return () => {
      openListeners.delete(show);
      imagePickers.delete(pick);
    };
  }, []);
  const close = () => {
    setOpen(false);
    returnFocus(anchor);
  };
  const viewportWidth = useAnchorGeometry(open ? anchor : null)?.viewportWidth;
  const compact = viewportWidth !== undefined && viewportWidth < COMPACT_BELOW;
  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className="inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md bg-primary pl-2 pr-1.5 text-[13px] font-medium text-white shadow-sm transition-colors hover:bg-primary-hover active:bg-primary-pressed"
      >
        <Icon name="plus" size={14} />
        Add
        <Icon name="chevronDown" size={14} className="hidden opacity-70 sm:block" />
      </button>
      <input
        ref={imageInput}
        type="file"
        accept={IMAGE_ACCEPT}
        aria-label="Choose an image"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = ""; // allow re-selecting the same file
          if (file) void addImageFile(file);
        }}
      />
      <Popover label="Add to page" anchor={anchor} open={open} onClose={close} width={compact ? 320 : 600} maxHeight={520}>
        <AddMenuBody
          hasSource={hasSource}
          compact={compact}
          onSelect={(v) => {
            close();
            addToPage(v);
          }}
        />
      </Popover>
    </>
  );
}

const matches = (o: AddOption, needle: string) =>
  o.label.toLowerCase().includes(needle) || o.hint.toLowerCase().includes(needle) || sectionLabel(o.section).toLowerCase().includes(needle);
export const sectionLabel = (id: SectionId) => SECTIONS.find((s) => s.id === id)!.label;

function AddMenuBody({ hasSource, compact, onSelect }: { hasSource: boolean; compact: boolean; onSelect: (v: AddChoice) => void }) {
  const [q, setQ] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const cols = compact ? 1 : COLS;
  const needle = q.trim().toLowerCase();
  const filtered = needle ? ADD_OPTIONS.filter((o) => matches(o, needle)) : ADD_OPTIONS;
  const sections = SECTIONS.filter((s) => filtered.some((o) => o.section === s.id));
  const usable = (o: AddOption) => hasSource || !o.needsData;
  const [active, setActive] = useState<AddChoice | null>(null);
  const [current, setCurrent] = useState<SectionId | null>(null);
  const resolvedActive =
    active && filtered.some((o) => o.value === active && usable(o))
      ? active
      : needle
        ? (filtered.find(usable)?.value ?? null)
        : null;

  useLayoutEffect(() => inputRef.current?.focus({ preventScroll: true }), []);

  useEffect(() => {
    if (resolvedActive) listRef.current?.querySelector<HTMLElement>(`[data-value="${resolvedActive}"]`)?.scrollIntoView({ block: "nearest" });
  }, [resolvedActive]);

  // A section picked in the rail stays highlighted until the user scrolls the list themselves: the last sections are
  // too short to reach the top of the list, so the scroll position alone would keep naming the one above them.
  const picked = useRef<SectionId | null>(null);
  const onScroll = () => {
    const list = listRef.current;
    if (!list || picked.current) return;
    // The current section is the last one whose heading has passed a line that slides from the top of the list (when
    // scrolled to the start) to its bottom (at the end). The last sections are too short to reach the top, so a fixed
    // line at the top would skip them; this way each one takes its turn as the list nears its end.
    const max = list.scrollHeight - list.clientHeight;
    const progress = max > 0 ? list.scrollTop / max : 0;
    const box = list.getBoundingClientRect();
    const line = box.top + 24 + progress * Math.max(0, list.clientHeight - 48);
    let at: SectionId | null = null;
    for (const el of list.querySelectorAll<HTMLElement>("[data-section]")) {
      if (el.getBoundingClientRect().top <= line) at = el.dataset.section as SectionId;
    }
    setCurrent(at ?? sections[0]?.id ?? null);
  };
  const userScrolls = () => {
    picked.current = null;
  };

  const jumpTo = (id: SectionId) => {
    const list = listRef.current;
    const el = list?.querySelector<HTMLElement>(`[data-section="${id}"]`);
    if (!list || !el) return;
    picked.current = id;
    list.scrollTo({ top: el.offsetTop - list.offsetTop - 4 });
    setCurrent(id);
    inputRef.current?.focus({ preventScroll: true });
  };

  const move = (key: string) => {
    picked.current = null; // moving through the items scrolls the list: the rail follows again
    const enabled = filtered.filter(usable);
    if (enabled.length === 0) return;
    const i = resolvedActive ? enabled.findIndex((o) => o.value === resolvedActive) : -1;
    if (i < 0) return setActive(enabled[key === "ArrowUp" || key === "ArrowLeft" ? enabled.length - 1 : 0]!.value);
    if (key === "ArrowLeft" || key === "ArrowRight") {
      const next = enabled[i + (key === "ArrowRight" ? 1 : -1)];
      if (next) setActive(next.value);
      return;
    }
    const rows: AddOption[][] = [];
    for (const s of sections) {
      const items = filtered.filter((o) => o.section === s.id);
      for (let r = 0; r < items.length; r += cols) rows.push(items.slice(r, r + cols));
    }
    const r = rows.findIndex((row) => row.some((o) => o.value === resolvedActive));
    const c = rows[r]!.findIndex((o) => o.value === resolvedActive);
    const step = key === "ArrowDown" ? 1 : -1;
    for (let k = r + step; k >= 0 && k < rows.length; k += step) {
      const row = rows[k]!.filter(usable);
      if (row.length === 0) continue;
      const pick = rows[k]![Math.min(c, rows[k]!.length - 1)]!;
      setActive((usable(pick) ? pick : row[0]!).value);
      return;
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      move(e.key);
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && (resolvedActive || !q)) {
      e.preventDefault();
      move(e.key);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const o = filtered.find((x) => x.value === resolvedActive);
      if (o && usable(o)) onSelect(o.value);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      <div className="flex shrink-0 items-center gap-2 border-b border-zinc-100 px-3">
        <Icon name="search" size={14} className="text-zinc-400" />
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search charts, controls and shapes…"
          aria-label="Search what to add"
          className="h-10 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-zinc-400"
        />
      </div>
      <div className="flex min-h-0 flex-1">
        {!compact && !needle && (
          <nav aria-label="Sections" className="w-40 shrink-0 overflow-y-auto border-r border-zinc-100 p-1.5">
            {SECTIONS.filter((s) => ADD_OPTIONS.some((o) => o.section === s.id)).map((s) => {
              const on = (current ?? SECTIONS[0]!.id) === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => jumpTo(s.id)}
                  className={`flex h-7 w-full items-center rounded-md px-2 text-left text-[12.5px] ${
                    on ? "bg-indigo-50 font-medium text-indigo-700" : "text-zinc-600 hover:bg-zinc-50 hover:text-zinc-900"
                  }`}
                >
                  <span className="truncate">{s.label}</span>
                </button>
              );
            })}
          </nav>
        )}
        <div ref={listRef} role="listbox" aria-label="Add to page"
          onScroll={onScroll}
          onWheel={userScrolls}
          onTouchMove={userScrolls}
          onPointerDown={userScrolls}
          className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-2">
          {!hasSource && !needle && (
            <p className="mx-1 mb-2 rounded-md bg-zinc-50 px-2.5 py-2 text-xs text-zinc-500">Add a data source to use charts and controls.</p>
          )}
          {sections.length === 0 && <div className="px-2 py-6 text-center text-xs text-zinc-400">Nothing matches “{q.trim()}”</div>}
          {sections.map((s) => (
            <div key={s.id} data-section={s.id} role="group" aria-label={s.label} className="mb-2 last:mb-0">
              <div className="px-1.5 pb-1 pt-1 text-[11px] font-medium uppercase tracking-wide text-zinc-400">{s.label}</div>
              <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
                {filtered
                  .filter((o) => o.section === s.id)
                  .map((o) => {
                    const enabled = usable(o);
                    const on = resolvedActive === o.value;
                    return (
                      <div
                        key={o.value}
                        role="option"
                        aria-selected={on}
                        aria-disabled={!enabled || undefined}
                        data-value={o.value}
                        title={enabled ? o.hint : "Add a data source first"}
                        onMouseMove={() => enabled && !on && setActive(o.value)}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => enabled && onSelect(o.value)}
                        className={`flex cursor-default items-center gap-2.5 rounded-md px-1.5 py-1.5 ${
                          !enabled ? "opacity-40" : on ? "bg-zinc-100" : ""
                        }`}
                      >
                        <span
                          className={`flex size-8 shrink-0 items-center justify-center rounded-md border ${
                            on && enabled ? "border-indigo-200 bg-indigo-50 text-indigo-600" : "border-zinc-200 bg-white text-zinc-500"
                          }`}
                        >
                          <Icon name={o.icon} size={16} />
                        </span>
                        <span className="min-w-0 flex-1 leading-tight">
                          <span className="block truncate text-[13px] text-zinc-800">{o.label}</span>
                          <span className="block truncate text-[11.5px] text-zinc-400">{o.hint}</span>
                        </span>
                      </div>
                    );
                  })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
