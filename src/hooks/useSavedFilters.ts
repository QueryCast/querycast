import { resolvePage } from "../document/selectors";
import { useDocumentStore } from "../document/store";
import type { DataWidget } from "../document/types";
import { appliedFilters, savedFilterPredicates, type SavedFilterPredicate } from "../query/savedFilters";
import { useUiStore } from "../ui/store";

export function useShownPageId(): string | null {
  const activePageId = useUiStore((s) => s.activePageId);
  return useDocumentStore((s) => resolvePage(s.report.pages, activePageId)?.id ?? null);
}

export function useSavedFilters(widget: Pick<DataWidget, "dataSourceId" | "filterIds">): SavedFilterPredicate[] {
  const activePageId = useUiStore((s) => s.activePageId);
  const definitions = useDocumentStore((s) => s.report.filters);
  const reportFilterIds = useDocumentStore((s) => s.report.filterIds);
  const pageId = useShownPageId();
  const pageFilterIds = useDocumentStore((s) => resolvePage(s.report.pages, activePageId)?.filterIds);
  const { dataSourceId, filterIds } = widget;
  return savedFilterPredicates(
        appliedFilters(
          { filters: definitions, filterIds: reportFilterIds, pages: pageId ? [{ id: pageId, filterIds: pageFilterIds }] : [] },
          pageId,
          { dataSourceId, filterIds },
        ),
      );
}
