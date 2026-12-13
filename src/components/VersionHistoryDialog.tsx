import { useEffect, useEffectEvent, useState } from "react";
import { restoreReportVersion } from "../app/boot";
import { versionPreviewPath } from "../app/earlyStart";
import { formatExactTime, formatRelativeTime } from "../app/formatTime";
import { reportRepository } from "../app/library";
import { useAsyncAction } from "../hooks/useAsyncAction";
import type { ReportVersionList } from "../persistence/repositories";
import { ModalShell } from "./datasource/ModalShell";
import { Button, IconButton, buttonVariants } from "./ui/Button";
import { Icon } from "./ui/Icon";
import { Spinner } from "./ui/Spinner";

type HistoryAction = "load" | `restore:${string}`;

export function VersionHistoryDialog({
  reportId,
  onRestored,
  onClose,
}: {
  reportId: string;
  onRestored: (message: string) => void;
  onClose: () => void;
}) {
  const [list, setList] = useState<ReportVersionList | null>(null);
  const action = useAsyncAction<HistoryAction>();

  const load = () =>
    action.run(
      async () => {
        setList(await reportRepository.listVersions!(reportId));
      },
      { key: "load", formatError: (err) => `Could not load versions: ${err instanceof Error ? err.message : String(err)}` },
    );
  const loadOnOpen = useEffectEvent(load);
  useEffect(() => {
    void loadOnOpen();
  }, [reportId]);

  const restore = (versionId: string, createdAt: string) =>
    void action.run(
      async () => {
        const result = await restoreReportVersion(versionId);
        if (!result.ok) throw new Error(result.error);
        onRestored(`Restored the version from ${formatExactTime(createdAt)}`);
        onClose();
      },
      { key: `restore:${versionId}`, formatError: (err) => `Could not restore: ${err instanceof Error ? err.message : String(err)}` },
    );

  const loading = action.isRunning("load");
  const restoring = action.running && !loading;

  return (
    <ModalShell label="Version history" className="max-w-lg" onClose={restoring ? () => undefined : onClose}>
      <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-zinc-900">Version history</h2>
          <p className="mt-1 text-xs text-zinc-500">
            Saved every 10 minutes while the report is edited, and when an editor closes it. Restoring a version saves it as
            the newest one, so you can restore the version before it to undo.
          </p>
        </div>
        <IconButton label="Close version history" className="shrink-0" disabled={restoring} onClick={onClose}>
          <Icon name="x" size={14} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {list === null && loading && (
          <div className="flex items-center gap-2 px-5 py-6 text-[13px] text-zinc-500" role="status">
            <Spinner size={12} className="shrink-0" /> Loading versions…
          </div>
        )}
        {list !== null && list.versions.length === 0 && (
          <p className="px-5 py-6 text-[13px] text-zinc-500">No versions yet. The first one is saved after the report is edited.</p>
        )}
        {list !== null && list.versions.length > 0 && (
          <ul className="divide-y divide-zinc-100">
            {!list.versions.some((version) => version.rev === list.currentRev) && (
              <li className="px-5 py-2.5">
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-medium text-zinc-900">Latest changes</span>
                  <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">Current</span>
                </div>
                <div className="text-xs text-zinc-500">Kept as a version before any restore</div>
              </li>
            )}
            {list.versions.map((version) => {
              const current = version.rev === list.currentRev;
              const busy = action.isRunning(`restore:${version.id}`);
              const details = [version.by, version.kind === "restore" ? "Restored an earlier version" : null].filter(Boolean).join(" · ");
              return (
                <li key={version.id} className="flex items-center gap-3 px-5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[13px] font-medium text-zinc-900" title={formatExactTime(version.createdAt)}>
                        {formatExactTime(version.createdAt)}
                      </span>
                      {current && <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">Current</span>}
                    </div>
                    <div className="truncate text-xs text-zinc-500">
                      {formatRelativeTime(version.createdAt)}
                      {details && ` · ${details}`}
                    </div>
                  </div>
                  {!current && (
                    <div className="flex shrink-0 items-center gap-1">
                      <a
                        href={versionPreviewPath(reportId, version.id)}
                        target="_blank"
                        rel="noopener"
                        className={buttonVariants({ variant: "ghost" })}
                        title="Open this version read-only in a new tab"
                      >
                        Preview
                      </a>
                      <Button disabled={action.running} aria-busy={busy || undefined} onClick={() => restore(version.id, version.createdAt)}>
                        {busy ? (
                          <>
                            <Spinner size={12} className="shrink-0" /> Restoring…
                          </>
                        ) : (
                          "Restore"
                        )}
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {action.outcome?.kind === "error" && (
        <div role="alert" className="flex items-start gap-2 border-t border-red-200 bg-red-50 px-5 py-3 text-[13px] text-red-800">
          <Icon name="warning" size={16} className="mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1 break-words">{action.outcome.message}</div>
          {list === null && (
            <Button variant="secondary" size="sm-xs" className="shrink-0" onClick={() => void load()}>
              Retry
            </Button>
          )}
        </div>
      )}
    </ModalShell>
  );
}
