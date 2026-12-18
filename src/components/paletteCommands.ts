import { useShallow } from "zustand/react/shallow";
import { changeMode } from "../app/boot";
import { blockPlainText } from "../document/richText";
import { canvasWidgets, isDataWidget, resolvePage } from "../document/selectors";
import { useDocumentStore } from "../document/store";
import { themes } from "../document/themes";
import type { Page, Report, Widget } from "../document/types";
import { shortcutText } from "../ui/shortcuts";
import { useUiStore } from "../ui/store";
import { useViewportStore, type Device } from "../ui/viewport";
import { pasteClipboardWidgets, revealWidget } from "../widgets/actions";
import { DECORATION_ICON, DECORATION_LABEL, widgetIcon, widgetTypeLabel } from "../widgets/meta";
import { visibleSelection, widgetsOnPage } from "../widgets/reportControls";
import { autoTitle } from "../widgets/title";
import { ADD_OPTIONS, addToPage, IMAGE_CHOICE, sectionLabel } from "./canvas/AddChartMenu";
import { buildWidgetMenuItems } from "./canvas/widgetMenu";
import { openConnectorGallery } from "./connectors/store";
import type { TopBarJob } from "./TopBar";
import type { CommandEntry } from "./ui/CommandDialog";

/** TopBar's actions run through TopBar's own job, so its buttons show the progress and outcome. */
export type PaletteActions = {
  running: TopBarJob | null;
  print: () => void;
  exportReport: () => void;
  exportWithData?: () => void;
  importReport?: () => void;
  share?: () => void;
  saveCopy?: () => void;
  /** Why Share can't open, when the server has no sign-in. */
  shareUnavailable?: string;
  versionHistory: () => void;
  copyLink: (withFilters: boolean) => void;
};

const inspectorShown = (s: ReturnType<typeof useUiStore.getState>) => (s.windowNarrow ? s.inspectorOverlay : s.inspectorOpen);

function usePaletteState() {
  return {
    doc: useDocumentStore(useShallow((s) => ({ report: s.report, canUndo: s.canUndo, canRedo: s.canRedo }))),
    ui: useUiStore(
      useShallow((s) => ({
        mode: s.mode,
        activePageId: s.activePageId,
        selectedWidgetId: s.selectedWidgetId,
        selectedWidgetIds: s.selectedWidgetIds,
        clipboardWidgets: s.clipboardWidgets,
        dataPanelOpen: s.dataPanelOpen,
        panelOpen: inspectorShown(s),
        versionPreview: s.versionPreview,
        shareViewOnly: s.shareViewOnly,
      })),
    ),
    device: useViewportStore((s) => s.device),
  };
}

type PaletteInput = ReturnType<typeof usePaletteState> & { actions: PaletteActions; showShortcuts: () => void };

const JOB_PROGRESS: Record<TopBarJob, string> = {
  new: "Creating a report…",
  export: "Exporting…",
  "export-data": "Exporting…",
  import: "Importing…",
  "copy-link": "Copying…",
  "copy-link-filters": "Copying…",
  "save-copy": "Saving a copy…",
  print: "Preparing to print…",
};

const NEEDS_DATA = "Add a data source first";

// The context menu greys these out to explain stacking; in a search they would only be noise.
const STACKING = new Set(["bring-front", "bring-forward", "send-backward", "send-back"]);

export function usePaletteCommands(actions: PaletteActions, showShortcuts: () => void): CommandEntry[] {
  const input = { ...usePaletteState(), actions, showShortcuts };
  return input.ui.mode === "edit" ? editCommands(input) : viewCommands(input);
}

// A job shares one in-flight guard with the others, so while any runs, the rest wait too.
function jobCommand(running: TopBarJob | null, command: CommandEntry & { id: TopBarJob }): CommandEntry {
  return running ? { ...command, busy: running === command.id, disabledReason: JOB_PROGRESS[running] } : command;
}

function viewCommands({ doc, ui, actions, showShortcuts }: PaletteInput): CommandEntry[] {
  const { report } = doc;
  const visible = report.pages.filter((p) => !p.hidden);
  const navigable = (report.layout?.navigation ?? "tabs") !== "hidden" && visible.length > 1;
  const active = resolvePage(report.pages, ui.activePageId);
  const commands: CommandEntry[] = navigable ? pageCommands(visible, active) : [];
  if (!ui.versionPreview) {
    commands.push(
      jobCommand(actions.running, { id: "copy-link", label: "Copy link", group: "Report", icon: "copy", run: () => actions.copyLink(false) }),
      jobCommand(actions.running, {
        id: "copy-link-filters",
        label: "Copy link with current filters",
        group: "Report",
        icon: "filter",
        run: () => actions.copyLink(true),
      }),
    );
  }
  if (actions.importReport) commands.push(importCommand(actions.running, actions.importReport));
  commands.push(printCommand(actions));
  if (!ui.shareViewOnly) commands.push({ id: "edit-mode", label: "Edit report", group: "Report", icon: "edit", run: () => changeMode("edit") });
  commands.push(helpCommand(showShortcuts));
  return commands;
}

