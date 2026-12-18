import { create } from "zustand";
import { useDocumentStore } from "../document/store";
import type { ActiveFilter, FilterState, ScalarValue, SortSpec, Widget } from "../document/types";
import type { ReportVersion } from "../persistence/repositories";
import { isViewMode } from "../persistence/viewLink";
import { transitionInteraction, type InteractionAction, type InteractionState, type Mode } from "../query/interaction";
import type { CopiedStyle } from "../widgets/canvasTools";
import { loadPanelPrefs, savePanelPrefs } from "./panelPrefs";

export type { Mode } from "../query/interaction";
export type RightPanelTab = "setup" | "style";

/** Signed-in editors send unsaved field and parameter edits with live queries; a version preview is one. */
export const sendsDraftQueries = (s: Pick<UiState, "shareViewOnly" | "versionPreview">): boolean => !s.shareViewOnly || s.versionPreview !== null;

type UiState = InteractionState & {
  sparklineTooSmall: Record<string, true>;
  /** Per pivot widget, the groups a viewer opened or closed against the widget's default (`pivotGroupKey`). */
  pivotToggled: Record<string, string[]>;
  togglePivotGroup: (widgetId: string, key: string) => void;
  clearPivotToggled: (widgetId: string) => void;
  setSparklineTooSmall: (widgetId: string, tooSmall: boolean) => void;
  selectedWidgetId: string | null;
  selectedWidgetIds: string[];
  clipboardWidgets: Widget[];
  copiedStyle: CopiedStyle | null;
  canvasNotice: { id: number; message: string } | null;
  activePageId: string | null;
  rightPanelTab: RightPanelTab;
  activeDataSourceId: string | null;
  activeDataSourceSection: "fields" | "parameters";

  // inspectorCollapsed is persisted to localStorage; inspectorOpen also auto-opens on selection without saving.
  inspectorCollapsed: boolean;
  inspectorOpen: boolean;
  dataPanelOpen: boolean;
  inspectorOverlay: boolean;
  windowNarrow: boolean;
  canvasScrollEpoch: number;
  draftLoading: boolean;
  autosaveError: string | null;
  saveStatus: "saved" | "saving" | "offline" | "error";
  saveConflict: boolean;
  imageError: string | null;
  shareViewOnly: boolean;
  /** An editor previewing an earlier version: read-only like a view link, with `shareViewOnly` set too. */
  versionPreview: ReportVersion | null;
  /** False on an edit-share link; rename and share links are owner-only (enforced server-side too). */
  canManage: boolean;
  /** The chart whose View data dialog is open. */
  viewDataWidgetId: string | null;

  setMode: (mode: Mode) => void;
  setVersionPreview: (version: ReportVersion | null) => void;
  setShareViewOnly: (shareViewOnly: boolean) => void;
  setCanManage: (canManage: boolean) => void;
  setViewDataWidget: (id: string | null) => void;
  selectWidget: (id: string | null) => void;
  selectWidgets: (ids: readonly string[], primaryId?: string | null) => void;
  toggleWidgetSelection: (id: string) => void;
  setClipboardWidgets: (widgets: Widget[]) => void;
  setCopiedStyle: (style: CopiedStyle | null) => void;
  showCanvasNotice: (message: string) => void;
  clearCanvasNotice: (id?: number) => void;
  setActivePage: (id: string | null) => void;
  setRightPanelTab: (tab: RightPanelTab) => void;
  toggleDataPanel: () => void;
  closeDataPanel: () => void;
  toggleInspector: () => void;
  closeInspectorOverlay: () => void;
  setWindowNarrow: (narrow: boolean) => void;
  resetCanvasScroll: () => void;
  setDraftLoading: (loading: boolean) => void;
  setAutosaveError: (error: string | null) => void;
  setSaveStatus: (status: UiState["saveStatus"]) => void;
  setSaveConflict: (conflict: boolean) => void;
  setImageError: (error: string | null) => void;
  openDataSource: (id: string, section?: "fields" | "parameters") => void;
  closeDataSource: () => void;

  setFilter: (key: string, filter: ActiveFilter) => void;
  clearFilter: (key: string) => void;
  clearAllFilters: () => void;
  replaceFilters: (filters: FilterState) => void;
  clearFilters: (keys: string[]) => void;

  toggleDrillMode: (widgetId: string) => void;
  drillDown: (widgetId: string, value: ScalarValue) => void;
  drillUp: (widgetId: string, toDepth?: number) => void;
  resetDrill: (widgetId?: string) => void;

  setTableSort: (widgetId: string, sort: SortSpec[]) => void;
  clearTableSort: (widgetId?: string) => void;
  setTablePage: (widgetId: string, page: number) => void;
  clearTablePage: (widgetId?: string) => void;

  setParameter: (id: string, value: ScalarValue) => void;
  resetParameters: () => void;

  toggleMetricChoice: (widgetId: string, key: string) => void;
  setMetricChoice: (widgetId: string, choice: string[] | undefined) => void;
  resetMetricChoice: (widgetId?: string) => void;
};

