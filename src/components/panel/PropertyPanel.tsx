import { findDataWidget, findWidget, isDecoration, resolvePage } from "../../document/selectors";
import { useDocumentStore } from "../../document/store";
import type { Page, Widget } from "../../document/types";
import { useUiStore, type RightPanelTab } from "../../ui/store";
import { shortcutText } from "../../ui/shortcuts";
import { deleteWidget, duplicateWidget } from "../../widgets/actions";
import { widgetIcon, widgetTypeLabel } from "../../widgets/meta";
import { widgetsOnPage } from "../../widgets/reportControls";
import { DATA_Z_ORDER_REASON } from "../canvas/widgetMenu";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { MiniButton } from "./controls";
import { DataTab } from "./DataTab";
import { DecorationPanel } from "./DecorationPanel";
import { MultiSelectPanel } from "./MultiSelectPanel";
import { ReportPanel } from "./ReportPanel";
import { StyleTab } from "./StyleTab";

const EMPTY_PAGES: Page[] = [];

const DATA_Z_ORDER_BUTTONS = [
  { label: "Bring to front", icon: "bringToFront" as const },
  { label: "Bring forward", icon: "bringForward" as const },
  { label: "Send backward", icon: "sendBackward" as const },
  { label: "Send to back", icon: "sendToBack" as const },
];

function visibleSelection(pages: Page[], activePageId: string | null, selectedIds: readonly string[]): Widget[] {
  const page = resolvePage(pages, activePageId);
  const visible = new Map(widgetsOnPage({ pages }, page).map((w) => [w.id, w]));
  return selectedIds.map((id) => visible.get(id)).filter((w): w is Widget => w !== undefined);
}

export function PropertyPanel() {
  const overlay = useUiStore((s) => s.windowNarrow);
  const selectedId = useUiStore((s) => s.selectedWidgetId);
  const selectedIds = useUiStore((s) => s.selectedWidgetIds);
  const activePageId = useUiStore((s) => s.activePageId);
  const multi = selectedIds.length >= 2;
  const pages = useDocumentStore((s) => (multi ? s.report.pages : EMPTY_PAGES));
  const single = useDocumentStore((s) => (!multi ? findWidget(s.report, selectedIds[0] ?? selectedId) : undefined));

  const selectedWidgets = multi && pages.length > 0 ? visibleSelection(pages, activePageId, selectedIds) : [];

  const resolvedSingle = selectedWidgets.length === 1 ? selectedWidgets[0]! : single;

  return (
    <aside data-no-shortcuts aria-label="Properties" className={`flex w-[300px] max-w-[90vw] shrink-0 flex-col border-l border-zinc-200 bg-white lg:max-w-full ${overlay ? "absolute top-10 right-0 bottom-0 z-30 shadow-2xl shadow-zinc-900/20" : ""}`}>
      {selectedWidgets.length >= 2 ? (
        <MultiSelectPanel widgets={selectedWidgets} />
      ) : resolvedSingle ? (
        isDecoration(resolvedSingle) ? <DecorationPanel key={resolvedSingle.id} id={resolvedSingle.id} /> : <WidgetPanel key={resolvedSingle.id} id={resolvedSingle.id} />
      ) : (
        <ReportPanel />
      )}
    </aside>
  );
}

function WidgetPanel({ id }: { id: string }) {
  const tab = useUiStore((s) => s.rightPanelTab);
  const setTab = useUiStore((s) => s.setRightPanelTab);
  const widget = useDocumentStore((s) => findDataWidget(s.report, id));
  const setLocked = useDocumentStore((s) => s.setLocked);
  if (!widget) return null;
  const locked = Boolean(widget.locked);
  return (
    <>
      <div className="flex h-10 shrink-0 items-center gap-0.5 border-b border-zinc-100 pl-2.5 pr-1.5">
        <Icon name={widgetIcon(widget.type)} size={15} className="mr-1 shrink-0 text-zinc-500" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-900" title={widgetTypeLabel(widget.type)}>
          {widgetTypeLabel(widget.type)}
        </span>
        <div className="flex shrink-0 items-center">
          {DATA_Z_ORDER_BUTTONS.map(({ label, icon }) => (
            <MiniButton key={label} label={label} title={DATA_Z_ORDER_REASON} disabled compact onClick={() => {}}>
              <Icon name={icon} size={13} />
            </MiniButton>
          ))}
        </div>
        <span className="mx-0.5 h-4 w-px shrink-0 bg-zinc-200" aria-hidden="true" />
        <IconButton
          label={locked ? "Unlock" : "Lock"}
          size="sm"
          tone="accent"
          active={locked}
          onClick={() => setLocked([widget.id], !locked)}
        >
          <Icon name={locked ? "lock" : "unlock"} size={14} />
        </IconButton>
        <IconButton label={`Duplicate (${shortcutText("duplicate")})`} size="sm" onClick={() => duplicateWidget(widget.id)}>
          <Icon name="copy" size={14} />
        </IconButton>
        <IconButton
          label={`Delete (${shortcutText("delete")})`}
          title={locked ? "Unlock to delete" : `Delete (${shortcutText("delete")})`}
          disabled={locked}
          size="sm"
          tone="destructive"
          onClick={() => deleteWidget(widget.id)}
        >
          <Icon name="trash" size={14} />
        </IconButton>
      </div>
      <Tabs value={tab} onChange={setTab} />
      <div className="min-h-0 flex-1 overflow-y-auto">{tab === "setup" ? <DataTab widget={widget} /> : <StyleTab widget={widget} />}</div>
    </>
  );
}

function Tabs({ value, onChange }: { value: RightPanelTab; onChange: (t: RightPanelTab) => void }) {
  const tabs: { id: RightPanelTab; label: string }[] = [
    { id: "setup", label: "Data" },
    { id: "style", label: "Style" },
  ];
  return (
    <div role="tablist" aria-label="Property sections" className="flex shrink-0 border-b border-zinc-200 px-3">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          className={`relative mr-4 h-9 text-[13px] font-medium transition-colors ${
            value === t.id ? "text-zinc-900" : "text-zinc-500 hover:text-zinc-800"
          }`}
        >
          {t.label}
          {value === t.id && <span className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-indigo-600" />}
        </button>
      ))}
    </div>
  );
}
