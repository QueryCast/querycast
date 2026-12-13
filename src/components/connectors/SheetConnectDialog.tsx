import { useEffect, useState, type FormEvent } from "react";
import { addPrivateSheet, addSheet, pickPrivateSheetFile, type PickedPrivateSheet } from "../../data/actions";
import { preloadGoogleClients, readGoogleConfig } from "../../data/googleDrive";
import { parseSheetUrl } from "../../data/sheets";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import { ModalShell } from "../datasource/ModalShell";
import { SheetTabFields } from "../SheetTabFields";
import { Button, IconButton } from "../ui/Button";
import { Icon } from "../ui/Icon";
import { Spinner } from "../ui/Spinner";

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Paste a shared sheet's link, or pick a private sheet from Google Drive and then one of its tabs. */
export function SheetConnectDialog({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string>();
  const [picked, setPicked] = useState<PickedPrivateSheet | null>(null);
  const [tabId, setTabId] = useState<number>();
  const [range, setRange] = useState("");
  const action = useAsyncAction<"submit" | "pick" | "addTab">();
  const adding = action.isRunning("submit");
  const picking = action.isRunning("pick");
  const addingTab = action.isRunning("addTab");
  const busy = action.running;

  const googleConfigured = readGoogleConfig() !== null;

  useEffect(() => {
    if (googleConfigured) preloadGoogleClients();
  }, [googleConfigured]);

  const resetPicked = () => {
    setPicked(null);
    setRange("");
    setError(undefined);
  };
  const close = () => {
    if (!busy) onClose();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    let sheet;
    try {
      sheet = parseSheetUrl(url);
    } catch (e) {
      setError(errorMessage(e));
      return;
    }
    setError(undefined);
    void action.run(
      async () => {
        const id = await addSheet(sheet);
        if (id) onClose();
        else setError("Could not load that Google Sheet. Check the link and sharing permissions.");
      },
      { key: "submit" },
    );
  };
  const pickPrivate = () => {
    setError(undefined);
    void action.run(
      async () => {
        try {
          const file = await pickPrivateSheetFile();
          if (!file) return;
          if (file.tabs.length > 1) {
            setPicked(file);
            setTabId(file.tabs[0]!.sheetId);
            setRange("");
            return;
          }
          const id = await addPrivateSheet(file, { tab: file.tabs[0]! });
          if (id) onClose();
          else setError("Could not load that Google Sheet.");
        } catch (e) {
          setError(errorMessage(e));
        }
      },
      { key: "pick" },
    );
  };
  const addPickedTab = (event: FormEvent) => {
    event.preventDefault();
    const tab = picked?.tabs.find((t) => t.sheetId === tabId);
    if (busy || !picked || !tab) return;
    setError(undefined);
    void action.run(
      async () => {
        try {
          const id = await addPrivateSheet(picked, { tab, range });
          if (id) onClose();
          else setError("Could not load that tab. Check the range and try again.");
        } catch (e) {
          setError(errorMessage(e));
        }
      },
      { key: "addTab" },
    );
  };

  const errorLine = error && (
    <p role="alert" className="text-xs text-destructive">
      {error}
    </p>
  );

  return (
    <ModalShell label="Add Google Sheet" className="max-w-md" onClose={close}>
      <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2">
          {picked ? (
            <IconButton label="Back" disabled={busy} onClick={resetPicked}>
              <Icon name="arrowLeft" size={14} />
            </IconButton>
          ) : (
            <Icon name="table" size={16} className="shrink-0 text-primary" />
          )}
          <h2 className="truncate text-sm font-semibold text-foreground">{picked ? "Choose a tab" : "Add Google Sheet"}</h2>
        </div>
        <IconButton label="Close Google Sheet dialog" disabled={busy} onClick={close}>
          <Icon name="x" size={16} />
        </IconButton>
      </div>
      {picked ? (
        <form onSubmit={addPickedTab} className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
            <div className="truncate text-xs text-muted-foreground" title={picked.name}>
              {picked.name}
            </div>
            <SheetTabFields
              idPrefix="add-sheet"
              tabs={picked.tabs}
              selected={tabId}
              onSelect={(id) => {
                setTabId(id);
                setError(undefined);
              }}
              range={range}
              onRangeChange={(value) => {
                setRange(value);
                setError(undefined);
              }}
              disabled={busy}
            />
            {errorLine}
          </div>
          <div className="flex justify-end gap-2 border-t border-border-subtle bg-canvas px-5 py-3">
            <Button type="button" size="lg" disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="lg" className="whitespace-nowrap" disabled={busy} aria-busy={addingTab || undefined}>
              {addingTab ? (
                <>
                  <Spinner size={12} className="shrink-0" /> Adding…
                </>
              ) : (
                "Add sheet"
              )}
            </Button>
          </div>
        </form>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <form onSubmit={submit} className="flex flex-col gap-2 px-5 py-4">
            <label htmlFor="sheet-url" className="text-xs font-medium text-secondary-foreground">
              Google Sheet link
            </label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                id="sheet-url"
                autoFocus
                disabled={busy}
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  setError(undefined);
                }}
                placeholder="https://docs.google.com/spreadsheets/d/…"
                className="h-8 min-w-0 flex-1 rounded-md border border-input px-2 text-[13px] outline-none focus:border-primary-border focus:ring-2 focus:ring-primary-soft disabled:bg-canvas disabled:text-subtle-foreground"
              />
              <Button type="submit" variant="primary" size="lg" className="whitespace-nowrap" disabled={url.trim() === "" || busy} aria-busy={adding || undefined}>
                {adding ? (
                  <>
                    <Spinner size={12} className="shrink-0" /> Adding…
                  </>
                ) : (
                  "Add sheet"
                )}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              The sheet must be shared as “Anyone with the link” or published to the web. Open the link’s tab to load that tab.
            </p>
            {errorLine}
          </form>
          {googleConfigured && (
            <div className="flex flex-col gap-2 border-t border-border-subtle px-5 py-4">
              <div className="text-xs font-medium text-secondary-foreground">Private Google Sheet</div>
              <p className="text-xs text-muted-foreground">
                Sign in with Google to pick a private sheet. QueryCast only requests access to the files you pick.
              </p>
              <Button type="button" size="lg" className="w-full whitespace-nowrap" disabled={busy} aria-busy={picking || undefined} onClick={pickPrivate}>
                {picking ? (
                  <>
                    <Spinner size={12} className="shrink-0 text-primary" /> Opening Google Drive…
                  </>
                ) : (
                  "Pick from Google Drive"
                )}
              </Button>
            </div>
          )}
        </div>
      )}
    </ModalShell>
  );
}
