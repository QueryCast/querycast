import { useState, type FormEvent } from "react";
import type { FailureNotice } from "../../app/refreshFailure";
import { useBoundSources } from "../../app/sheetBindings";
import { changeSheetTab, listSourceSheetTabs } from "../../data/actions";
import type { SheetTab } from "../../data/googleDrive";
import type { DataSource } from "../../document/types";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { SheetTabFields } from "../SheetTabFields";
import { Button } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Notice } from "../ui/Notice";
import { Spinner } from "../ui/Spinner";

function currentTabLabel(sheet: NonNullable<DataSource["sheet"]>): string {
  if (sheet.tabName) return sheet.tabName;
  return sheet.gid ? `Tab ${sheet.gid}` : "First tab";
}

// The source keeps its current tab until the new one has loaded.
export function SheetTabSection({ ds, disabled, failure, pickTab }: { ds: DataSource; disabled?: boolean; failure?: FailureNotice; pickTab?: boolean }) {
  const sheet = ds.sheet!;
  const binding = useBoundSources((s) => s.bound[ds.id]);
  const lockedByOther = Boolean(binding && !binding.canRebind);
  const tabFailure = failure?.area === "tab" ? failure : undefined;
  const ownerLabel = binding?.owner ? `${binding.owner}’s` : "another user’s";
  const [tabs, setTabs] = useState<SheetTab[] | null>(null);
  const [tabId, setTabId] = useState<number>();
  const [range, setRange] = useState("");
  const action = useAsyncAction<"list" | "apply">();
  const listing = action.isRunning("list");
  const applying = action.isRunning("apply");
  const busy = action.running;

  const startChange = () => {
    if (lockedByOther) return;
    void action.run(
      async () => {
        const listed = await listSourceSheetTabs(ds.id);
        if (listed.length === 0) throw new Error("This spreadsheet has no tabs with data.");
        const current = listed.find((tab) => String(tab.sheetId) === sheet.gid) ?? listed[0]!;
        setTabs(listed);
        setTabId(current.sheetId);
        setRange(sheet.range ?? "");
      },
      { key: "list" },
    );
  };

  const apply = (event: FormEvent) => {
    event.preventDefault();
    const tab = tabs?.find((t) => t.sheetId === tabId);
    if (busy || !tab) return;
    void action.run(
      async () => {
        const outcome = await changeSheetTab(ds.id, { tab, range });
        if (outcome && !outcome.ok) throw new Error(outcome.error);
        setTabs(null);
        return tab;
      },
      { key: "apply", successMessage: (loaded) => `Loaded “${loaded.title || "Untitled tab"}”` },
    );
  };

  const cancel = () => {
    if (busy) return;
    setTabs(null);
    action.clearOutcome();
  };

  return (
    <div className="border-b border-zinc-200 bg-zinc-50 px-3 py-3 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          <Icon name="table" size={14} className="shrink-0 text-zinc-500" />
          <span className="font-semibold text-zinc-700">Tab</span>
          {!tabs && (
            <span className="min-w-0 truncate text-zinc-600" data-testid="sheet-tab-current">
              {currentTabLabel(sheet)} · {sheet.range ? <span className="font-mono">{sheet.range}</span> : "whole tab"}
            </span>
          )}
        </div>
        {!tabs && (
          <div className="flex items-center gap-2">
            {action.outcome?.kind === "success" && (
              <span
                role="status"
                aria-live="polite"
                className="inline-flex max-w-56 items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700"
              >
                <Icon name="check" size={12} className="shrink-0" />
                <span className="truncate">{action.outcome.message}</span>
              </span>
            )}
            <Button
              className="shrink-0 whitespace-nowrap"
              onClick={startChange}
              disabled={busy || disabled || lockedByOther}
              aria-busy={listing || undefined}
              title={lockedByOther ? `Only ${binding?.owner ?? "the connection owner"} can change the sheet, tab or range.` : undefined}
            >
              {listing ? (
                <>
                  <Spinner size={12} className="shrink-0 text-indigo-600" /> Loading tabs…
                </>
              ) : (
                "Change tab"
              )}
            </Button>
          </div>
        )}
      </div>

      {tabFailure && !tabs && (
        <Notice
          tone="warning"
          className="mt-2"
          data-testid="refresh-failure"
          action={tabFailure.action === "pick-again" && <PickButton listing={listing} disabled={busy || Boolean(disabled)} onClick={startChange} label="Pick it again" />}
        >
          <span className="font-medium">{tabFailure.text}</span>
        </Notice>
      )}

      {pickTab && !tabs && (
        <Notice
          tone="warning"
          role="none"
          className="mt-2"
          data-testid="sheet-pick-tab"
          action={<PickButton listing={listing} disabled={busy || Boolean(disabled)} onClick={startChange} label="Pick the tab" />}
        >
          Pick the tab to keep this data up to date.
        </Notice>
      )}

      {lockedByOther && (
        <p className="mt-2 flex items-start gap-1.5 text-xs text-zinc-500" data-testid="sheet-rebind-locked">
          <Icon name="lock" size={12} className="mt-0.5 shrink-0 text-zinc-400" />
          <span>
            Using {ownerLabel} Google connection. Only {binding?.owner ?? "they"} can change the sheet, tab or range.
          </span>
        </p>
      )}

      {tabs && (
        <form onSubmit={apply} className="mt-3 flex max-w-xl flex-col gap-3">
          <SheetTabFields
            idPrefix={`sheet-tab-${ds.id}`}
            tabs={tabs}
            selected={tabId}
            onSelect={(id) => {
              setTabId(id);
              action.clearOutcome();
            }}
            range={range}
            onRangeChange={(value) => {
              setRange(value);
              action.clearOutcome();
            }}
            disabled={busy}
            hideTabLabel
          />
          <div className="flex justify-end gap-2">
            <Button type="button" disabled={busy} onClick={cancel}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" className="whitespace-nowrap" disabled={busy || disabled} aria-busy={applying || undefined}>
              {applying ? (
                <>
                  <Spinner size={12} className="shrink-0" /> Loading…
                </>
              ) : (
                "Load tab"
              )}
            </Button>
          </div>
        </form>
      )}

      {action.outcome?.kind === "error" && (
        <Notice tone="error" className="mt-2">
          {action.outcome.message}
        </Notice>
      )}
    </div>
  );
}

function PickButton({ listing, disabled, onClick, label }: { listing: boolean; disabled: boolean; onClick: () => void; label: string }) {
  return (
    <Button
      variant="primary"
      className="shrink-0 whitespace-nowrap"
      onClick={onClick}
      disabled={disabled}
      aria-busy={listing || undefined}
      title="Pick the tab and range; the server reads it from then on."
    >
      {listing ? (
        <>
          <Spinner size={12} className="shrink-0" /> Loading tabs…
        </>
      ) : (
        label
      )}
    </Button>
  );
}
