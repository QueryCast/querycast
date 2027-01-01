import { useState } from "react";
import { createSavedSource, deleteSavedSource, listSavedSources, renameSavedSource, savedSourcePath, shareSavedSource } from "../app/savedSources";
import { useAsyncAction } from "../hooks/useAsyncAction";
import type { SavedSourceView } from "../persistence/savedSources";
import { connectorOf, savedSourceIcon } from "./connectors/registry";
import { FeedbackBanner, InlineRenameRow, LibraryShell, RowMenu, type Feedback, type RowAction } from "./LibraryPage";
import { Button } from "./ui/Button";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

const reportsUsing = (count: number) => (count === 0 ? "Not used yet" : `Used in ${count} ${count === 1 ? "report" : "reports"}`);

/** The workspace's data: each kept once, for every report that uses it. */
export function DataPage({ initial, showSignOut }: { initial: SavedSourceView[]; showSignOut: boolean }) {
  const [sources, setSources] = useState(initial);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<{ kind: "delete" | "unshare"; source: SavedSourceView } | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const create = useAsyncAction();
  const row = useAsyncAction<string>();

  const add = () => {
    setFeedback(null);
    void create.run(async () => {
      try {
        window.location.assign(savedSourcePath(await createSavedSource()));
      } catch (error) {
        setFeedback({ kind: "error", message: error instanceof Error ? error.message : "Could not add data. Try again." });
      }
    });
  };

  const change = (source: SavedSourceView, run: () => Promise<void>, done: string) => {
    setFeedback(null);
    void row.run(
      async () => {
        try {
          await run();
          setSources(await listSavedSources());
          setRenamingId(null);
          setFeedback({ kind: "success", message: done });
        } catch (error) {
          setFeedback({ kind: "error", message: error instanceof Error ? error.message : "That didn’t work. Try again." });
        }
        setConfirming(null);
      },
      { key: source.id },
    );
  };
  const unshare = (source: SavedSourceView) => change(source, () => shareSavedSource(source.id, false), `Only you can use “${source.name}” now`);

  const actionsFor = (source: SavedSourceView): RowAction[] => [
    { label: "Rename", icon: "edit", onSelect: () => setRenamingId(source.id) },
    ...(source.mine && source.access === "private"
      ? [{ label: "Share with workspace", icon: "link" as const, onSelect: () => change(source, () => shareSavedSource(source.id, true), `Everyone in the workspace can use “${source.name}” now`) }]
      : []),
    ...(source.mine && source.access === "shared"
      ? [{ label: "Stop sharing", icon: "lock" as const, onSelect: () => (source.reports.length > 0 ? setConfirming({ kind: "unshare", source }) : unshare(source)) }]
      : []),
    ...(source.mine ? [{ label: "Delete", icon: "trash" as const, danger: true, onSelect: () => setConfirming({ kind: "delete", source }) }] : []),
  ];

  const addButton = (
    <Button variant="primary" size="xl" className="shrink-0 whitespace-nowrap" onClick={add} disabled={create.running} aria-busy={create.running || undefined}>
      {create.running ? <Spinner size={14} className="shrink-0" /> : <Icon name="plus" size={14} className="shrink-0" />}
      {create.running ? "Opening…" : "Add data"}
    </Button>
  );

  return (
    <LibraryShell showSignOut={showSignOut} section="data">
      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-6 sm:py-12">
        <div className="mb-6 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold tracking-tight text-zinc-900 text-balance">Data</h1>
            <p className="mt-1 text-sm text-zinc-500 text-pretty">Use it in any report. Update it once and every report shows the new data.</p>
          </div>
          {sources.length > 0 && addButton}
        </div>

        {feedback && <FeedbackBanner feedback={feedback} onDismiss={() => setFeedback(null)} />}

        {sources.length === 0 ? (
          <section className="rounded-2xl border border-zinc-200 bg-white px-6 py-12 text-center shadow-xs sm:py-16">
            <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
              <Icon name="database" size={24} />
            </div>
            <h2 className="text-base font-semibold text-zinc-900 text-balance">Add your first data</h2>
            <p className="mx-auto mt-1 max-w-sm text-sm text-zinc-500 text-pretty">
              Add a file, a Google Sheet or a database table here, or in a report. Either way it is saved here, ready for your next report.
            </p>
            <div className="mt-6 flex justify-center">{addButton}</div>
          </section>
        ) : (
          <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xs">
            <ul className="divide-y divide-zinc-100" aria-label="Saved data">
              {sources.map((source) =>
                renamingId === source.id ? (
                  <InlineRenameRow
                    key={source.id}
                    name={source.name}
                    label="Data source name"
                    busy={row.isRunning(source.id)}
                    onCancel={() => setRenamingId(null)}
                    onCommit={(name) => change(source, () => renameSavedSource(source.id, name), `Renamed to “${name}”`)}
                  />
                ) : (
                  <SavedSourceRow key={source.id} source={source} busy={row.isRunning(source.id)} actions={actionsFor(source)} />
                ),
              )}
            </ul>
          </div>
        )}
      </main>

      {confirming?.kind === "delete" && (
        <ConfirmDialog
          title="Delete data"
          confirmLabel="Delete"
          busyLabel="Deleting…"
          busy={row.running}
          onConfirm={() => change(confirming.source, () => deleteSavedSource(confirming.source.id), `Deleted “${confirming.source.name}”`)}
          onCancel={() => setConfirming(null)}
        >
          <p>
            <span className="font-medium text-zinc-900">{confirming.source.name}</span> will be deleted. This can’t be undone.
          </p>
          <LosingData reports={confirming.source.reports} />
        </ConfirmDialog>
      )}
      {confirming?.kind === "unshare" && (
        <StopSharingDialog name={confirming.source.name} busy={row.running} onConfirm={() => unshare(confirming.source)} onCancel={() => setConfirming(null)} />
      )}
    </LibraryShell>
  );
}

