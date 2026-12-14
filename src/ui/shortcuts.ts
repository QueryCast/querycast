import { ariaKeyshortcuts, formatShortcut, matchesShortcut } from "@ui-sdk/core/shortcuts";

export type ShortcutGroup = "General" | "Editing" | "Selection" | "Editing text";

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

const APPLE = formatShortcut("mod").includes("⌘");

export const SHORTCUTS = {
  palette: { keys: "mod+k", label: "Open the command palette", group: "General", view: true },
  shortcuts: { keys: "?", label: "Show keyboard shortcuts", group: "General", view: true },
  print: { keys: "mod+p", label: "Print or save as PDF", group: "General", view: true },
  escape: { keys: "escape", label: "Clear the selection or cross-filters", group: "General", view: true },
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

export type ShortcutId = keyof typeof SHORTCUTS;

const entry = (id: ShortcutId): Shortcut => SHORTCUTS[id];

export function isShortcut(event: KeyboardEvent, id: ShortcutId): boolean {
  return matchesShortcut(event, entry(id).keys);
}

/** The keys for this platform, like `⌘D` on a Mac and `Ctrl+D` elsewhere. Of several, the first. */
export function shortcutText(id: ShortcutId): string {
  const { text, keys } = entry(id);
  return text ?? plain(formatShortcut(keys));
}

/** Every set of keys that runs it, for the shortcut sheet. */
export function shortcutAlternatives(id: ShortcutId): string[] {
  const { text, keys } = entry(id);
  return text ? [text] : keys.split(" ").map((one) => plain(formatShortcut(one)));
}

export function shortcutAria(id: ShortcutId): string {
  return ariaKeyshortcuts(entry(id).keys);
}

export function shortcutsFor(mode: "edit" | "view"): { group: ShortcutGroup; items: { id: ShortcutId; label: string; keys: string[] }[] }[] {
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
