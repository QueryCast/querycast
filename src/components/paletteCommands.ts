import { changeMode } from "../app/boot";
import { DECORATION_PRESETS, PRESET_META } from "../document/decorations";
import { canvasWidgets, isDataWidget, resolvePage } from "../document/selectors";
import type { useDocumentStore } from "../document/store";
import { themes } from "../document/themes";
import type { DecorationWidget, Page, Report, Widget } from "../document/types";
import { shortcutAria, shortcutText, type ShortcutId } from "../ui/shortcuts";
import { useUiStore } from "../ui/store";
import { useViewportStore, type Device } from "../ui/viewport";
import { insertDecoration, insertWidget, pasteClipboardWidgets, revealWidget } from "../widgets/actions";
import { CHART_META, CHART_TYPES, CONTROL_META, CONTROL_TYPES_LIST, widgetIcon, widgetTypeLabel } from "../widgets/meta";
import { widgetsOnPage } from "../widgets/reportControls";
import { autoTitle } from "../widgets/title";
import { PRESET_ICON } from "./canvas/AddChartMenu";
import { buildWidgetMenuItems } from "./canvas/widgetMenu";
import { openConnectorGallery } from "./connectors/store";
import type { TopBarJob } from "./TopBar";
import type { CommandEntry } from "./ui/CommandDialog";

export type PaletteCommand = CommandEntry & { run: () => void };

/** TopBar's actions run through TopBar's own job, so its buttons show the progress and outcome. */
export type PaletteActions = {
  running: TopBarJob | null;
  print: () => void;
  exportReport: () => void;
  exportWithData?: () => void;
  share?: () => void;
  /** Why Share can't open, when the server has no sign-in. */
  shareUnavailable?: string;
  versionHistory?: () => void;
  copyLink: (withFilters: boolean) => void;
  pickImage: () => void;
  showShortcuts: () => void;
};

type PaletteInput = {
  doc: Pick<ReturnType<typeof useDocumentStore.getState>, "report" | "canUndo" | "canRedo" | "undo" | "redo" | "setTheme">;
  ui: ReturnType<typeof useUiStore.getState>;
  device: Device;
  actions: PaletteActions;
};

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

const withShortcut = (id: ShortcutId) => ({ shortcut: shortcutText(id), ariaKeys: shortcutAria(id) });

export function paletteCommands(input: PaletteInput): PaletteCommand[] {
  return input.ui.mode === "edit" ? editCommands(input) : viewCommands(input);
}

// A job shares one in-flight guard with the others, so while any runs, the rest wait too.
function jobCommand(running: TopBarJob | null, key: TopBarJob, command: PaletteCommand): PaletteCommand {
  return running ? { ...command, busy: running === key, disabledReason: JOB_PROGRESS[running] } : command;
}

function viewCommands({ doc, ui, actions }: PaletteInput): PaletteCommand[] {
  const { report } = doc;
  const visible = report.pages.filter((p) => !p.hidden);
  const navigable = (report.layout?.navigation ?? "tabs") !== "hidden" && visible.length > 1;
  const active = resolvePage(report.pages, ui.activePageId);
  const commands: PaletteCommand[] = navigable ? pageCommands(visible, active) : [];
  if (!ui.versionPreview) {
    commands.push(
      jobCommand(actions.running, "copy-link", { id: "copy-link", label: "Copy link", group: "Report", icon: "copy", run: () => actions.copyLink(false) }),
      jobCommand(actions.running, "copy-link-filters", {
        id: "copy-link-filters",
        label: "Copy link with current filters",
        group: "Report",
        icon: "filter",
        run: () => actions.copyLink(true),
      }),
    );
  }
  commands.push(printCommand(actions));
  if (!ui.shareViewOnly) commands.push({ id: "edit-mode", label: "Edit report", group: "Report", icon: "edit", run: () => changeMode("edit") });
  commands.push(helpCommand(actions));
  return commands;
}

function editCommands({ doc, ui, device, actions }: PaletteInput): PaletteCommand[] {
  const { report } = doc;
  const hasData = report.dataSources.length > 0;
  const active = resolvePage(report.pages, ui.activePageId);
  const onPage = widgetsOnPage(report, active);
  const selected = ui.selectedWidgetIds.map((id) => onPage.find((w) => w.id === id)).filter((w): w is Widget => w !== undefined);
  const primary = selected.find((w) => w.id === ui.selectedWidgetId) ?? selected.at(-1);
  const panelOpen = ui.windowNarrow ? ui.inspectorOverlay : ui.inspectorOpen;

  const commands: PaletteCommand[] = [];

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
    commands.push({ id: "paste", label: "Paste", group: "Selection", icon: "clipboard", ...withShortcut("paste"), run: () => void pasteClipboardWidgets() });
  }

  commands.push(
    {
      id: "undo",
      label: "Undo",
      group: "Edit",
      icon: "undo",
      ...withShortcut("undo"),
      disabledReason: doc.canUndo ? undefined : "Nothing to undo",
      run: doc.undo,
    },
    {
      id: "redo",
      label: "Redo",
      group: "Edit",
      icon: "redo",
      ...withShortcut("redo"),
      disabledReason: doc.canRedo ? undefined : "Nothing to redo",
      run: doc.redo,
    },
  );

  commands.push(...addCommands(hasData, actions));
  commands.push(...pageCommands(report.pages, active));
  commands.push(...widgetCommands(report, active, onPage));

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
      ...withShortcut("dataPanel"),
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
      const now = useUiStore.getState();
      if (!(now.windowNarrow ? now.inspectorOverlay : now.inspectorOpen)) now.toggleInspector();
    },
  });
  if (hasData) {
    commands.push({
      id: "inspector",
      label: panelOpen ? "Hide properties panel" : "Show properties panel",
      group: "Report",
      icon: "panelRight",
      ...withShortcut("inspector"),
      run: () => useUiStore.getState().toggleInspector(),
    });
  }
  commands.push(
    jobCommand(actions.running, "export", { id: "export", label: "Export report file", group: "Report", icon: "download", hint: ".json", run: actions.exportReport }),
  );
  if (actions.exportWithData) {
    commands.push(
      jobCommand(actions.running, "export-data", {
        id: "export-data",
        label: "Export report with data",
        group: "Report",
        icon: "download",
        hint: ".zip",
        run: actions.exportWithData,
      }),
    );
  }
  commands.push(printCommand(actions));
  if (actions.share) {
    commands.push({ id: "share", label: "Share…", group: "Report", icon: "link", keywords: ["share link", "invite"], disabledReason: actions.shareUnavailable, run: actions.share });
  }
  if (actions.versionHistory) {
    commands.push({ id: "history", label: "Version history…", group: "Report", icon: "clock", keywords: ["restore"], run: actions.versionHistory });
  }

  for (const theme of themes) {
    if (theme.id === report.theme.id) continue;
    commands.push({
      id: `theme:${theme.id}`,
      label: `Use the ${theme.name} theme`,
      group: "Theme",
      icon: "paintbrush",
      keywords: ["theme", "colours", "colors", "style"],
      run: () => doc.setTheme(theme),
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
      run: () => useViewportStore.getState().setDevice(d.device),
    });
  }

  commands.push(helpCommand(actions));
  return commands;
}

