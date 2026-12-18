import { useEffect } from "react";
import { useDocumentStore } from "../document/store";
import { APPLE, isShortcut } from "../ui/shortcuts";
import { isTypingTarget } from "./useWidgetShortcuts";

// Runs even when focus is in a text input: editor inputs bind live to the document, so native text undo would fight it.
export function useHistoryShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const undo = isShortcut(e, "undo");
      if (!undo && !isShortcut(e, "redo")) return;
      // On a Mac, ⌃Y in a text field pastes back what ⌃K cut.
      if (!undo && APPLE && e.ctrlKey && e.key.toLowerCase() === "y" && isTypingTarget(e.target)) return;
      // A dialog that keeps a draft gets native text undo; the report behind it must not change unseen.
      if (document.querySelector('[aria-modal="true"]:not([data-live-edits])')) return;
      e.preventDefault();
      const doc = useDocumentStore.getState();
      if (undo) doc.undo();
      else doc.redo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
