// Keeps the address bar query in sync with control values via replaceState (never adding history entries).
import { useDocumentStore } from "../document/store";
import { addressWithPresets, filtersFromUrlPresets, presetUrlNames, viewHashPresets } from "../query/urlPresets";
import { useUiStore } from "../ui/store";

const SYNC_DELAY_MS = 100;

let stop: (() => void) | null = null;

export function startUrlPresetSync(): () => void {
  if (stop) return stop;
  // Every URL name a control of the open report has had this session, so a renamed control's old key is dropped too.
  const managed = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const sync = () => {
    timer = undefined;
    const report = useDocumentStore.getState().report;
    for (const name of presetUrlNames(report)) managed.add(name);
    const { pathname, search, hash } = window.location;
    const next = addressWithPresets({ pathname, search, hash }, report, useUiStore.getState().filters, { managedKeys: managed });
    if (next === `${pathname}${search}${hash}`) return;
    try {
      window.history.replaceState(window.history.state, "", next);
    } catch {
    }
  };
  const schedule = () => {
    if (timer === undefined) timer = setTimeout(sync, SYNC_DELAY_MS);
  };

  sync();
  const unsubscribeUi = useUiStore.subscribe((s, prev) => {
    if (s.filters !== prev.filters) schedule();
  });
  const unsubscribeDoc = useDocumentStore.subscribe((s, prev) => {
    if (s.report !== prev.report) schedule();
  });
  // Typing `?region=…` after an open `#view` address changes only the hash (no reload): apply it over the current values.
  const onHashChange = () => {
    const typed = viewHashPresets(window.location.hash);
    if (typed.size > 0) {
      const ui = useUiStore.getState();
      ui.replaceFilters(filtersFromUrlPresets(useDocumentStore.getState().report, typed, { base: ui.filters }));
    }
    if (timer !== undefined) clearTimeout(timer);
    sync();
  };
  window.addEventListener("hashchange", onHashChange);
  stop = () => {
    unsubscribeUi();
    unsubscribeDoc();
    window.removeEventListener("hashchange", onHashChange);
    if (timer !== undefined) clearTimeout(timer);
    stop = null;
  };
  return stop;
}