const savedPanels = loadPanelPrefs();
let noticeSeq = 0;

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function applySelection(
  s: UiState,
  ids: readonly string[],
  primaryId?: string | null,
): UiState | Partial<UiState> {
  if (s.mode === "view") return s;
  const unique = [...new Set(ids)];
  const selectedWidgetId = unique.length === 0 ? null : primaryId && unique.includes(primaryId) ? primaryId : unique[unique.length - 1]!;
  const hasSelection = unique.length > 0;
  if (s.windowNarrow) {
    const inspectorOverlay = hasSelection;
    if (
      s.selectedWidgetId === selectedWidgetId &&
      sameIds(s.selectedWidgetIds, unique) &&
      s.inspectorOverlay === inspectorOverlay &&
      (!inspectorOverlay || !s.dataPanelOpen)
    ) {
      return s;
    }
    return {
      selectedWidgetId,
      selectedWidgetIds: unique,
      inspectorOverlay,
      ...(inspectorOverlay ? { dataPanelOpen: false } : {}),
    };
  }
  if (s.selectedWidgetId === selectedWidgetId && sameIds(s.selectedWidgetIds, unique)) return s;
  return hasSelection && !s.inspectorOpen
    ? { selectedWidgetId, selectedWidgetIds: unique, inspectorOpen: true }
    : { selectedWidgetId, selectedWidgetIds: unique };
}

export function applyInteraction(action: InteractionAction): void {
  useUiStore.setState((state) => transitionInteraction(state, useDocumentStore.getState().report, action));
}

