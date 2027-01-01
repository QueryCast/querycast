import { useSavedInReport } from "../app/savedSources";
import { addSampleReport } from "../data/actions";
import { useDataStatus } from "../data/status";
import { useDocumentStore } from "../document/store";
import { useAsyncAction } from "../hooks/useAsyncAction";
import { useSavedInReportLoaded } from "../hooks/useSavedInReport";
import { AllConnectorsTile, ConnectorTile, moveBetweenTiles, SavedSourceTiles, TILE_GRID } from "./connectors/ConnectorTile";
import { CONNECTORS, featuredConnectors, FILE_PRIVACY_NOTE } from "./connectors/registry";
import { connectorEnv, openConnectorGallery, startConnector, useConnectorStore } from "./connectors/store";
import { PendingSource } from "./PendingSource";
import { Button } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

/** The empty report: a few featured connectors and the gallery of all of them. The whole window is also a file drop target. */
export function DropZone() {
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-4 p-4 sm:p-8">
      <AddDataCard />
      <SampleReportCard />
    </div>
  );
}

const SAVED_SHOWN = 4;

/** Also the page of a saved source that has no data yet, where nothing is saved to choose from. */
export function AddDataCard() {
  useSavedInReportLoaded();
  const reportId = useDocumentStore((s) => s.report.id);
  const saved = useSavedInReport((s) => (s.reportId === reportId ? s.available : undefined)) ?? [];
  // A first file or sheet that failed to load says why here (the report has no Data menu until it has data).
  const statuses = useDataStatus((s) => s.sources);
  const failed = Object.keys(statuses).filter((id) => statuses[id]!.state === "error");
  const featured = featuredConnectors(CONNECTORS, connectorEnv());
  return (
    <section aria-labelledby="add-data-heading" className="w-full max-w-2xl rounded-2xl border border-border bg-background px-5 py-6 shadow-sm sm:px-8 sm:py-8">
      <div className="mb-5 flex items-start gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary-subtle text-primary">
          <Icon name="database" size={20} />
        </div>
        <div className="min-w-0">
          <h2 id="add-data-heading" className="text-base font-semibold text-foreground">
            Add your data
          </h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">Connect a source, or drop a file anywhere on this page.</p>
        </div>
      </div>
      <div className={TILE_GRID} onKeyDown={moveBetweenTiles}>
        {featured.map((c) => (
          <ConnectorTile key={c.id} connector={c} reason={null} onStart={() => startConnector(c)} />
        ))}
        <AllConnectorsTile count={CONNECTORS.length} onClick={openConnectorGallery} />
      </div>
      {saved.length > 0 && (
        <div className="mt-5" onKeyDown={moveBetweenTiles}>
          <h3 className="mb-2 flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            Or use saved data
            {saved.length > SAVED_SHOWN && (
              <Button variant="ghost" size="sm-xs" onClick={openConnectorGallery} aria-haspopup="dialog">
                Show all {saved.length}
              </Button>
            )}
          </h3>
          <SavedSourceTiles sources={saved.slice(0, SAVED_SHOWN)} />
        </div>
      )}
      <p className="mt-4 flex items-center gap-1.5 text-xs text-subtle-foreground">
        <Icon name="lock" size={12} className="shrink-0" />
        {FILE_PRIVACY_NOTE} Files with a million rows are fine.
      </p>
      {failed.length > 0 && (
        <div className="mt-4 w-full text-left" role="alert">
          {failed.map((id) => (
            <PendingSource key={id} id={id} status={statuses[id]!} />
          ))}
        </div>
      )}
    </section>
  );
}

function SampleReportCard() {
  const { running, run } = useAsyncAction();
  const filesAdding = useConnectorStore((s) => s.filesAdding);
  return (
    <div className="flex w-full max-w-2xl flex-col gap-3 rounded-2xl border border-border bg-background px-5 py-4 sm:flex-row sm:items-center sm:px-8">
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold text-foreground">New to QueryCast?</h3>
        <p className="mt-0.5 text-muted-foreground">
          Open a finished report on a fictional shop’s orders and try its filters and drill-down. You can change anything.
        </p>
      </div>
      <Button size="lg" className="w-full shrink-0 whitespace-nowrap sm:w-auto" disabled={running || filesAdding} aria-busy={running || undefined} onClick={() => void run(addSampleReport)}>
        {running ? <Spinner size={13} className="shrink-0 text-indigo-600" /> : <Icon name="bar" size={14} className="shrink-0" />}
        {running ? "Opening sample…" : "Try a sample report"}
      </Button>
    </div>
  );
}
