import { useEffect } from "react";
import { useUiStore } from "../ui/store";
import { pasteClipboardWidgets } from "../widgets/actions";
import { addImageFile, isImageFile } from "../widgets/imageFile";
import { isTypingTarget } from "./useWidgetShortcuts";

let pendingPasteFallback: number | null = null;

export function cancelWidgetPasteFallback(): void {
  if (pendingPasteFallback !== null) {
    window.clearTimeout(pendingPasteFallback);
    pendingPasteFallback = null;
  }
}

// Fallback when a browser omits the native paste event (e.g. empty OS clipboard); cancelled if paste fires so OS images win.
export function scheduleWidgetPasteFallback(): void {
  cancelWidgetPasteFallback();
  pendingPasteFallback = window.setTimeout(() => {
    pendingPasteFallback = null;
    const ui = useUiStore.getState();
    if (ui.mode !== "edit" || ui.activeDataSourceId || ui.clipboardWidgets.length === 0) return;
    pasteClipboardWidgets();
  }, 30);
}

// Checks activeElement first: Chromium dispatches paste to the DOM selection anchor, which can stay
// inside PropertyPanel after clicking a user-select:none widget.
function isPasteBlocked(target: EventTarget | null): boolean {
  const active = document.activeElement;
  if (active && active !== document.body && active !== document.documentElement) {
    return isTypingTarget(active);
  }
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT" ||
    el.isContentEditable ||
    !!el.closest('[role="listbox"],[role="dialog"]')
  );
}

export function useImagePaste() {
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      cancelWidgetPasteFallback();
      if (e.defaultPrevented || isPasteBlocked(e.target)) return;
      const ui = useUiStore.getState();
      if (ui.mode !== "edit" || ui.activeDataSourceId) return;
      const image = Array.from(e.clipboardData?.files ?? []).find(isImageFile);
      if (image) {
        e.preventDefault();
        void addImageFile(image);
        return;
      }
      if (ui.clipboardWidgets.length > 0 && !e.clipboardData?.files.length) {
        e.preventDefault();
        pasteClipboardWidgets();
      }
    };
    window.addEventListener("paste", onPaste);
    return () => {
      cancelWidgetPasteFallback();
      window.removeEventListener("paste", onPaste);
    };
  }, []);
}
