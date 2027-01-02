import { useRef, useState, type KeyboardEvent } from "react";
import { useSavedInReport } from "../../app/savedSources";
import { useDocumentStore } from "../../document/store";
import { useSavedInReportLoaded } from "../../hooks/useSavedInReport";
import type { SavedSourceView } from "../../persistence/savedSources";
import { ModalShell } from "../datasource/ModalShell";
import { IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { ConnectorTile, moveBetweenTiles, SavedSourceTiles, TILE_GRID } from "./ConnectorTile";
import { CATEGORIES, CONNECTORS, FILE_PRIVACY_NOTE, searchConnectors, type Connector, type ConnectorCategory } from "./registry";
import { closeConnectors, connectorEnv, startConnector } from "./store";

const NONE: readonly SavedSourceView[] = [];

/** "Add data": the workspace's saved data and every connector, searchable and grouped by category. The empty state and the Data menu both open it. */
export function ConnectorGallery() {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<ConnectorCategory | "all" | "saved">("all");
  useSavedInReportLoaded();
  const reportId = useDocumentStore((s) => s.report.id);
  const available = useSavedInReport((s) => (s.reportId === reportId ? s.available : NONE));
  const gridRef = useRef<HTMLDivElement>(null);
  const env = connectorEnv();
  const reasonOf = (c: Connector) => c.unavailable(env);
  // Connectors that can be added here come first; the rest stay listed with the reason they can't.
  const matches = searchConnectors(CONNECTORS, query).sort((a, b) => Number(reasonOf(a) !== null) - Number(reasonOf(b) !== null));
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const saved = available.filter((s) => words.every((word) => `${s.name} ${s.description ?? ""} saved data`.toLowerCase().includes(word)));
  const shownSaved = category === "all" || category === "saved" ? saved : NONE;
  const shown = category === "all" ? matches : matches.filter((c) => c.category === category);
  const groups = CATEGORIES.map((cat) => ({ ...cat, connectors: shown.filter((c) => c.category === cat.id) })).filter((g) => g.connectors.length > 0);
  const searching = query.trim() !== "";

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      gridRef.current?.querySelector<HTMLElement>("[data-connector]")?.focus();
    } else if (e.key === "Enter" && searching) {
      // The connector's dialog takes focus during this keydown; its key events must not reach that dialog.
      e.preventDefault();
      const grid = gridRef.current;
      if (!grid?.querySelector('[data-connector^="saved:"][aria-busy]')) grid?.querySelector<HTMLElement>("[data-connector]:not([aria-disabled])")?.click();
    }
  };

  const grid = (list: readonly Connector[]) => (
    <div className={TILE_GRID}>
      {list.map((c) => (
        <ConnectorTile key={c.id} connector={c} reason={reasonOf(c)} onStart={() => startConnector(c)} />
      ))}
    </div>
  );

  const rail = [
    { id: "all" as const, label: "All", count: matches.length + saved.length },
    ...(available.length > 0 ? [{ id: "saved" as const, label: "Saved data", count: saved.length }] : []),
    ...CATEGORIES.map((c) => ({ ...c, count: matches.filter((m) => m.category === c.id).length })),
  ];

  return (
    <ModalShell onClose={closeConnectors} label="Add data" className="max-w-3xl sm:h-[min(600px,100%)]">
      <div className="flex shrink-0 items-start justify-between gap-3 px-5 pt-4 pb-3">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold text-foreground">Add data</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{available.length > 0 ? "Use saved data, connect a source" : "Choose a source to connect"}, or drop a file anywhere on the page.</p>
        </div>
        <IconButton label="Close" onClick={closeConnectors}>
          <Icon name="x" size={16} />
        </IconButton>
      </div>
      <div className="shrink-0 border-b border-border-subtle px-5 pb-3">
        <label className="flex h-9 items-center gap-2 rounded-md border border-input bg-background px-2.5 text-subtle-foreground focus-within:border-primary-border focus-within:ring-2 focus-within:ring-primary-soft">
          <Icon name="search" size={15} className="shrink-0" />
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKey}
            placeholder={available.length > 0 ? "Search saved data and connectors" : `Search ${CONNECTORS.length} connectors`}
            aria-label="Search connectors"
            className="min-w-0 flex-1 bg-transparent text-[13px] text-foreground outline-none placeholder:text-subtle-foreground"
          />
        </label>
      </div>
      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav aria-label="Categories" className="flex shrink-0 gap-1 overflow-x-auto border-b border-border-subtle px-5 py-2 sm:w-44 sm:flex-col sm:overflow-visible sm:border-r sm:border-b-0 sm:px-2 sm:py-3">
          {rail.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={category === item.id}
              onClick={() => setCategory(item.id)}
              className={`flex shrink-0 items-center justify-between gap-3 rounded-md px-2.5 py-1.5 text-left text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-primary-soft ${
                category === item.id ? "bg-muted font-medium text-foreground" : "text-ghost-foreground hover:bg-muted/60 hover:text-foreground"
              }`}
            >
              {item.label}
              <span className="text-xs tabular-nums text-subtle-foreground">{item.count}</span>
            </button>
          ))}
        </nav>
        <div ref={gridRef} onKeyDown={moveBetweenTiles} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {shownSaved.length > 0 && (
            <section aria-label="Saved data" className="mb-5 last:mb-0">
              <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Saved data</h3>
              <SavedSourceTiles sources={shownSaved} onAdded={closeConnectors} />
            </section>
          )}
          {shown.length === 0 && shownSaved.length > 0 ? null : shown.length === 0 ? (
            <p className="py-10 text-center text-[13px] text-muted-foreground">
              {searching ? `Nothing matches “${query.trim()}”.` : "No connectors here."}
            </p>
          ) : searching || category !== "all" ? (
            grid(shown)
          ) : (
            groups.map((g) => (
              <section key={g.id} aria-label={g.label} className="mb-5 last:mb-0">
                <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">{g.label}</h3>
                {grid(g.connectors)}
              </section>
            ))
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-border-subtle bg-canvas px-5 py-2.5 text-xs text-muted-foreground">
        <Icon name="lock" size={13} className="shrink-0 text-subtle-foreground" />
        <span className="min-w-0">{FILE_PRIVACY_NOTE}</span>
      </div>
    </ModalShell>
  );
}
