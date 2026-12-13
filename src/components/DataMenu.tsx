import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { googleConnectOffered, libraryMode } from "../app/library";
import { failureNotice } from "../app/refreshFailure";
import { useBigQueryBindings } from "../app/bigqueryBindings";
import { usePostgresBindings } from "../app/postgresBindings";
import { useBoundSources } from "../app/sheetBindings";
import { useDataStatus } from "../data/status";
import { useDocumentStore } from "../document/store";
import { useAnchorGeometry } from "../hooks/useAnchorGeometry";
import { useUiStore } from "../ui/store";
import { openConnectorGallery } from "./connectors/store";
import { DataSourceItem } from "./DataSourceItem";
import { sourcePrompt } from "./datasource/boundSourceHooks";
import { PendingSource } from "./PendingSource";
import { Button } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);
export const DATA_SHORTCUT = isMac ? "⌘\\" : "Ctrl+\\";

const PANEL_WIDTH = 320;
const GAP = 4;
const MARGIN = 8;

/** Presses here belong to something the panel opened (a dialog, a nested popover or list): they do not close it. */
const OWNED_LAYERS = "[role=dialog],[data-popover],[role=listbox]";

type Attention = "busy" | "warning" | null;

function useDataAttention(): Attention {
  const sources = useDocumentStore((s) => s.report.dataSources);
  const statuses = useDataStatus((s) => s.sources);
  const bound = useBoundSources((s) => s.bound);
  const bqBindings = useBigQueryBindings((s) => s.bindings);
  const pgBindings = usePostgresBindings((s) => s.bindings);
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  const serverKeepsSheets = libraryMode() === "server" && googleConnectOffered();
  const all = Object.values(statuses);
  if (all.some((s) => s.state === "loading" || s.state === "rebuilding" || s.refreshingSheet)) return "busy";
  if (all.some((s) => s.state === "needs-file" || s.state === "error" || s.refreshSheetResult?.kind === "error")) return "warning";
  for (const ds of sources) {
    const binding = bound[ds.id];
    if (!shareViewOnly && binding?.failure && failureNotice(binding.failure, { ownConnection: binding.canRebind, owner: binding.owner }).lasting) {
      return "warning";
    }
    if (!shareViewOnly && (bqBindings[ds.id]?.failure || pgBindings[ds.id]?.failure)) {
      return "warning";
    }
    if (sourcePrompt(ds, { bound: Boolean(binding), shareViewOnly, status: statuses[ds.id], serverKeepsSheets })) return "warning";
  }
  return null;
}

export function DataMenu() {
  const sources = useDocumentStore((s) => s.report.dataSources);
  const open = useUiStore((s) => s.dataPanelOpen);
  const toggle = useUiStore((s) => s.toggleDataPanel);
  const attention = useDataAttention();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const status = attention === "busy" ? "Loading data" : attention === "warning" ? "A data source needs attention" : null;

  return (
    <>
      <button
        ref={setAnchor}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? "data-panel" : undefined}
        title={`Data sources (${DATA_SHORTCUT})`}
        data-data-menu=""
        onClick={toggle}
        className={`inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md border px-1.5 text-[13px] font-medium shadow-sm transition-colors sm:px-2 ${
          open ? "border-indigo-300 bg-indigo-50 text-indigo-700" : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
        }`}
      >
        <Icon name="database" size={14} className={open ? "text-indigo-600" : "text-zinc-500"} />
        {/* Phones show the icon only, so the toolbar keeps the preview switcher in view. */}
        <span className="sr-only sm:not-sr-only">Data</span>
        {sources.length > 1 && <span className="hidden rounded bg-zinc-100 px-1 text-[11px] tabular-nums text-zinc-500 sm:inline">{sources.length}</span>}
        {attention === "busy" && <Spinner size={11} className="text-indigo-600" />}
        {attention === "warning" && <span className="size-1.5 rounded-full bg-amber-500" aria-hidden="true" />}
        {status && <span className="sr-only">{status}</span>}
        <Icon name="chevronDown" size={14} className="hidden opacity-60 sm:block" />
      </button>
      {open && anchor && <DataPanel anchor={anchor} />}
    </>
  );
}

function DataPanel({ anchor }: { anchor: HTMLElement }) {
  const sources = useDocumentStore((s) => s.report.dataSources);
  const pending = useDataStatus((s) => s.sources);
  const close = useUiStore((s) => s.closeDataPanel);
  const editorOpen = useUiStore((s) => s.activeDataSourceId !== null);
  const ref = useRef<HTMLDivElement>(null);
  const pendingIds = Object.keys(pending).filter(
    (id) => (pending[id]!.state === "loading" || pending[id]!.state === "error") && !sources.some((d) => d.id === id),
  );

  // The field editor is a modal over everything: the panel makes way for it.
  useEffect(() => {
    if (editorOpen) close();
  }, [editorOpen, close]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current?.contains(t) || anchor.contains(t) || t.closest?.(OWNED_LAYERS)) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Esc in a dialog or a nested list closes that first; the panel stays.
      if ((e.target as HTMLElement | null)?.closest?.(OWNED_LAYERS) || document.querySelector("[role=dialog]")) return;
      close();
      anchor.focus({ preventScroll: true });
    };
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [anchor, close]);

  useLayoutEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);

  const { rect: r, viewportWidth, viewportHeight } = useAnchorGeometry(anchor)!;
  const width = Math.min(PANEL_WIDTH, viewportWidth - MARGIN * 2);
  const style: CSSProperties = {
    position: "fixed",
    top: r.bottom + GAP,
    left: Math.max(MARGIN, Math.min(r.left, viewportWidth - width - MARGIN)),
    width,
    maxHeight: Math.max(160, viewportHeight - r.bottom - GAP - MARGIN),
  };

  return createPortal(
    <section
      ref={ref}
      id="data-panel"
      tabIndex={-1}
      aria-label="Data sources"
      data-testid="data-panel"
      style={style}
      className="z-30 flex flex-col overflow-hidden rounded-lg border border-zinc-200 bg-white text-[13px] shadow-[0_12px_32px_-8px_rgba(24,24,27,0.25),0_2px_6px_-2px_rgba(24,24,27,0.08)] outline-none"
    >
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-zinc-100 pl-3 pr-2">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">Data sources</span>
        <Button variant="ghost" size="md-xs" onClick={openConnectorGallery} aria-haspopup="dialog">
          <Icon name="plus" size={14} className="shrink-0" /> Add data
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {sources.length === 0 && pendingIds.length === 0 && <p className="px-2 py-3 text-xs text-zinc-400">No data yet. Add data to get started.</p>}
        {sources.map((ds) => (
          <DataSourceItem key={ds.id} ds={ds} />
        ))}
        {pendingIds.map((id) => (
          <PendingSource key={id} id={id} status={pending[id]!} />
        ))}
      </div>
    </section>,
    document.body,
  );
}