function editCommands({ doc, ui, device, actions, showShortcuts }: PaletteInput): CommandEntry[] {
  const { report } = doc;
  const hasData = report.dataSources.length > 0;
  const active = resolvePage(report.pages, ui.activePageId);
  const selected = visibleSelection(report.pages, ui.activePageId, ui.selectedWidgetIds);
  const primary = selected.find((w) => w.id === ui.selectedWidgetId) ?? selected.at(-1);

  const commands: CommandEntry[] = [];

  if (primary) {
    for (const item of buildWidgetMenuItems(report.pages, primary, selected)) {
      if (item.kind === "separator" || (item.disabled && STACKING.has(item.id))) continue;
      commands.push({
        id: `selection:${item.id}`,
        label: item.label,
        group: "Selection",
        icon: item.icon,
        shortcut: item.shortcut,
        disabledReason: item.disabled ? (item.title ?? "Not available for this selection") : undefined,
        run: item.onSelect,
      });
    }
  } else if (ui.clipboardWidgets.length > 0) {
    commands.push({ id: "paste", label: "Paste", group: "Selection", icon: "clipboard", shortcut: shortcutText("paste"), run: () => void pasteClipboardWidgets() });
  }

  commands.push(
    {
      id: "undo",
      label: "Undo",
      group: "Edit",
      icon: "undo",
      shortcut: shortcutText("undo"),
      disabledReason: doc.canUndo ? undefined : "Nothing to undo",
      run: () => useDocumentStore.getState().undo(),
    },
    {
      id: "redo",
      label: "Redo",
      group: "Edit",
      icon: "redo",
      shortcut: shortcutText("redo"),
      disabledReason: doc.canRedo ? undefined : "Nothing to redo",
      run: () => useDocumentStore.getState().redo(),
    },
  );

  commands.push(...addCommands(hasData));
  // A report without data shows the drop zone instead of its pages, so these would change nothing visible.
  if (hasData) commands.push(...pageCommands(report.pages, active), ...widgetCommands(report, active));

  for (const ds of report.dataSources) {
    commands.push({
      id: `source:${ds.id}`,
      label: `Open ${ds.name}`,
      group: "Data",
      icon: "database",
      hint: "Data source",
      keywords: ["data source", "fields"],
      run: () => useUiStore.getState().openDataSource(ds.id),
    });
  }
  commands.push({ id: "add-data", label: "Add data…", group: "Data", icon: "plus", keywords: ["connect", "upload", "csv"], run: openConnectorGallery });
  if (hasData) {
    commands.push({
      id: "data-panel",
      label: ui.dataPanelOpen ? "Hide data sources" : "Show data sources",
      group: "Data",
      icon: "database",
      shortcut: shortcutText("dataPanel"),
      run: () => useUiStore.getState().toggleDataPanel(),
    });
  }

  commands.push({
    id: "report-settings",
    label: "Report settings",
    group: "Report",
    icon: "sliders",
    keywords: ["page width", "navigation", "calendar", "time zone", "name"],
    disabledReason: hasData ? undefined : NEEDS_DATA,
    run: () => {
      useUiStore.getState().selectWidget(null);
      // On a narrow window, clearing the selection closes the inspector too.
      if (!inspectorShown(useUiStore.getState())) useUiStore.getState().toggleInspector();
    },
  });
  if (hasData) {
    commands.push({
      id: "inspector",
      label: ui.panelOpen ? "Hide properties panel" : "Show properties panel",
      group: "Report",
      icon: "panelRight",
      shortcut: shortcutText("inspector"),
      run: () => useUiStore.getState().toggleInspector(),
    });
  }
  commands.push(
    jobCommand(actions.running, { id: "export", label: "Export report file", group: "Report", icon: "download", hint: ".json", run: actions.exportReport }),
  );
  if (actions.exportWithData) {
    commands.push(
      jobCommand(actions.running, {
        id: "export-data",
        label: "Export report with data",
        group: "Report",
        icon: "download",
        hint: ".zip",
        run: actions.exportWithData,
      }),
    );
  }
  if (actions.importReport) commands.push(importCommand(actions.running, actions.importReport));
  commands.push(printCommand(actions));
  if (actions.share) {
    commands.push({ id: "share", label: "Share…", group: "Report", icon: "link", keywords: ["share link", "invite"], disabledReason: actions.shareUnavailable, run: actions.share });
  }
  if (actions.saveCopy) {
    commands.push(jobCommand(actions.running, { id: "save-copy", label: "Save a copy", group: "Report", icon: "copy", hint: "To your library", run: actions.saveCopy }));
  }
  commands.push({ id: "history", label: "Version history…", group: "Report", icon: "clock", keywords: ["restore"], run: actions.versionHistory });

  for (const theme of themes) {
    if (!hasData || theme.id === report.theme.id) continue;
    commands.push({
      id: `theme:${theme.id}`,
      label: `Use the ${theme.name} theme`,
      group: "Theme",
      icon: "paintbrush",
      keywords: ["theme", "colours", "colors", "style"],
      run: () => useDocumentStore.getState().setTheme(theme),
    });
  }

  commands.push({ id: "view-mode", label: "Switch to view mode", group: "View", icon: "eye", keywords: ["preview"], run: () => changeMode("view") });
  const devices: { device: Device; label: string }[] = [
    { device: "desktop", label: "Edit at desktop width" },
    { device: "tablet", label: "Preview tablet layout" },
    { device: "mobile", label: "Preview mobile layout" },
  ];
  for (const d of devices) {
    if (d.device === device) continue;
    commands.push({
      id: `device:${d.device}`,
      label: d.label,
      group: "View",
      icon: "page",
      keywords: ["responsive", "device", "width"],
      disabledReason: hasData || d.device === "desktop" ? undefined : NEEDS_DATA,
      run: () => useViewportStore.getState().setDevice(d.device),
    });
  }

  commands.push(helpCommand(showShortcuts));
  return commands;
}

