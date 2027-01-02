import { formatShortcut, matchesShortcut } from "@ui-sdk/core/shortcuts";

type ShortcutGroup = "General" | "Editing" | "Selection" | "Editing text";

type Shortcut = {
  /** UI SDK key syntax: `mod` is ⌘ on a Mac and Ctrl elsewhere; a space separates alternatives. */
  keys: string;
  label: string;
  group: ShortcutGroup;
  /** Also works in view mode. */
  view?: true;
  /** Shown instead of the formatted keys, for a set of keys that reads better as one symbol. */
  text?: string;
};

// The isolate characters only matter in right-to-left text, and they would leak into labels and titles.
const plain = (formatted: string) => formatted.replace(/[\u2066-\u2069]/g, "");

export const APPLE = formatShortcut("mod").includes("⌘");

const SHORTCUTS = {
  palette: { keys: "mod+k", label: "Open the command palette", group: "General", view: true },
  shortcuts: { keys: "?", label: "Show keyboard shortcuts", group: "General", view: true },
  print: { keys: "mod+p", label: "Print or save as PDF", group: "General", view: true },
  escape: { keys: "escape", label: "Clear the selection or cross-filters", group: "General", view: true },
  notifications: { keys: "f6", label: "Go to notifications and back", group: "General", view: true },
  undo: { keys: "mod+z", label: "Undo", group: "Editing" },
  redo: { keys: "mod+shift+z ctrl+y", label: "Redo", group: "Editing" },
  dataPanel: { keys: "mod+\\", label: "Show or hide data sources", group: "Editing" },
  inspector: { keys: "mod+.", label: "Show or hide the properties panel", group: "Editing" },
  copy: { keys: "mod+c", label: "Copy", group: "Selection" },
  paste: { keys: "mod+v", label: "Paste", group: "Selection" },
  duplicate: { keys: "mod+d", label: "Duplicate", group: "Selection" },
  // A Mac keyboard labels Backspace "delete".
  delete: { keys: APPLE ? "backspace delete" : "delete backspace", label: "Delete", group: "Selection" },
  copyStyle: { keys: "mod+alt+c", label: "Copy style", group: "Selection" },
  pasteStyle: { keys: "mod+alt+v", label: "Paste style", group: "Selection" },
  group: { keys: "mod+g", label: "Group", group: "Selection" },
  ungroup: { keys: "mod+shift+g", label: "Ungroup", group: "Selection" },
  nudge: { keys: "up down left right", label: "Nudge", group: "Selection", text: "↑↓←→" },
  nudgeFar: { keys: "shift+up shift+down shift+left shift+right", label: "Nudge further", group: "Selection", text: APPLE ? "⇧↑↓←→" : "Shift+↑↓←→" },
  bold: { keys: "mod+b", label: "Bold", group: "Editing text" },
  italic: { keys: "mod+i", label: "Italic", group: "Editing text" },
  link: { keys: "mod+k", label: "Add a link", group: "Editing text" },
} satisfies Record<string, Shortcut>;

type ShortcutId = keyof typeof SHORTCUTS;

const entry = (id: ShortcutId): Shortcut => SHORTCUTS[id];

/** A key pressed while an input method composes text belongs to it; Safari marks the key that ends it with 229. */
export const isComposing = (event: KeyboardEvent) => event.isComposing || event.keyCode === 229;

/** A modal dialog owns the keyboard, so shortcuts that act behind it wait until it closes. */
export const modalOpen = () => document.querySelector('[aria-modal="true"]') !== null;

/** Whether the target edits text, where a Mac's ⌃K and ⌃Y cut and paste back a line. Chromium gives number inputs no selectionStart. */
export function editsText(t: EventTarget | null): boolean {
  const el = t as (HTMLElement & { selectionStart?: number | null; type?: string }) | null;
  if (!el || !el.tagName) return false;
  return el.isContentEditable || el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && (el.selectionStart != null || el.type === "number"));
}

export function isShortcut(event: KeyboardEvent, id: ShortcutId) {
  if (isComposing(event)) return false;
  const { keys } = entry(id);
  // A Mac also takes Ctrl in place of ⌘, as the editor always has.
  return matchesShortcut(event, keys) || (APPLE && matchesShortcut(event, keys, false));
}

/** Every set of keys that runs it, like `⌘D` on a Mac and `Ctrl+D` elsewhere. */
function shortcutAlternatives(id: ShortcutId) {
  const { text, keys } = entry(id);
  return text ? [text] : keys.split(" ").map((one) => plain(formatShortcut(one)));
}

/** For a UI SDK part that listens for the keys itself. */
export const shortcutKeys = (id: ShortcutId) => entry(id).keys;

export const shortcutText = (id: ShortcutId) => shortcutAlternatives(id)[0]!;

export function shortcutsFor(mode: "edit" | "view") {
  const groups = new Map<ShortcutGroup, { id: ShortcutId; label: string; keys: string[] }[]>();
  for (const id of Object.keys(SHORTCUTS) as ShortcutId[]) {
    const s = entry(id);
    if (mode === "view" && !s.view) continue;
    const list = groups.get(s.group) ?? [];
    list.push({ id, label: s.label, keys: shortcutAlternatives(id) });
    groups.set(s.group, list);
  }
  return [...groups].map(([group, items]) => ({ group, items }));
}
