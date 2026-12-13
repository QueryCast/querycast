import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { DataSource, DataWidget, Field, ScalarValue } from "../../document/types";
import { sameScalar } from "../../query/effectiveSpec";
import { formatDimensionValue } from "../../widgets/format";
import { Icon } from "../ui/Icon";
import { Popover } from "../ui/Popover";
import { Spinner } from "../ui/Spinner";
import { useOptions, type Option } from "./useOptions";

const nf = new Intl.NumberFormat();

export function optionLabel(value: ScalarValue, field: Field | null): string {
  return value === null ? "(blank)" : formatDimensionValue(value, field);
}

type ListProps = {
  mode: "single" | "multi";
  ds: DataSource | undefined;
  widget: DataWidget;
  field: Field | null;
  /** Currently selected values; empty = no filter ("All"). */
  selected: ScalarValue[];
  onChange: (values: ScalarValue[]) => void;
};

type Props = ListProps & {
  anchor: HTMLElement | null;
  open: boolean;
  onClose: () => void;
};

export function OptionsPopover(props: Props) {
  return (
    <Popover label={props.field?.name ?? "Values"} anchor={props.anchor} open={props.open} onClose={props.onClose} width="anchor" minWidth={248} maxHeight={380}>
      <OptionsList {...props} />
    </Popover>
  );
}

type Row = { key: string; all?: true; option?: Option };

export function OptionsList({ onClose, mode, ds, widget, field, selected, onChange }: ListProps & { onClose?: () => void }) {
  const [q, setQ] = useState("");
  const { options, truncated, loading, total, error } = useOptions(ds, widget, q);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const multi = mode === "multi";

  const optionRows: Row[] = options.map((o, i) => ({ key: `${i}:${String(o.value)}`, option: o }));
  const rows: Row[] = !multi && !q.trim() ? [{ key: "all", all: true }, ...optionRows] : optionRows;

  const [active, setActive] = useState(0);
  const [prevRowCount, setPrevRowCount] = useState(0);
  if (prevRowCount !== rows.length) {
    setPrevRowCount(rows.length);
    if (!multi && !q.trim()) {
      const i = rows.findIndex((r) => (r.all ? selected.length === 0 : r.option !== undefined && selected.length === 1 && sameScalar(r.option.value, selected[0]!)));
      if (i > 0) setActive(i);
    }
  }
  useLayoutEffect(() => {
    if (onClose) inputRef.current?.focus({ preventScroll: true });
  }, [onClose]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const isSelected = (v: ScalarValue) => selected.some((s) => sameScalar(s, v));

  const pick = (row: Row) => {
    if (row.all) {
      onChange([]);
      onClose?.();
    } else if (row.option) {
      const v = row.option.value;
      if (multi) onChange(isSelected(v) ? selected.filter((s) => !sameScalar(s, v)) : [...selected, v]);
      else {
        onChange([v]);
        onClose?.();
      }
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (!onClose && e.target !== inputRef.current) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(rows.length - 1, a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(Math.max(0, rows.length - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const row = rows[active];
      if (row) pick(row);
    } else if (e.key === "Tab") onClose?.();
  };

  const selectAll = () => {
    const next = [...selected];
    for (const o of options) if (!next.some((s) => sameScalar(s, o.value))) next.push(o.value);
    onChange(next);
  };

  return (
    <div onKeyDown={onKeyDown} data-no-shortcuts className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-zinc-100 px-2.5">
        <Icon name="search" size={14} className="text-zinc-400" />
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            if (e.target.value.trim() !== q.trim()) setActive(0);
          }}
          placeholder={`Search ${field?.name.toLowerCase() ?? "values"}…`}
          aria-label="Search values"
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={!error && rows[active] ? `${listId}-${active}` : undefined}
          className="h-8 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-zinc-400"
        />
      </div>
      {multi && (
        <div className="flex h-8 shrink-0 items-center justify-between border-b border-zinc-100 px-2.5 text-xs">
          <span className="min-w-0 truncate text-zinc-500">{selected.length ? `${selected.length} selected` : "All values"}</span>
          <span className="flex shrink-0 items-center gap-3 whitespace-nowrap pl-2">
            <button type="button" onClick={selectAll} disabled={options.length === 0} className="font-medium text-indigo-600 hover:text-indigo-500 disabled:text-zinc-300">
              Select all
            </button>
            <button type="button" onClick={() => onChange([])} disabled={selected.length === 0} className="font-medium text-indigo-600 hover:text-indigo-500 disabled:text-zinc-300">
              Clear
            </button>
          </span>
        </div>
      )}
      <div ref={listRef} id={listId} role="listbox" aria-multiselectable={multi || undefined} aria-label="Values" className="min-h-0 flex-1 overflow-y-auto p-1">
        {error ? (
          <div role="alert" className="flex flex-col items-center justify-center gap-1 px-3 py-4 text-center">
            <Icon name="warning" size={18} className="text-amber-500" />
            <div className="text-xs font-medium text-zinc-800">This widget couldn't load</div>
            <div className="text-xs text-zinc-500">{error}</div>
          </div>
        ) : (
          <>
            {rows.length === 0 && !loading && <div className="px-2 py-3 text-center text-xs text-zinc-500">No matches</div>}
            {rows.map((row, i) => {
              const on = row.all ? selected.length === 0 : isSelected(row.option!.value);
              return (
                <div
                  key={row.key}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={on}
                  data-index={i}
                  onMouseMove={() => active !== i && setActive(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(row)}
                  className={`flex h-7 cursor-default items-center gap-2 rounded-md px-2 ${active === i ? "bg-zinc-100 text-zinc-900" : "text-zinc-700"}`}
                >
                  {multi && <Checkbox checked={on} />}
                  <span className={`min-w-0 flex-1 truncate ${row.all ? "font-medium" : ""}`}>{row.all ? "All" : optionLabel(row.option!.value, field)}</span>
                  {!(row.all && loading) && (
                    <span className={`shrink-0 text-xs tabular-nums ${active === i ? "text-zinc-600" : "text-zinc-500"}`}>{nf.format(row.all ? total : row.option!.count)}</span>
                  )}
                  {!multi && on && <Icon name="check" size={14} className="shrink-0 text-indigo-600" />}
                </div>
              );
            })}
            {loading && (
              <div className="flex items-center justify-center gap-2 px-2 py-3 text-xs text-zinc-500">
                <Spinner size={12} className="shrink-0" />
                Loading values…
              </div>
            )}
            {truncated && !q.trim() && <div className="px-2 py-2 text-center text-xs text-zinc-500">Showing the most common values (search to find others)</div>}
          </>
        )}
      </div>
    </div>
  );
}

function Checkbox({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={`flex size-4 shrink-0 items-center justify-center rounded border transition-colors ${checked ? "border-indigo-600 bg-indigo-600 text-white" : "border-zinc-300 bg-white"}`}
    >
      {checked && <Icon name="check" size={12} />}
    </span>
  );
}
