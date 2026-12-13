import { useEffect } from "react";
import { useDocumentStore } from "../document/store";

// Runs even when focus is in a text input: editor inputs bind live to the document, so native text undo would fight it.
export function useHistoryShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      // A dialog that keeps a draft gets native text undo; the report behind it must not change unseen.
      if (document.querySelector('[aria-modal="true"]:not([data-live-edits])')) return;
      const key = e.key.toLowerCase();
      const { undo, redo } = useDocumentStore.getState();
      if (key === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (key === "y" && !e.metaKey) {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
