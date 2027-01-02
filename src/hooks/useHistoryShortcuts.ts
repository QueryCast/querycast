import { useEffect, useEffectEvent } from "react";
import { useDocumentStore } from "../document/store";
import { APPLE, editsText, isShortcut } from "../ui/shortcuts";

// Runs even when focus is in a text input: editor inputs bind live to the document, so native text undo would fight it.
export function useHistoryShortcuts(canUndo: () => boolean = () => true) {
  const undoable = useEffectEvent(canUndo);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const undo = isShortcut(e, "undo");
      if (!undo && !isShortcut(e, "redo")) return;
      // On a Mac, ⌃Y in a text field pastes back what ⌃K cut.
      if (!undo && APPLE && e.ctrlKey && e.key.toLowerCase() === "y" && editsText(e.target)) return;
      if (e.target instanceof Element && e.target.closest("[data-draft]")) return;
      // A dialog that keeps a draft gets native text undo; the report behind it must not change unseen.
      if (document.querySelector('[aria-modal="true"]:not([data-live-edits])')) return;
      e.preventDefault();
      const doc = useDocumentStore.getState();
      if (!undo) doc.redo();
      else if (undoable()) doc.undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}
