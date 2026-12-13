import { useState } from "react";
import { createPortal } from "react-dom";
import { useDocumentStore } from "../../document/store";
import type { SavedFilter } from "../../document/types";
import { MiniButton } from "../panel/controls";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Icon } from "../ui/Icon";
import { FilterEditorDialog } from "./FilterEditorDialog";
import { FilterModeBadge } from "./FilterList";
import { filterHasBrokenField, filterUsage, formatFilterUsage, type FilterUsage } from "./filterForm";

const NO_FILTERS: SavedFilter[] = [];

export function ManageFilters() {
  const filters = useDocumentStore((s) => s.report.filters ?? NO_FILTERS);
  const reportFilterIds = useDocumentStore((s) => s.report.filterIds);
  const pages = useDocumentStore((s) => s.report.pages);
  const dataSources = useDocumentStore((s) => s.report.dataSources);
  const deleteSavedFilter = useDocumentStore((s) => s.deleteSavedFilter);

  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<SavedFilter | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ filter: SavedFilter; usage: FilterUsage } | null>(null);

  const dsNames = new Map(dataSources.map((d) => [d.id, d.name]));
  const multiSource = dataSources.length > 1;
  const usageScope = { filterIds: reportFilterIds, pages };

  const handleDelete = (filter: SavedFilter, usage: FilterUsage) => {
    if (usage.total === 0) {
      deleteSavedFilter(filter.id);
    } else {
      setPendingDelete({ filter, usage });
    }
  };

  return (
    <>
      {filters.length === 0 ? (
        <p className="text-xs leading-snug text-zinc-400">No saved filters yet.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {filters.map((filter) => {
            const usage = filterUsage(usageScope, filter.id);
            const usageText = formatFilterUsage(usage);
            const broken = filterHasBrokenField(filter, dataSources);
            const sourceName = dsNames.get(filter.dataSourceId);
            return (
              <li
                key={filter.id}
                className={`rounded-md border bg-white px-2.5 py-1.5 ${
                  broken ? "border-amber-300 bg-amber-50/40" : "border-zinc-200"
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-800" title={filter.name}>
                    {filter.name}
                  </span>
                  <FilterModeBadge mode={filter.mode} />
                  <MiniButton label={`Edit filter ${filter.name}`} onClick={() => setEditing(filter)}>
                    <Icon name="edit" size={13} />
                  </MiniButton>
                  <MiniButton
                    label={`Delete filter ${filter.name}`}
                    onClick={() => handleDelete(filter, usage)}
                    danger
                  >
                    <Icon name="trash" size={13} />
                  </MiniButton>
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-500">
                  {multiSource && sourceName && (
                    <>
                      <span className="truncate">{sourceName}</span>
                      <span aria-hidden className="text-zinc-300">·</span>
                    </>
                  )}
                  <span className="truncate">{usageText}</span>
                  {broken && (
                    <>
                      <span aria-hidden className="text-zinc-300">·</span>
                      <span className="shrink-0 font-medium text-amber-700">Missing field</span>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {dataSources.length > 0 && (
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="flex h-7 w-full items-center gap-1.5 rounded-md border border-dashed border-zinc-300 px-2 text-[13px] text-zinc-500 transition-colors hover:border-zinc-400 hover:bg-zinc-50 hover:text-zinc-700"
        >
          <Icon name="plus" size={14} />
          Create filter…
        </button>
      )}

      {creating &&
        createPortal(<FilterEditorDialog onClose={() => setCreating(false)} />, document.body)}

      {editing &&
        createPortal(
          <FilterEditorDialog filter={editing} onClose={() => setEditing(null)} />,
          document.body,
        )}

      {pendingDelete &&
        createPortal(
          <ConfirmDialog
            title={`Delete filter “${pendingDelete.filter.name}”?`}
            confirmLabel="Delete filter"
            busyLabel="Deleting…"
            busy={false}
            onCancel={() => setPendingDelete(null)}
            onConfirm={() => {
              deleteSavedFilter(pendingDelete.filter.id);
              setPendingDelete(null);
            }}
          >
            This filter is currently used by{" "}
            <span className="font-medium text-zinc-800">
              {pendingDelete.usage.total === 1 && pendingDelete.usage.report
                ? "the report"
                : formatFilterUsage(pendingDelete.usage)}
            </span>
            . Deleting it will remove it everywhere it is attached.
          </ConfirmDialog>,
          document.body,
        )}
    </>
  );
}