function addCommands(hasData: boolean, actions: PaletteActions): PaletteCommand[] {
  const disabledReason = hasData ? undefined : NEEDS_DATA;
  const add = (label: string) => `Add ${label.toLowerCase()}`;
  return [
    ...CHART_TYPES.map((t): PaletteCommand => ({
      id: `add:${t}`,
      label: add(CHART_META[t].label),
      group: "Add to page",
      icon: CHART_META[t].icon,
      hint: CHART_META[t].hint,
      keywords: ["chart"],
      disabledReason,
      run: () => void insertWidget(t),
    })),
    ...CONTROL_TYPES_LIST.map((t): PaletteCommand => ({
      id: `add:${t}`,
      label: add(CONTROL_META[t].label),
      group: "Add to page",
      icon: CONTROL_META[t].icon,
      hint: CONTROL_META[t].hint,
      keywords: ["control", "filter"],
      disabledReason,
      run: () => void insertWidget(t),
    })),
    // Text and shapes need no data, but a report without data shows the drop zone instead of its pages.
    ...DECORATION_PRESETS.map((p): PaletteCommand => ({
      id: `add:${p}`,
      label: add(PRESET_META[p].label),
      group: "Add to page",
      icon: PRESET_ICON[p],
      hint: PRESET_META[p].hint,
      keywords: ["shape", "decoration"],
      disabledReason,
      run: () => void insertDecoration(p),
    })),
    { id: "add:image", label: "Add image…", group: "Add to page", icon: "image", hint: "Logo or picture", keywords: ["picture", "logo"], disabledReason, run: actions.pickImage },
  ];
}

function pageCommands(pages: Page[], active: Page): PaletteCommand[] {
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

function widgetCommands(report: Report, active: Page, onActive: Widget[]): PaletteCommand[] {
  const onOtherPages = report.pages.filter((p) => p.id !== active.id).flatMap((p) => canvasWidgets(p).map((w) => ({ w, page: p })));
  return [...onActive.map((w) => ({ w, page: active })), ...onOtherPages].map(({ w, page }) => {
    const kind = isDataWidget(w) ? widgetTypeLabel(w.type) : decorationKind(w);
    return {
      id: `widget:${w.id}`,
      label: widgetName(report, w),
      group: "Select widget",
      icon: isDataWidget(w) ? widgetIcon(w.type) : decorationIcon(w),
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
  const text = w.text?.blocks.map((b) => b.runs.map((r) => r.text).join("")).find((t) => t.trim())?.trim();
  return text || w.image?.alt?.trim() || decorationKind(w);
}

function decorationKind(w: DecorationWidget): string {
  if (w.kind === "shape") return PRESET_META[w.shape?.form === "ellipse" ? "ellipse" : "rectangle"].label;
  if (w.kind === "line") return PRESET_META[w.line?.form === "arrow" ? "arrow" : "straightLine"].label;
  return w.kind === "text" ? PRESET_META.text.label : "Image";
}

function decorationIcon(w: DecorationWidget) {
  if (w.kind === "shape") return PRESET_ICON[w.shape?.form === "ellipse" ? "ellipse" : "rectangle"];
  if (w.kind === "line") return PRESET_ICON[w.line?.form === "arrow" ? "arrow" : "straightLine"];
  return w.kind === "text" ? PRESET_ICON.text : "image";
}

function printCommand(actions: PaletteActions): PaletteCommand {
  return jobCommand(actions.running, "print", {
    id: "print",
    label: "Print or save as PDF",
    group: "Report",
    icon: "printer",
    keywords: ["pdf"],
    ...withShortcut("print"),
    run: actions.print,
  });
}

function helpCommand(actions: PaletteActions): PaletteCommand {
  return { id: "shortcuts", label: "Keyboard shortcuts", group: "Help", icon: "list", keywords: ["help", "keys", "hotkeys"], ...withShortcut("shortcuts"), run: actions.showShortcuts };
}