export function StopSharingDialog({ name, busy, onConfirm, onCancel }: { name: string; busy: boolean; onConfirm: () => void; onCancel: () => void }) {
  return (
    <ConfirmDialog title="Stop sharing" confirmLabel="Stop sharing" busyLabel="Stopping…" busy={busy} onConfirm={onConfirm} onCancel={onCancel}>
      Only you will be able to use <span className="font-medium text-zinc-900">{name}</span>. Reports other people added it to will lose their data until you share it again.
    </ConfirmDialog>
  );
}

const LISTED = 6;

function LosingData({ reports }: { reports: SavedSourceView["reports"] }) {
  if (reports.length === 0) return null;
  return (
    <>
      <p className="mt-2">{reports.length === 1 ? "This report uses it and will lose its data:" : `These ${reports.length} reports use it and will lose their data:`}</p>
      <ul className="mt-1 list-disc pl-5 font-medium text-zinc-900">
        {reports.slice(0, LISTED).map((report) => (
          <li key={report.id} className="break-words">
            {report.name}
          </li>
        ))}
        {reports.length > LISTED && <li>{reports.length - LISTED} more</li>}
      </ul>
    </>
  );
}

const ACCESS_LABELS: Record<SavedSourceView["access"], string | null> = { everyone: null, shared: "Shared with workspace", private: "Only you" };

function SavedSourceRow({ source, busy, actions }: { source: SavedSourceView; busy: boolean; actions: RowAction[] }) {
  const connector = connectorOf(source.kind);
  const access = source.owner ? `Shared by ${source.owner}` : ACCESS_LABELS[source.access];
  const details = [connector.live ? connector.name : source.fileName, source.rowCount !== undefined && `${source.rowCount.toLocaleString()} rows`, reportsUsing(source.reports.length)];
  return (
    <li className="flex items-center gap-2 transition-colors duration-200 hover:bg-zinc-50 motion-reduce:transition-none">
      <a
        href={savedSourcePath(source.id)}
        className="group flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500"
      >
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-zinc-100 text-zinc-500 transition-colors duration-200 group-hover:bg-indigo-50 group-hover:text-indigo-600 motion-reduce:transition-none">
          <Icon name={savedSourceIcon(connector)} size={16} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium text-zinc-900 transition-colors duration-200 group-hover:text-indigo-600 motion-reduce:transition-none">{source.name}</span>
            {access && (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-zinc-200 px-1.5 text-[11px] leading-[18px] text-zinc-500">
                {source.access === "private" && <Icon name="lock" size={10} className="shrink-0" />}
                {access}
              </span>
            )}
          </span>
          {source.description && <span className="truncate text-xs text-zinc-600">{source.description}</span>}
          <span className="truncate text-xs text-zinc-500">{details.filter(Boolean).join(" · ")}</span>
        </span>
      </a>
      <div className="shrink-0 pr-3">
        <RowMenu name={source.name} busy={busy} actions={actions} />
      </div>
    </li>
  );
}