export const useUiStore = create<UiState>()((set) => ({
  mode: isViewMode() ? "view" : "edit",
  sparklineTooSmall: {},
  pivotToggled: {},
  togglePivotGroup: (widgetId, key) =>
    set((s) => {
      const keys = s.pivotToggled[widgetId] ?? [];
      return { pivotToggled: { ...s.pivotToggled, [widgetId]: keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key] } };
    }),
  clearPivotToggled: (widgetId) =>
    set((s) => {
      if (!(widgetId in s.pivotToggled)) return s;
      const next = { ...s.pivotToggled };
      delete next[widgetId];
      return { pivotToggled: next };
    }),
  setSparklineTooSmall: (widgetId, tooSmall) =>
    set((s) => {
      if (!!s.sparklineTooSmall[widgetId] === tooSmall) return s;
      const next = { ...s.sparklineTooSmall };
      if (tooSmall) next[widgetId] = true;
      else delete next[widgetId];
      return { sparklineTooSmall: next };
    }),
  selectedWidgetId: null,
  selectedWidgetIds: [],
  clipboardWidgets: [],
  copiedStyle: null,
  canvasNotice: null,
  activePageId: null,
  rightPanelTab: "setup",
  activeDataSourceId: null,
  activeDataSourceSection: "fields",
  inspectorCollapsed: savedPanels.inspectorCollapsed,
  inspectorOpen: !savedPanels.inspectorCollapsed,
  dataPanelOpen: false,
  inspectorOverlay: false,
  windowNarrow: false,
  canvasScrollEpoch: 0,
  draftLoading: false,
  autosaveError: null,
  saveStatus: "saved",
  saveConflict: false,
  imageError: null,
  shareViewOnly: false,
  versionPreview: null,
  canManage: true,
  viewDataWidgetId: null,
  filters: {},
  drill: {},
  drillMode: new Set(),
  tableSort: {},
  tablePage: {},
  parameters: {},
  metricChoice: {},

  setMode: (mode) =>
    set((s) => {
      if (s.shareViewOnly && mode !== "view") return s;
      const next = transitionInteraction(s, useDocumentStore.getState().report, { kind: "setMode", mode });
      if (next === s) return s;
      const scroll = { canvasScrollEpoch: s.canvasScrollEpoch + 1 };
      return mode === "view"
        ? { ...next, selectedWidgetId: null, selectedWidgetIds: [], activeDataSourceId: null, dataPanelOpen: false, inspectorOverlay: false, viewDataWidgetId: null, ...scroll }
        : { ...next, viewDataWidgetId: null, ...scroll };
    }),
  setShareViewOnly: (shareViewOnly) =>
    set((s) => {
      if (s.shareViewOnly === shareViewOnly && (!shareViewOnly || s.mode === "view")) return s;
      if (!shareViewOnly) return { shareViewOnly: false };
      const next = transitionInteraction(s, useDocumentStore.getState().report, { kind: "setMode", mode: "view" });
      return {
        ...next,
        shareViewOnly: true,
        selectedWidgetId: null,
        selectedWidgetIds: [],
        activeDataSourceId: null,
        dataPanelOpen: false,
        inspectorOverlay: false,
        viewDataWidgetId: null,
      };
    }),
  setCanManage: (canManage) => set((s) => (s.canManage === canManage ? s : { canManage })),
  setVersionPreview: (versionPreview) => set({ versionPreview, viewDataWidgetId: null }),
  setViewDataWidget: (viewDataWidgetId) => set({ viewDataWidgetId }),
  selectWidget: (selectedWidgetId) => set((s) => applySelection(s, selectedWidgetId === null ? [] : [selectedWidgetId], selectedWidgetId)),
  selectWidgets: (ids, primaryId) => set((s) => applySelection(s, ids, primaryId)),
  toggleWidgetSelection: (id) =>
    set((s) => {
      if (s.mode === "view") return s;
      const exists = s.selectedWidgetIds.includes(id);
      if (exists) {
        const remaining = s.selectedWidgetIds.filter((x) => x !== id);
        const nextPrimary = s.selectedWidgetId === id ? remaining[remaining.length - 1] ?? null : s.selectedWidgetId;
        return applySelection(s, remaining, nextPrimary);
      }
      return applySelection(s, [...s.selectedWidgetIds, id], id);
    }),
  setClipboardWidgets: (clipboardWidgets) => set({ clipboardWidgets }),
  setCopiedStyle: (copiedStyle) => set({ copiedStyle }),
  showCanvasNotice: (message) => set({ canvasNotice: { id: ++noticeSeq, message } }),
  clearCanvasNotice: (id) =>
    set((s) => (!s.canvasNotice || (id !== undefined && s.canvasNotice.id !== id) ? s : { canvasNotice: null })),
  setActivePage: (activePageId) => set({ activePageId, selectedWidgetId: null, selectedWidgetIds: [], inspectorOverlay: false, viewDataWidgetId: null }),
  setRightPanelTab: (rightPanelTab) => set({ rightPanelTab }),
  toggleDataPanel: () =>
    set((s) => {
      if (s.mode !== "edit") return s;
      const dataPanelOpen = !s.dataPanelOpen;
      return { dataPanelOpen, ...(dataPanelOpen && s.windowNarrow ? { inspectorOverlay: false } : {}) };
    }),
  closeDataPanel: () => set((s) => (s.dataPanelOpen ? { dataPanelOpen: false } : s)),
  toggleInspector: () =>
    set((s) => {
      if (s.windowNarrow) {
        const inspectorOverlay = !s.inspectorOverlay;
        return { inspectorOverlay, ...(inspectorOverlay ? { dataPanelOpen: false } : {}) };
      }
      const inspectorOpen = !s.inspectorOpen;
      savePanelPrefs({ inspectorCollapsed: !inspectorOpen });
      return { inspectorOpen, inspectorCollapsed: !inspectorOpen };
    }),
  closeInspectorOverlay: () => set((s) => (s.inspectorOverlay ? { inspectorOverlay: false } : s)),
  setWindowNarrow: (windowNarrow) => set((s) => (s.windowNarrow === windowNarrow ? s : { windowNarrow, inspectorOverlay: false })),
  resetCanvasScroll: () => set((s) => ({ canvasScrollEpoch: s.canvasScrollEpoch + 1 })),
  setDraftLoading: (draftLoading) => set((s) => (s.draftLoading === draftLoading ? s : { draftLoading })),
  setAutosaveError: (autosaveError) => set((s) => (s.autosaveError === autosaveError ? s : { autosaveError })),
  setSaveConflict: (saveConflict) => set((s) => (s.saveConflict === saveConflict ? s : { saveConflict })),
  setSaveStatus: (saveStatus) => set((s) => (s.saveStatus === saveStatus ? s : { saveStatus })),
  setImageError: (imageError) => set((s) => (s.imageError === imageError ? s : { imageError })),
  openDataSource: (activeDataSourceId, section = "fields") => set({ activeDataSourceId, activeDataSourceSection: section }),
  closeDataSource: () => set({ activeDataSourceId: null, activeDataSourceSection: "fields" }),

  setFilter: (key, filter) => applyInteraction({ kind: "setFilter", key, filter }),
  clearFilter: (key) => applyInteraction({ kind: "clearFilters", keys: [key] }),
  clearAllFilters: () => applyInteraction({ kind: "replaceFilters", filters: {} }),
  replaceFilters: (filters) => applyInteraction({ kind: "replaceFilters", filters }),
  clearFilters: (keys) => applyInteraction({ kind: "clearFilters", keys }),

  toggleDrillMode: (widgetId) => applyInteraction({ kind: "toggleDrillMode", widgetId }),
  drillDown: (widgetId, value) => applyInteraction({ kind: "drillDown", widgetId, value }),
  drillUp: (widgetId, toDepth) => applyInteraction({ kind: "drillUp", widgetId, toDepth }),
  resetDrill: (widgetId) => applyInteraction({ kind: "resetDrill", widgetId }),

  setTableSort: (widgetId, sort) => applyInteraction({ kind: "setTableSort", widgetId, sort }),
  clearTableSort: (widgetId) => applyInteraction({ kind: "clearTableSort", widgetId }),
  setTablePage: (widgetId, page) => applyInteraction({ kind: "setTablePage", widgetId, page }),
  clearTablePage: (widgetId) => applyInteraction({ kind: "clearTablePage", widgetId }),
  setParameter: (parameterId, value) => applyInteraction({ kind: "setParameter", parameterId, value }),
  resetParameters: () => applyInteraction({ kind: "resetParameters" }),
  toggleMetricChoice: (widgetId, key) => applyInteraction({ kind: "toggleMetricChoice", widgetId, key }),
  setMetricChoice: (widgetId, choice) => applyInteraction({ kind: "setMetricChoice", widgetId, choice }),
  resetMetricChoice: (widgetId) => applyInteraction({ kind: "resetMetricChoice", widgetId }),
}));
