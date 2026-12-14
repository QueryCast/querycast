import { isDataWidget, isDecoration, pageOfWidget } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { Page, Widget } from "../../document/types";
import { useUiStore } from "../../ui/store";
import {
  copyWidgets,
  copyWidgetStyle,
  deleteWidgets,
  duplicateWidgets,
  groupSelection,
  hideReportControlHere,
  setShowOnEveryPage,
  pasteClipboardWidgets,
  pasteStyleToWidgets,
} from "../../widgets/actions";
import { copyableStyle, reorderDecoration, summarizeSelection } from "../../widgets/canvasTools";
import { canBeReportControl, isDrawnChart } from "../../widgets/meta";
import { specIssue } from "../../widgets/spec";
import type { ElementMenuItem } from "./ElementContextMenu";

const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
const MOD = isMac ? "⌘" : "Ctrl+";

export const DATA_Z_ORDER_REASON = "Charts and controls always sit above shapes and text";

export function buildWidgetMenuItems(
  pages: readonly Page[],
  primary: Widget,
  selectedWidgets: readonly Widget[],
): ElementMenuItem[] {
  const doc = useDocumentStore.getState();
  const ui = useUiStore.getState();
  const ids = selectedWidgets.map((w) => w.id);
  const copiedStyle = ui.copiedStyle;
  const { allLocked, sharedGroupId, groupBlockReason, canPasteStyle } = summarizeSelection(
    pages,
    selectedWidgets,
    copiedStyle,
  );

  const canCopyStyle = copyableStyle(primary) !== null;
  const pasteStyleTitle = !copiedStyle
    ? "Copy a widget's style first"
    : !canPasteStyle
      ? "Copied style isn't compatible with this selection"
      : undefined;

  const fields = isDataWidget(primary) ? doc.report.dataSources.find((d) => d.id === primary.dataSourceId)?.fields : undefined;
  const items: ElementMenuItem[] = [
    ...(selectedWidgets.length === 1 && isDataWidget(primary) && isDrawnChart(primary.type) && !specIssue(primary.type, primary.query, fields)
      ? [
          {
            id: "view-data",
            label: "View data",
            icon: "table" as const,
            onSelect: () => {
              // Move focus off this unmounting menu item so ModalShell returns focus to the chart's trigger on close.
              document.querySelector<HTMLElement>(`[data-widget-id="${CSS.escape(primary.id)}"] button[aria-label="View data"]`)?.focus({ preventScroll: true });
              ui.setViewDataWidget(primary.id);
            },
          },
          { kind: "separator" as const, id: "sep-data" },
        ]
      : []),
    {
      id: "copy",
      label: "Copy",
      icon: "copy",
      shortcut: `${MOD}C`,
      onSelect: () => {
        copyWidgets(ids);
      },
    },
    {
      id: "paste",
      label: "Paste",
      icon: "clipboard",
      shortcut: `${MOD}V`,
      disabled: ui.clipboardWidgets.length === 0,
      title: ui.clipboardWidgets.length === 0 ? "Nothing copied yet" : undefined,
      onSelect: () => {
        pasteClipboardWidgets();
      },
    },
    {
      id: "duplicate",
      label: "Duplicate",
      icon: "copy",
      shortcut: `${MOD}D`,
      onSelect: () => {
        duplicateWidgets(ids);
      },
    },
    { kind: "separator", id: "sep-style" },
    {
      id: "copy-style",
      label: "Copy style",
      icon: "paintbrush",
      shortcut: isMac ? "⌥⌘C" : "Ctrl+Alt+C",
      disabled: !canCopyStyle,
      title: !canCopyStyle ? "This widget has no copyable style" : undefined,
      onSelect: () => {
        copyWidgetStyle(primary.id);
      },
    },
    {
      id: "paste-style",
      label: "Paste style",
      icon: "paintbrush",
      shortcut: isMac ? "⌥⌘V" : "Ctrl+Alt+V",
      disabled: !canPasteStyle,
      title: pasteStyleTitle,
      onSelect: () => {
        pasteStyleToWidgets(ids);
      },
    },
  ];

  if (selectedWidgets.length === 1) {
    if (isDecoration(primary)) {
      const home = pageOfWidget({ pages: pages as Page[] }, primary.id);
      const homeDecos = home ? home.widgets.filter(isDecoration) : [];
      const canFront = Object.keys(reorderDecoration(homeDecos, primary.id, "front")).length > 0;
      const canBack = Object.keys(reorderDecoration(homeDecos, primary.id, "back")).length > 0;
      items.push(
        { kind: "separator", id: "sep-order" },
        {
          id: "bring-front",
          label: "Bring to front",
          icon: "bringToFront",
          disabled: !canFront,
          onSelect: () => doc.setDecorationOrder(primary.id, "front"),
        },
        {
          id: "bring-forward",
          label: "Bring forward",
          icon: "bringForward",
          disabled: !canFront,
          onSelect: () => doc.setDecorationOrder(primary.id, "forward"),
        },
        {
          id: "send-backward",
          label: "Send backward",
          icon: "sendBackward",
          disabled: !canBack,
          onSelect: () => doc.setDecorationOrder(primary.id, "backward"),
        },
        {
          id: "send-back",
          label: "Send to back",
          icon: "sendToBack",
          disabled: !canBack,
          onSelect: () => doc.setDecorationOrder(primary.id, "back"),
        },
      );
    } else {
      items.push(
        { kind: "separator", id: "sep-order" },
        {
          id: "bring-front",
          label: "Bring to front",
          icon: "bringToFront",
          disabled: true,
          title: DATA_Z_ORDER_REASON,
          onSelect: () => {},
        },
        {
          id: "bring-forward",
          label: "Bring forward",
          icon: "bringForward",
          disabled: true,
          title: DATA_Z_ORDER_REASON,
          onSelect: () => {},
        },
        {
          id: "send-backward",
          label: "Send backward",
          icon: "sendBackward",
          disabled: true,
          title: DATA_Z_ORDER_REASON,
          onSelect: () => {},
        },
        {
          id: "send-back",
          label: "Send to back",
          icon: "sendToBack",
          disabled: true,
          title: DATA_Z_ORDER_REASON,
          onSelect: () => {},
        },
      );
    }
  }

  items.push(
    { kind: "separator", id: "sep-arrange" },
    {
      id: allLocked ? "unlock" : "lock",
      label: allLocked ? "Unlock" : "Lock",
      icon: allLocked ? "unlock" : "lock",
      onSelect: () => doc.setLocked(ids, !allLocked),
    },
    sharedGroupId
      ? {
          id: "ungroup",
          label: "Ungroup",
          icon: "ungroup",
          shortcut: isMac ? "⇧⌘G" : "Ctrl+Shift+G",
          onSelect: () => doc.ungroup(sharedGroupId),
        }
      : {
          id: "group",
          label: "Group",
          icon: "group",
          shortcut: `${MOD}G`,
          disabled: groupBlockReason !== null,
          title: groupBlockReason ?? undefined,
          onSelect: () => {
            groupSelection(ids);
          },
        },
    ...(selectedWidgets.length === 1 && isDataWidget(primary) && canBeReportControl(primary.type)
      ? primary.reportControl
        ? [
            {
              id: "show-on-this-page-only",
              label: "Show on this page only",
              icon: "layers" as const,
              onSelect: () => setShowOnEveryPage(primary.id, false),
            },
            {
              id: "hide-on-this-page",
              label: "Hide on this page",
              icon: "eyeOff" as const,
              disabled: (primary.hiddenPageIds?.length ?? 0) >= pages.length - 1,
              title: (primary.hiddenPageIds?.length ?? 0) >= pages.length - 1 ? "It's only shown on this page" : undefined,
              onSelect: () => hideReportControlHere(primary.id),
            },
          ]
        : [
            {
              id: "show-on-every-page",
              label: "Show on every page",
              icon: "layers" as const,
              onSelect: () => setShowOnEveryPage(primary.id, true),
            },
          ]
      : []),
    { kind: "separator", id: "sep-delete" },
    {
      id: "delete",
      label: "Delete",
      icon: "trash",
      shortcut: "Del",
      danger: true,
      disabled: allLocked,
      title: allLocked ? "Unlock to delete" : undefined,
      onSelect: () => deleteWidgets(ids),
    },
  );

  return items;
}
