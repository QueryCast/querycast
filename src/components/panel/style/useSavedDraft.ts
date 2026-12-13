import { useState } from "react";

export type SavedDraft<T> = { scope: string; saved: string; value: T };

// Dropped rather than only hidden: after an undo moves the saved value away and a redo brings it back, a kept draft
// would bring back stale, possibly invalid, text.
export function keepDraft<T>(draft: SavedDraft<T> | null, scope: string, savedKey: string): SavedDraft<T> | null {
  return draft !== null && draft.scope === scope && draft.saved === savedKey ? draft : null;
}

export function useSavedDraft<T>(scope: string, savedKey: string, fromSaved: () => T): [T, (next: T, nextSavedKey: string) => void] {
  const [draft, setDraftState] = useState<SavedDraft<T> | null>(null);
  const kept = keepDraft(draft, scope, savedKey);
  // Drop a stale draft during render (React re-renders once, then the two agree).
  if (kept !== draft) setDraftState(kept);
  const current = kept ? kept.value : fromSaved();
  return [current, (value, saved) => setDraftState({ scope, saved, value })];
}

export function parseNumberText(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}
