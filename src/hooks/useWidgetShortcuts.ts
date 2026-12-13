import { useEffect } from "react";
import { useDocumentStore } from "../document/store";
import { findWidget } from "../document/selectors";
import { useUiStore } from "../ui/store";
import { useViewportStore } from "../ui/viewport";
import { crossFilterKey, isCrossFilterKey } from "../query/effectiveSpec";
import {
  copyWidgets,
  copyWidgetStyle,
  deleteWidgets,
  duplicateWidgets,
  groupSelection,
  nudgeWidgets,
  pasteStyleToWidgets,
  ungroupSelection,
} from "../widgets/actions";
import { scheduleWidgetPasteFallback } from "./useImagePaste";

export function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable || !!el.closest('[role="listbox"],[role="dialog"],[data-no-shortcuts]');
}

function hasTextSelection(): boolean {
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed && sel.toString().trim() !== "";
}

export function useWidgetShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTypingTarget(e.target)) return;
      const ui = useUiStore.getState();
      if (ui.activeDataSourceId) return;
      if (e.key === "Escape") {
        const selected = ui.selectedWidgetId;
        if (selected && crossFilterKey(selected) in ui.filters) ui.clearFilter(crossFilterKey(selected));
        else if (ui.selectedWidgetIds.length > 0) ui.selectWidget(null);
        else ui.clearFilters(Object.keys(ui.filters).filter(isCrossFilterKey));
        return;
      }
      if (ui.mode !== "edit") return;
      const report = useDocumentStore.getState().report;
      const ids = ui.selectedWidgetIds.filter((id) => findWidget(report, id));
      const mod = e.ctrlKey || e.metaKey;
      // Layout-independent key (Alt+C types "ç" on a Mac keyboard).
      const code = e.code;

      if (mod && e.altKey && !e.shiftKey && code === "KeyC") {
        if (!ui.selectedWidgetId) return;
        e.preventDefault();
        copyWidgetStyle(ui.selectedWidgetId);
        return;
      }
      if (mod && e.altKey && !e.shiftKey && code === "KeyV") {
        if (ids.length === 0 || !ui.copiedStyle) return;
        e.preventDefault();
        pasteStyleToWidgets(ids);
        return;
      }
      // Let the native `paste` event run first (so an image on the OS clipboard wins in `useImagePaste`),
      // with a short fallback when the browser omits `paste` (e.g. empty OS clipboard).
      if (mod && !e.shiftKey && !e.altKey && code === "KeyV" && ui.clipboardWidgets.length > 0) {
        scheduleWidgetPasteFallback();
        return;
      }
      if (ids.length === 0) return;

      if ((e.key === "Delete" || e.key === "Backspace") && !mod) {
        e.preventDefault();
        deleteWidgets(ids);
      } else if (mod && !e.shiftKey && !e.altKey && code === "KeyD") {
        e.preventDefault(); // browsers bookmark on Ctrl+D
        duplicateWidgets(ids);
      } else if (mod && !e.shiftKey && !e.altKey && code === "KeyC") {
        if (hasTextSelection()) return; // copying selected text (a table cell, a title) stays the browser's
        copyWidgets(ids);
      } else if (mod && !e.altKey && code === "KeyG") {
        e.preventDefault();
        if (e.shiftKey) ungroupSelection(ids);
        else groupSelection(ids);
      } else if (!mod && !e.altKey && e.key.startsWith("Arrow")) {
        // Below the wide breakpoint the canvas shows a derived layout; nudging would move the hidden saved one.
        if (useViewportStore.getState().breakpoint !== "wide") return;
        e.preventDefault();
        const step = e.shiftKey ? 4 : 1;
        nudgeWidgets(ids, e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0, e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
