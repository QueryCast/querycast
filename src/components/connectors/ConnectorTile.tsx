import { useId, useRef, type KeyboardEvent } from "react";
import { addSavedSource } from "../../data/actions";
import { useDocumentStore } from "../../document/store";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import type { SavedSourceView } from "../../persistence/savedSources";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Spinner } from "../ui/Spinner";
import { connectorOf, savedSourceIcon, type Connector, type ConnectorCategory } from "./registry";
import { useConnectorStore } from "./store";

const BADGE: Record<ConnectorCategory, string> = {
  files: "bg-primary-subtle text-primary",
  spreadsheets: "bg-emerald-50 text-emerald-600",
  databases: "bg-sky-50 text-sky-600",
  samples: "bg-amber-50 text-amber-600",
};

const TILE =
  "group flex min-h-16 w-full min-w-0 items-center gap-3 rounded-lg border bg-background px-3 py-2.5 text-left outline-none transition-colors focus-visible:border-primary-border focus-visible:ring-2 focus-visible:ring-primary-soft";

/** Tiles in a grid: columns that fill the row, one column on a phone. */
export const TILE_GRID = "grid grid-cols-1 gap-2 min-[480px]:grid-cols-2";

const LiveBadge = () => (
  <span className="shrink-0 rounded border border-border px-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Live</span>
);

/** One connector. Its accessible name is the connector's name; an unavailable one stays focusable and says why. */
export function ConnectorTile({ connector, reason, onStart }: { connector: Connector; reason: string | null; onStart: () => void }) {
  const adding = useConnectorStore((s) => connector.start.kind === "files" && s.filesAdding);
  const id = useId();
  const disabled = reason !== null || adding;
  return (
    <button
      type="button"
      aria-labelledby={`${id}-name`}
      aria-describedby={`${id}-description`}
      aria-disabled={disabled || undefined}
      aria-busy={adding || undefined}
      data-connector={connector.id}
      onClick={() => {
        if (!disabled) onStart();
      }}
      className={`${TILE} ${
        reason ? "cursor-default border-border-subtle bg-canvas" : "border-border shadow-xs hover:border-border-strong hover:bg-secondary-hover"
      }`}
    >
      <span className={`grid size-9 shrink-0 place-items-center rounded-md ${reason ? "bg-muted text-subtle-foreground" : BADGE[connector.category]}`}>
        {adding ? <Spinner size={16} /> : <Icon name={connector.icon} size={18} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span id={`${id}-name`} className={`truncate text-[13px] font-semibold ${reason ? "text-muted-foreground" : "text-foreground"}`}>{connector.name}</span>
          {connector.live && <LiveBadge />}
        </span>
        <span id={`${id}-description`} className="line-clamp-2 text-xs text-muted-foreground">
          {adding ? "Adding…" : (reason ?? connector.description)}
        </span>
      </span>
    </button>
  );
}

/** A workspace's saved data, to add to the open report as it is. */
export function SavedSourceTiles({ sources, onAdded }: { sources: readonly SavedSourceView[]; onAdded?: () => void }) {
  const inReport = useDocumentStore((s) => s.report.dataSources);
  const add = useAsyncAction<string>();
  const id = useId();
  const gridRef = useRef<HTMLDivElement>(null);
  const addThis = async (saved: SavedSourceView) => {
    await addSavedSource(saved.id);
    // Closed meanwhile, whatever is open now isn't this one's to close.
    if (gridRef.current) onAdded?.();
  };
  return (
    <>
      <div ref={gridRef} className={TILE_GRID}>
        {sources.map((saved) => {
          const connector = connectorOf(saved.kind);
          const used = inReport.some((ds) => ds.id === saved.dataSourceId);
          const adding = add.isRunning(saved.id);
          const details = [saved.rowCount !== undefined && `${saved.rowCount.toLocaleString()} rows`, saved.owner && `shared by ${saved.owner}`].filter(Boolean).join(" · ");
          return (
            <button
              key={saved.id}
              type="button"
              aria-labelledby={`${id}-${saved.id}-name`}
              aria-describedby={`${id}-${saved.id}-description`}
              aria-disabled={used || add.running || undefined}
              aria-busy={adding || undefined}
              data-connector={`saved:${saved.id}`}
              onClick={() => {
                if (!used && !add.running) void add.run(() => addThis(saved), { key: saved.id });
              }}
              className={`${TILE} ${used ? "cursor-default border-border-subtle bg-canvas" : "border-border shadow-xs hover:border-border-strong hover:bg-secondary-hover"}`}
            >
              <span className={`grid size-9 shrink-0 place-items-center rounded-md ${used ? "bg-muted text-subtle-foreground" : BADGE[connector.category]}`}>
                {adding ? <Spinner size={16} /> : <Icon name={savedSourceIcon(connector)} size={18} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span id={`${id}-${saved.id}-name`} className={`truncate text-[13px] font-semibold ${used ? "text-muted-foreground" : "text-foreground"}`}>
                    {saved.name}
                  </span>
                  {connector.live && <LiveBadge />}
                </span>
                <span id={`${id}-${saved.id}-description`} className="line-clamp-2 text-xs text-muted-foreground">
                  {adding ? "Adding…" : used ? "Already in this report" : saved.description || details || connector.name}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {add.outcome?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          {add.outcome.message}
        </Notice>
      )}
    </>
  );
}

/** The empty state's last tile: opens the gallery of every connector. */
export function AllConnectorsTile({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <button
      type="button"
      data-connector="all"
      aria-label="All connectors"
      aria-haspopup="dialog"
      onClick={onClick}
      className={`${TILE} border-dashed border-border-strong hover:border-primary-border hover:bg-primary-subtle/50`}
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground group-hover:text-primary">
        <Icon name="search" size={18} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold text-foreground">All connectors</span>
        <span className="block truncate text-xs text-muted-foreground">Browse and search all {count}</span>
      </span>
      <Icon name="arrowRight" size={14} className="shrink-0 text-subtle-foreground group-hover:text-primary" />
    </button>
  );
}

/**
 * Arrow keys move between the tiles of a grid by where they sit on screen, so they follow the layout at every width.
 * Put it on the grid's onKeyDown.
 */
export function moveBetweenTiles(e: KeyboardEvent<HTMLElement>) {
  const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  const current = e.target instanceof HTMLElement ? e.target.closest<HTMLElement>("[data-connector]") : null;
  if (!step || !current) return;
  const [dx, dy] = step as [number, number];
  const from = current.getBoundingClientRect();
  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const tile of e.currentTarget.querySelectorAll<HTMLElement>("[data-connector]")) {
    const r = tile.getBoundingClientRect();
    const along = dx * (r.left - from.left) + dy * (r.top - from.top);
    if (tile === current || along <= 1) continue;
    const across = Math.abs(dx ? r.top - from.top : r.left - from.left);
    const score = along + across * 4;
    if (score < bestScore) [best, bestScore] = [tile, score];
  }
  if (!best) return;
  e.preventDefault();
  best.focus();
}
