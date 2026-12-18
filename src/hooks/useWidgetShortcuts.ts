import { useEffect } from "react";
import { useDocumentStore } from "../document/store";
import { findWidget } from "../document/selectors";
import { useUiStore } from "../ui/store";
import { useViewportStore } from "../ui/viewport";
import { isShortcut } from "../ui/shortcuts";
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
      if (isShortcut(e, "escape")) {
        const selected = ui.selectedWidgetId;
        if (selected && crossFilterKey(selected) in ui.filters) ui.clearFilter(crossFilterKey(selected));
        else if (ui.selectedWidgetIds.length > 0) ui.selectWidget(null);
        else ui.clearFilters(Object.keys(ui.filters).filter(isCrossFilterKey));
        return;
      }
      if (ui.mode !== "edit") return;
      const report = useDocumentStore.getState().report;
      const ids = ui.selectedWidgetIds.filter((id) => findWidget(report, id));

      if (isShortcut(e, "copyStyle")) {
        if (!ui.selectedWidgetId) return;
        e.preventDefault();
        copyWidgetStyle(ui.selectedWidgetId);
        return;
      }
      if (isShortcut(e, "pasteStyle")) {
        if (ids.length === 0 || !ui.copiedStyle) return;
        e.preventDefault();
        pasteStyleToWidgets(ids);
        return;
      }
      // Let the native `paste` event run first (so an image on the OS clipboard wins in `useImagePaste`),
      // with a short fallback when the browser omits `paste` (e.g. empty OS clipboard).
      if (isShortcut(e, "paste") && ui.clipboardWidgets.length > 0) {
        scheduleWidgetPasteFallback();
        return;
      }
      if (ids.length === 0) return;

      if (isShortcut(e, "delete")) {
        e.preventDefault();
        deleteWidgets(ids);
      } else if (isShortcut(e, "duplicate")) {
        e.preventDefault(); // browsers bookmark on Ctrl+D
        duplicateWidgets(ids);
      } else if (isShortcut(e, "copy")) {
        if (hasTextSelection()) return; // copying selected text (a table cell, a title) stays the browser's
        copyWidgets(ids);
      } else if (isShortcut(e, "group")) {
        e.preventDefault();
        groupSelection(ids);
      } else if (isShortcut(e, "ungroup")) {
        e.preventDefault();
        ungroupSelection(ids);
      } else if (isShortcut(e, "nudge") || isShortcut(e, "nudgeFar")) {
        // Below the wide breakpoint the canvas shows a derived layout; nudging would move the hidden saved one.
        if (useViewportStore.getState().breakpoint !== "wide") return;
        e.preventDefault();
        const step = isShortcut(e, "nudgeFar") ? 4 : 1;
        nudgeWidgets(ids, e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0, e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
