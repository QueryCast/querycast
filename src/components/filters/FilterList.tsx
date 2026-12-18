import { useState } from "react";
import { createPortal } from "react-dom";
import { findDataWidget } from "../../document/selectors";
import { useDocumentStore, type FilterAttachmentTarget } from "../../document/store";
import type { SavedFilter } from "../../document/types";
import { MiniButton } from "../panel/controls";
import { Icon } from "../ui/Icon";
import { ListPopover, type ListOption } from "../ui/ListPopover";
import { FilterEditorDialog } from "./FilterEditorDialog";
import { filterHasBrokenField } from "./filterForm";
import { returnFocus } from "../ui/Popover";

/** Action row at the end of the Add a filter popover; filter ids start with `flt_`, so this cannot collide. */
const CREATE_FILTER_VALUE = "+create-filter";
const EMPTY_FILTERS: SavedFilter[] = [];
const EMPTY_IDS: string[] = [];

export function FilterModeBadge({ mode }: { mode: SavedFilter["mode"] }) {
  return (
    <span
      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium leading-tight ${
        mode === "include"
          ? "bg-emerald-50 text-emerald-700"
          : "bg-rose-50 text-rose-700"
      }`}
    >
      {mode === "include" ? "Include" : "Exclude"}
    </span>
  );
}

export function FilterList({
  target,
  dataSourceId,
}: {
  target: FilterAttachmentTarget;
  dataSourceId?: string;
}) {
  const dataSources = useDocumentStore((s) => s.report.dataSources);
  const allFilters = useDocumentStore((s) => s.report.filters) ?? EMPTY_FILTERS;
  const attachFilter = useDocumentStore((s) => s.attachFilter);
  const detachFilter = useDocumentStore((s) => s.detachFilter);

  const attachedIds = useDocumentStore((s) => {
    if (target.level === "report") return s.report.filterIds;
    if (target.level === "page") return s.report.pages.find((p) => p.id === target.pageId)?.filterIds;
    return findDataWidget(s.report, target.widgetId)?.filterIds;
  }) ?? EMPTY_IDS;

  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<SavedFilter | null>(null);

  const closePopover = () => {
    setOpen(false);
    returnFocus(anchor);
  };

  const byId = new Map(allFilters.map((f) => [f.id, f]));
  const dsNames = new Map(dataSources.map((d) => [d.id, d.name]));
  const showSourceHint = dataSourceId === undefined && dataSources.length > 1;

  const attached = attachedIds.map((id) => byId.get(id)).filter((f): f is SavedFilter => f !== undefined);

  const attachedSet = new Set(attachedIds);

  const available = allFilters.filter(
    (f) => !attachedSet.has(f.id) && (dataSourceId === undefined || f.dataSourceId === dataSourceId),
  );
  const addOptions: ListOption<string>[] = [
    ...available.map((f) => ({
      value: f.id,
      label: f.name,
      icon: <Icon name="filter" size={13} className="text-zinc-400" />,
      hint: showSourceHint
        ? `${dsNames.get(f.dataSourceId) ?? ""} · ${f.mode === "include" ? "Include" : "Exclude"}`
        : f.mode === "include"
          ? "Include"
          : "Exclude",
    })),
    {
      value: CREATE_FILTER_VALUE,
      label: "Create filter…",
      icon: <Icon name="plus" size={14} className="text-indigo-600" />,
    },
  ];

  const hasDataSources = dataSources.length > 0;

  return (
    <>
      {attached.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {attached.map((filter) => {
            const broken = filterHasBrokenField(filter, dataSources);
            const sourceName = dsNames.get(filter.dataSourceId);
            const title = showSourceHint && sourceName ? `${filter.name} (${sourceName})` : filter.name;
            return (
              <li
                key={filter.id}
                className={`flex items-center gap-1.5 rounded-md border bg-white px-2 py-1 ${
                  broken ? "border-amber-300 bg-amber-50/40" : "border-zinc-200"
                }`}
              >
                {broken && (
                  <span title="Uses a field that no longer exists" className="flex shrink-0 items-center text-amber-600">
                    <Icon name="warning" size={13} />
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-800" title={title}>
                  {filter.name}
                </span>
                <FilterModeBadge mode={filter.mode} />
                <MiniButton label={`Edit filter ${filter.name}`} onClick={() => setEditing(filter)}>
                  <Icon name="edit" size={13} />
                </MiniButton>
                <MiniButton
                  label={`Remove filter ${filter.name}`}
                  onClick={() => detachFilter(target, filter.id)}
                  danger
                >
                  <Icon name="x" size={14} />
                </MiniButton>
              </li>
            );
          })}
        </ul>
      )}

      <button
        ref={setAnchor}
        type="button"
        disabled={!hasDataSources}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-7 w-full items-center gap-1.5 rounded-md border border-dashed px-2 text-[13px] transition-colors disabled:pointer-events-none disabled:opacity-40 ${
          open
            ? "border-indigo-400 bg-indigo-50/50 text-indigo-700"
            : "border-zinc-300 text-zinc-500 hover:border-zinc-400 hover:bg-zinc-50 hover:text-zinc-700"
        }`}
      >
        <Icon name="plus" size={14} />
        Add a filter
      </button>

      <ListPopover
        anchor={anchor}
        open={open}
        onClose={closePopover}
        options={addOptions}
        searchable={addOptions.length > 6}
        searchPlaceholder="Search filters…"
        width={240}
        onSelect={(value) => {
          if (value === CREATE_FILTER_VALUE) setCreating(true);
          else attachFilter(target, value);
        }}
      />

      {creating &&
        createPortal(
          <FilterEditorDialog
            attachTo={target}
            lockedDataSourceId={dataSourceId}
            onClose={() => setCreating(false)}
          />,
          document.body,
        )}

      {editing &&
        createPortal(
          <FilterEditorDialog filter={editing} onClose={() => setEditing(null)} />,
          document.body,
        )}
    </>
  );
}