function addCommands(hasData: boolean): CommandEntry[] {
  return ADD_OPTIONS.map((o) => ({
    id: `add:${o.value}`,
    label: `Add ${o.label.toLowerCase()}${o.value === IMAGE_CHOICE ? "…" : ""}`,
    group: "Add to page",
    icon: o.icon,
    hint: o.hint,
    keywords: [sectionLabel(o.section)],
    disabledReason: hasData ? undefined : NEEDS_DATA,
    run: () => addToPage(o.value),
  }));
}

function pageCommands(pages: Page[], active: Page): CommandEntry[] {
  return pages
    .filter((p) => p.id !== active.id)
    .map((p) => ({
      id: `page:${p.id}`,
      label: `Go to ${p.name}`,
      group: "Pages",
      icon: "page",
      hint: p.hidden ? "Hidden in view mode" : undefined,
      keywords: ["page"],
      run: () => useUiStore.getState().setActivePage(p.id),
    }));
}

function widgetCommands(report: Report, active: Page): CommandEntry[] {
  const onOtherPages = report.pages.filter((p) => p.id !== active.id).flatMap((p) => canvasWidgets(p).map((w) => ({ w, page: p })));
  return [...widgetsOnPage(report, active).map((w) => ({ w, page: active })), ...onOtherPages].map(({ w, page }) => {
    const kind = isDataWidget(w) ? widgetTypeLabel(w.type) : DECORATION_LABEL[w.kind];
    return {
      id: `widget:${w.id}`,
      label: widgetName(report, w),
      group: "Select widget",
      icon: isDataWidget(w) ? widgetIcon(w.type) : DECORATION_ICON[w.kind],
      hint: page.id === active.id ? kind : `${kind} on ${page.name}`,
      run: () => {
        const store = useUiStore.getState();
        if (page.id !== active.id) store.setActivePage(page.id);
        store.selectWidget(w.id);
        revealWidget(w.id);
      },
    };
  });
}

function widgetName(report: Report, w: Widget): string {
  if (isDataWidget(w)) {
    const fields = report.dataSources.find((d) => d.id === w.dataSourceId)?.fields ?? [];
    return w.style.title?.trim() || autoTitle(w, fields);
  }
  const text = w.text?.blocks.map(blockPlainText).find((t) => t.trim())?.trim();
  return text || w.image?.alt?.trim() || DECORATION_LABEL[w.kind];
}

function importCommand(running: TopBarJob | null, run: () => void): CommandEntry {
  return jobCommand(running, { id: "import", label: "Import report file…", group: "Report", icon: "upload", hint: ".json or .zip", keywords: ["open"], run });
}

function printCommand(actions: PaletteActions): CommandEntry {
  return jobCommand(actions.running, {
    id: "print",
    label: "Print or save as PDF",
    group: "Report",
    icon: "printer",
    keywords: ["pdf"],
    shortcut: shortcutText("print"),
    run: actions.print,
  });
}

function helpCommand(showShortcuts: () => void): CommandEntry {
  return { id: "shortcuts", label: "Keyboard shortcuts", group: "Help", icon: "list", keywords: ["help", "keys", "hotkeys"], shortcut: shortcutText("shortcuts"), run: showShortcuts };
}
