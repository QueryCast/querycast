# Editor UI

## Primitives

Controls come from [`src/components/ui`](../../src/components/ui), built with shadcn/ui on the
UI SDK base (`@ui-sdk/react`). UI SDK owns their keyboard, focus and layering. Don't hand-roll a copy:
it works alone and breaks beside the others.

- Looks live in those components as variants and sizes. A call site passes `variant`, `size`, `tone` or `active`, and
  `className` only for layout (margin, width, flex, position). `shadcn/no-restyle` fails lint on padding, colour, type,
  radius or shadow classes at a call site; add a variant in `src/components/ui` instead. It lets `h-*` and `size-*`
  through, so pick a `size` rather than overriding the height.
- Popups render beside their anchor, so one opened from a report surface sits inside it. `POPUP_SURFACE` resets font,
  size and colour to the editor's, which is why popup content (control options, date ranges) uses editor colours.
- Menus and pickers open in `Popover`, `ListPopover` or `Select`. Don't position a box absolutely inside a panel: it
  clips in scrolling side panels. The popups go to the browser's top layer and mark themselves `data-popover` or
  `role="listbox"`, and `DataMenu` treats those as its own layers, so a click in a nested popup doesn't close the menu.
- List popups render in `document.body`. Rendered in place, a click on an option bubbles to a wrapping `<label>`, which
  clicks the trigger and reopens the list.
- Confirmations use `ConfirmDialog`. Don't call `window.confirm`, `alert` or `prompt`: they block the thread, can't
  show a busy or error state, and look foreign to the app. `querycast/no-browser-dialogs` fails lint on them.
- News that belongs to no one place on the page is a toast: how a job ended, what an AI tool changed, a failed save. Call
  UI SDK's `toast` (`toastOutcome` for how a job ended), which [`Toast.tsx`](../../src/components/ui/Toast.tsx) draws on
  every page. It leaves by itself, so nobody has to clear it, unless something is still wrong or still needs an answer.
  Never place a notice over the page by hand. What belongs to a dialog or panel stays in it, as a `Notice`.
- Element sizes come from `useElementSize` or `useBoxWidth`, not a new `ResizeObserver`.
  `querycast/no-raw-resize-observer` enforces this.
- Components, hooks and widgets never call `fetch`. Network calls live in `src/app` action modules, `src/persistence`
  and the `src/data` clients. `querycast/no-fetch-outside-data-layer` enforces this.
- UI copy has no em dashes. Use a comma, colon, full stop or parentheses. `querycast/no-em-dash-copy` enforces this.
- New icons go in `Icon`'s path set, not in inline `<svg>` markup in a feature component.
- A trigger that starts async work follows
  [Long-running and background actions](../../AGENTS.md#long-running-and-background-actions). Components use
  `useAsyncAction()` with `Button`, `Spinner` and `Notice`. Action modules in `src/app` use `createInFlightGuard()`.

## Keyboard and shortcuts

The canvas has global shortcuts (Delete, arrows, Escape, duplicate, group). Anything interactive on top of it has to
keep its keys to itself:

- **Escape stops at the top layer.** UI SDK closes the topmost popup and marks that Escape `defaultPrevented`, so it
  doesn't also clear the widget selection, clear cross-filters or close the dialog underneath. A handler for Escape
  outside `src/components/ui` checks `defaultPrevented` first.
- **Shortcut isolation.** `isTypingTarget` in [`useWidgetShortcuts.ts`](../../src/hooks/useWidgetShortcuts.ts) ignores
  key presses inside inputs, `contentEditable`, listboxes, dialogs and `[data-no-shortcuts]`. An interactive popover
  that is none of those must carry `data-no-shortcuts`, or Delete removes the selected widget while the user types.
  Undo and redo stay active in editor inputs on purpose, because those inputs write straight to the document store.
  A modal dialog that keeps a draft leaves Ctrl+Z to the browser's text undo, so the report can't change unseen
  behind it; a dialog whose inputs edit the report directly passes `liveEdits` to `ModalShell`.
- **One list of shortcuts.** Every global shortcut is defined once in [`shortcuts.ts`](../../src/ui/shortcuts.ts).
  Handlers match keys with `isShortcut` and labels show `shortcutText`, and the `?` sheet is generated from the same
  list, so a key, its label and its documentation can't drift apart. The command palette runs the same functions the
  menus call rather than keeping its own copies, so a command's undo step and disabled reason match its menu item.
- **Enter in a list footer.** An input in a `ListPopover` footer that closes the popover on Enter must call
  `preventDefault()`. Otherwise focus returns to the trigger button and the same Enter reopens the menu.
- **Focus back to the trigger.** A popover that moves focus to its trigger on close does it with `returnFocus` from
  [`Popover.tsx`](../../src/components/ui/Popover.tsx), never a bare `focus()`. A popover also closes when a dialog
  such as the command palette opens over it: `returnFocus` then leaves focus in the dialog, and `ModalShell` focuses
  the trigger when the dialog closes.

## Editor chrome and report theme

Two colour systems share the screen. Never mix them.

- **Editor chrome** (panels, dialogs, menus, the edit-mode top bar) uses the semantic tokens in
  [`index.css`](../../src/index.css) (`bg-primary`, `text-muted-foreground`, `border-border` and so on). It never reads
  `--qc-*` variables, or a report's theme leaks into the editor. Feature code outside `src/components/ui` still uses
  raw `zinc` and `indigo` classes in places; move them to tokens as you touch them.
- **Report surfaces** (widgets, controls, the view-mode header, filter bar and page tabs) read the `--qc-*` variables
  that [`themeVars.ts`](../../src/components/themeVars.ts) puts on the app root, and use the `report-*` button
  variants. A hard-coded `zinc` colour here breaks dark and custom report themes.

Non-utility CSS in [`index.css`](../../src/index.css) goes in `@layer base`. In Tailwind v4, unlayered rules beat
`@layer utilities`, so an unlayered element reset silently overrides classes such as `text-white` on buttons.
