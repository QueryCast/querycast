import { useEffect } from "react";
import { useDocumentStore } from "../document/store";
import { useUiStore } from "../ui/store";
import { NARROW_WINDOW_BELOW } from "../ui/panelPrefs";

export function usePanelLayout() {
  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${NARROW_WINDOW_BELOW - 1}px)`);
    const sync = () => useUiStore.getState().setWindowNarrow(mq.matches);
    sync();
    mq.addEventListener("change", sync);

    const onKey = (e: KeyboardEvent) => {
      const ui = useUiStore.getState();
      if (ui.mode !== "edit" || ui.activeDataSourceId) return;
      if (e.key === "Escape" && !e.defaultPrevented &&
          !(e.target instanceof HTMLElement && e.target.closest("[role=dialog],[role=listbox]"))) {
        ui.closeInspectorOverlay();
      }
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (e.key === "\\") {
        e.preventDefault();
        // The Data menu lives in the canvas toolbar, which only exists once the report has data.
        if (useDocumentStore.getState().report.dataSources.length > 0) ui.toggleDataPanel();
      } else if (e.key === ".") {
        e.preventDefault();
        ui.toggleInspector();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      mq.removeEventListener("change", sync);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
}
