import { googleConnectOffered, libraryMode } from "../../app/library";
import { failureNotice, type FailureNotice } from "../../app/refreshFailure";
import { useBoundSources } from "../../app/sheetBindings";
import { reconnectBoundSheet } from "../../data/actions";
import { useDataStatus, type SourceStatus } from "../../data/status";
import { sheetDataCredentials } from "../../document/sheets";
import type { DataSource } from "../../document/types";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { useUiStore } from "../../ui/store";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Spinner } from "../ui/Spinner";

export function useBoundFailure(dsId: string | undefined): FailureNotice | undefined {
  const binding = useBoundSources((s) => (dsId ? s.bound[dsId] : undefined));
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  if (!binding?.failure || shareViewOnly) return undefined;
  return failureNotice(binding.failure, { ownConnection: binding.canRebind, owner: binding.owner });
}

// `pick-tab`: saved before sheets had tabs, so it has no tab id. `reconnect`: a copy, an import, or Google was
// disconnected. `null` also while it is being bound, and in a share view.
export type SourcePrompt = { kind: "pick-tab" } | { kind: "bind-failed"; error: string } | { kind: "reconnect" } | null;

export function useSourcePrompt(ds: DataSource): SourcePrompt {
  const bound = useBoundSources((s) => Boolean(s.bound[ds.id]));
  const shareViewOnly = useUiStore((s) => s.shareViewOnly);
  const status = useDataStatus((s) => s.sources[ds.id]);
  return sourcePrompt(ds, { bound, shareViewOnly, status, serverKeepsSheets: libraryMode() === "server" && googleConnectOffered() });
}

export function sourcePrompt(
  ds: DataSource,
  context: { bound: boolean; shareViewOnly: boolean; status: SourceStatus | undefined; serverKeepsSheets: boolean },
): SourcePrompt {
  const ownersSheet = ds.kind === "sheets" && ds.sheet?.private === true && sheetDataCredentials(ds.sheet) === "owner";
  if (!ownersSheet || context.bound || context.shareViewOnly || context.status?.snapshotting || !context.serverKeepsSheets) return null;
  if (ds.sheet!.gid === undefined) return { kind: "pick-tab" };
  if (context.status?.bindError) return { kind: "bind-failed", error: context.status.bindError };
  return { kind: "reconnect" };
}

export function useReconnect(dsId: string) {
  const action = useAsyncAction();
  const start = () =>
    void action.run(
      async () => {
        const outcome = await reconnectBoundSheet(dsId);
        if (outcome && !outcome.ok) throw new Error(outcome.error);
        return outcome;
      },
      {
        successMessage: (outcome) => (outcome ? "Reconnected" : null),
        formatError: (err) => (err instanceof Error ? err.message : "Couldn't reconnect this data source. Try again."),
      },
    );
  return { start, running: action.running, outcome: action.outcome };
}

export type Reconnect = ReturnType<typeof useReconnect>;

export function ReconnectButton({
  reconnect,
  disabled,
  retry,
  compact,
}: {
  reconnect: Reconnect;
  disabled?: boolean;
  retry?: boolean;
  compact?: boolean;
}) {
  const label = retry ? "Try again" : "Reconnect";
  return (
    <Button
      variant={compact ? "secondary" : "primary"}
      size={compact ? "sm-xs" : "md"}
      className={compact ? "shrink-0" : "shrink-0 whitespace-nowrap"}
      onClick={reconnect.start}
      disabled={reconnect.running || disabled}
      aria-busy={reconnect.running || undefined}
      title={retry ? "Ask the server again to keep this data source up to date." : "Connect your Google account so the server can keep this data source up to date."}
    >
      {reconnect.running ? (
        <>
          <Spinner size={compact ? 11 : 12} className={`shrink-0 ${compact ? "text-indigo-600" : ""}`} /> {retry ? "Trying again…" : "Reconnecting…"}
        </>
      ) : (
        <>
          {!compact && <Icon name={retry ? "refresh" : "link"} size={14} className="shrink-0" />} {label}
        </>
      )}
    </Button>
  );
}
