import { addSampleReport, attachFile, refreshSheet, startSchemaSync } from "../data/actions";
import { SAMPLE_REPORT_HASH } from "../data/sampleReport";
import { useDataStatus } from "../data/status";
import { useDocumentStore } from "../document/store";
import { isLiveSource, type Report } from "../document/types";
import { startAutosave, type AutosaveHandle } from "../persistence/autosave";
import { importBundle, type BundleFile } from "../persistence/bundle";
import { openDatabase } from "../persistence/idb";
import { importReportWithImages, migrateReportImages } from "../persistence/reportImages";
import type { StoredReport } from "../persistence/repositories";
import { isViewMode, setViewModeHash } from "../persistence/viewLink";
import { filtersFromUrlPresets, presetParamsFromLocation } from "../query/urlPresets";
import { startInteractionSync } from "../ui/interaction";
import { useUiStore, type Mode } from "../ui/store";
import { toastOutcome } from "../ui/toasts";
import { preloadECharts } from "../widgets/charts/EChart";
import { parseSavedSourceRouteId, reportHasECharts, resolveBootReport, type InitialReportLoad } from "./earlyStart";
import { releaseImageUrlsExcept } from "./imageUrls";
import { createInFlightGuard } from "./inFlight";
import { applySentChange, showAiChanges } from "./aiChanges";
import { bindingStatusDeps, fileRepository, notifyReportClosed, readCachedFile, registerAutosaveFlush, registerTakenIn, reportRepository, reportSession, warmGoogleConnect } from "./library";
import { loadLiveBindingsFor, useLiveBindings } from "./liveBindings";
import { startReportSync } from "./reportSync";
import { startUrlPresetSync } from "./urlPresetSync";
import { startBoundPolling } from "./boundPolling";
import { isBoundSource, useBoundSources } from "./sheetBindings";

function activate(stored: StoredReport | null): void {
  reportSession.activate(stored);
  useBoundSources.getState().reset(stored?.bindings);
  loadLiveBindingsOf(stored);
}

function loadLiveBindingsOf(stored: StoredReport | null): void {
  if (!stored) {
    useLiveBindings.getState().reset();
    return;
  }
  const reportId = stored.id;
  const report = { id: reportId, dataSources: stored.report.dataSources };
  const stillOpen = () => reportSession.activeId() === reportId;
  loadLiveBindingsFor(bindingStatusDeps(), report, stillOpen);
}

const LINKED_SOURCE_HASH = /^#source=([^&#]+)$/;

function openLinkedSource(report: Report): void {
  const match = LINKED_SOURCE_HASH.exec(window.location.hash);
  if (!match) return;
  let id: string;
  try {
    id = decodeURIComponent(match[1]!);
  } catch {
    return;
  }
  try {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  } catch {
  }
  if (ui().mode === "edit" && report.dataSources.some((ds) => ds.id === id)) ui().openDataSource(id);
}

function openRequestedSample(report: Report): void {
  if (window.location.hash !== SAMPLE_REPORT_HASH) return;
  try {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  } catch {
  }
  if (ui().mode === "edit" && report.dataSources.length === 0) void addSampleReport();
}

const doc = useDocumentStore.getState;
const ui = useUiStore.getState;
const actionGuard = createInFlightGuard();
let booted = false;
let stopAutosave: AutosaveHandle | undefined;
let reportCounter = 0;

const AUTOSAVE_MS = 1000;

function autosave(): AutosaveHandle {
  const handle = startAutosave(useDocumentStore.subscribe, () => doc().report, AUTOSAVE_MS, {
    save: (report) => reportSession.save(report),
    onUnload: (report) => reportSession.flushOnUnload(report),
    // Offline is not an error to dismiss: the indicator says it and the change is kept on this device.
    // A conflict is the "Changed elsewhere" dialog, not a toast.
    onSaveError: (error) => ui().setAutosaveError(reportSession.status() === "offline" || reportSession.conflict() ? null : error),
    onSaveSuccess: () => ui().setAutosaveError(null),
  });
  registerAutosaveFlush(handle.flush);
  return handle;
}

// Sources can come and go with a save made elsewhere. What the browser keeps beside them is loaded again only then,
// since doing so also restarts their polling.
function followSources(remote: StoredReport, before: Report): void {
  const known = new Map(before.dataSources.map((ds) => [ds.id, ds]));
  const report = doc().report;
  const added = report.dataSources.filter((ds) => !known.has(ds.id));
  const gotData = report.dataSources.filter((ds) => ds.snapshot && known.has(ds.id) && !known.get(ds.id)!.snapshot);
  markSourcesReady({ dataSources: [...added, ...gotData] });
  if (added.length === 0 && report.dataSources.length === known.size) return;
  useBoundSources.getState().reset(remote.bindings);
  loadLiveBindingsOf({ ...remote, report });
}

async function syncReport(): Promise<boolean> {
  const changes = await reportSession.sync();
  if (changes) showAiChanges(changes);
  return changes !== null;
}

function applySent(reportId: string): void {
  void applySentChange(reportId).then(
    (message) => message && toastOutcome({ kind: "success", message }),
    (error: unknown) => toastOutcome({ kind: "error", message: `Could not apply it: ${error instanceof Error ? error.message : String(error)}` }),
  );
}

function replayUnsaved(): void {
  void reportSession.replay().then((result) => {
    if (!result) return;
    if (result.ok) ui().setAutosaveError(null);
    else if (result.reason !== "conflict" && (result.reason !== "error" || result.retryable === false)) ui().setAutosaveError(result.error);
  });
}

export function reloadChangedReport(): Promise<void> {
  return actionGuard.run("conflict", async () => {
    stopAutosave?.();
    const stored = await reportSession.reload();
    if (stored) {
      useBoundSources.getState().reset(stored.bindings);
      loadLiveBindingsOf(stored);
      doc().loadReport(stored.report);
      ui().setAutosaveError(null);
    } else {
      ui().setAutosaveError("Could not load the current version of this report.");
    }
    stopAutosave = autosave();
    if (stored) showOpenedReport(doc().report);
  });
}

/** Stops autosave, and saves an edit it still held, had handed over or had failed to save. */
async function finishSaving(): Promise<{ ok: true } | { ok: false; error: string }> {
  const unsaved = (stopAutosave?.hasUnsaved() ?? false) || reportSession.status() !== "saved";
  stopAutosave?.();
  if (!unsaved) return { ok: true };
  for (;;) {
    const report = doc().report;
    const saved = await reportSession.save(report);
    // Still editable meanwhile, with no autosave to notice.
    if (doc().report === report) return saved;
  }
}

/**
 * Stops if an unsaved edit can't be saved first, so the restore never drops one. Then opens the restored report as Reload does: the undo history starts again, and restoring the
 * version listed before the restore undoes it.
 */
export function restoreReportVersion(versionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  return actionGuard.run("restore-version", async () => {
    const saved = await finishSaving();
    const restored = saved.ok ? await reportSession.restore(versionId) : saved;
    if (restored.ok && "stored" in restored) {
      useBoundSources.getState().reset(restored.stored.bindings);
      loadLiveBindingsOf(restored.stored);
      doc().loadReport(restored.stored.report);
      ui().setAutosaveError(null);
    }
    stopAutosave = autosave();
    if (!restored.ok) return { ok: false, error: restored.error };
    showOpenedReport(doc().report);
    return { ok: true };
  });
}

export function settleConflict(prefer: "local" | "remote"): Promise<void> {
  return actionGuard.run("conflict", async () => {
    const saved = await reportSession.resolveConflict(prefer);
    ui().setAutosaveError(saved.ok || saved.reason === "conflict" || reportSession.status() === "offline" ? null : saved.error);
    if (!saved.ok && reportSession.conflict()) throw new Error(saved.error);
  });
}

export function saveChangedReportAsCopy(): Promise<void> {
  return actionGuard.run("conflict", async () => {
    stopAutosave?.();
    const copy = await reportSession.saveAsCopy(doc().report);
    if (copy.ok) {
      window.location.assign(`/r/${encodeURIComponent(copy.id)}${window.location.hash}`);
      return;
    }
    stopAutosave = autosave();
    ui().setAutosaveError(copy.error);
  });
}

/** A source has nothing to load, only data the server has or hasn't. */
export function markSourcesReady(report: Pick<Report, "dataSources">): void {
  const status = useDataStatus.getState();
  for (const ds of report.dataSources) {
    if (isLiveSource(ds) || ds.snapshot) status.setSource(ds.id, { state: "ready" });
    else status.setSource(ds.id, { state: "needs-file", needsAuth: ds.sheet?.private });
  }
}

async function rehydrate(report: Report) {
  const session = ++reportCounter;
  markSourcesReady(report);
  if (ui().shareViewOnly) return;
  for (const ds of report.dataSources) {
    // A copy or an import isn't kept up to date until someone who can edit it opens it.
    if (ds.sheet && !ds.sheet.private && !isBoundSource(ds.id)) void refreshSheet(ds.id, { interactive: false });
    if (isLiveSource(ds) || ds.sheet || ds.snapshot) continue;
    // Reports from before data snapshots only have the uploaded file.
    const file = await readCachedFile(report, ds.id);
    if (session !== reportCounter) return;
    if (file) await attachFile(doc().report.dataSources.find((source) => source.id === ds.id) ?? ds, file);
  }
}

function resetSources(report: Report) {
  const status = useDataStatus.getState();
  for (const id of Object.keys(status.sources)) {
    status.setSource(id, {
      state: "none",
      warning: undefined,
      error: undefined,
      refreshError: undefined,
      needsAuth: undefined,
      needsGrant: undefined,
      noAccess: undefined,
      snapshotError: undefined,
      bindError: undefined,
      refreshingFields: undefined,
      refreshFieldsResult: undefined,
      refreshingSheet: undefined,
      refreshSheetResult: undefined,
      snapshotting: undefined,
    });
  }
  for (const ds of report.dataSources) status.setSource(ds.id, { state: "none" });
}

function showOpenedReport(report: Report) {
  releaseImageUrlsExcept(reportSession.activeId() ?? report.id);
  resetSources(report);
  ui().setDraftLoading(false);
  void rehydrate(report);
  ui().setActivePage(null);
  ui().closeDataSource();
  ui().resetCanvasScroll();
}

export function openReport(report: Report, bundleFiles?: BundleFile[]): Promise<void> {
  return actionGuard.run("open-report", async () => {
    let stored: StoredReport | null = null;
    let failure: string | null = null;
    try {
      const deps = { reports: reportRepository, files: fileRepository };
      stored = bundleFiles ? await importBundle({ report, files: bundleFiles }, deps) : await importReportWithImages(report, deps);
    } catch (err) {
      failure = err instanceof Error && err.message ? err.message : "Could not add the report to the server.";
    }
    // One that fails stays on this device, and comes back when that report is opened again.
    await finishSaving();
    activate(stored);
    doc().loadReport(stored?.report ?? report);
    stopAutosave = autosave();
    ui().setAutosaveError(failure);
    showOpenedReport(doc().report);
    if (stored) window.history.replaceState(null, "", `/r/${encodeURIComponent(stored.id)}${window.location.hash}`);
  });
}

export function changeMode(mode: Mode): void {
  if (ui().shareViewOnly && mode !== "view") return;
  ui().setMode(mode);
  setViewModeHash(mode === "view");
}

export function bootApp(preloaded?: InitialReportLoad, opts: { shareViewOnly?: boolean } = {}): void {
  if (booted) return;
  booted = true;
  const shareViewOnly = Boolean(opts.shareViewOnly);
  // Read before anything rewrites the address: the query string and a query typed after `#view` (`#view?region=EMEA`).
  const presets = presetParamsFromLocation(window.location);
  const applyPresets = () => {
    if (presets.size > 0) ui().replaceFilters(filtersFromUrlPresets(doc().report, presets));
  };
  const session = ++reportCounter;
  const initialReport = doc().report;

  if (shareViewOnly) {
    ui().setShareViewOnly(true);
  } else {
    reportSession.subscribeStatus((status) => ui().setSaveStatus(status));
    reportSession.subscribeConflict((conflict) => ui().setSaveConflict(conflict));
    registerTakenIn(followSources);
    window.addEventListener("online", replayUnsaved);
    window.addEventListener("pagehide", () => {
      const id = reportSession.activeId();
      if (id) notifyReportClosed(id);
    });

    const syncMode = () => {
      ui().setMode(isViewMode() ? "view" : "edit");
    };
    syncMode();
    window.addEventListener("hashchange", syncMode);
    warmGoogleConnect();
  }
  startInteractionSync();
  startSchemaSync();
  startBoundPolling();
  // Keep the IndexedDB connection warm so `beforeunload`/`pagehide` buffer writes can open a transaction synchronously.
  if (!shareViewOnly) void openDatabase().catch(() => {});

  ui().setDraftLoading(true);
  void (async () => {
    try {
      if (shareViewOnly) {
        const stored = preloaded?.stored ?? null;
        activate(stored);
        if (stored) {
          doc().loadReport(stored.report);
          applyPresets();
        }
        startUrlPresetSync();
        const report = doc().report;
        resetSources(report);
        void rehydrate(report);
        if (reportHasECharts(report)) void preloadECharts();
        return;
      }
      const id = parseSavedSourceRouteId(window.location.pathname) ?? decodeURIComponent(window.location.pathname.slice(3));
      const { stored, hasUnsaved, error } = await resolveBootReport(id, preloaded, {
        getReport: (reportId) => reportRepository.get(reportId),
        migrateImages: (loaded) => migrateReportImages(loaded, { reports: reportRepository, files: fileRepository }),
        recover: (loaded) => reportSession.recover(loaded),
        recoverOffline: (reportId) => reportSession.recoverOffline(reportId),
      });
      if (error !== null) {
        ui().setAutosaveError(error instanceof Error && error.message ? error.message : "The server is unavailable.");
      }
      if (session !== reportCounter || doc().report !== initialReport) {
        if (!stopAutosave) {
          stopAutosave = autosave();
          if (doc().report !== initialReport) {
            const res = await reportSession.save(doc().report);
            ui().setAutosaveError(res.ok ? null : res.error);
          }
        }
        startUrlPresetSync();
        return;
      }
      activate(stored);
      if (stored) {
        doc().loadReport(stored.report);
        applyPresets();
      }
      startUrlPresetSync();
      stopAutosave = autosave();
      if (hasUnsaved) replayUnsaved();
      if (stored) applySent(stored.id);
      void startReportSync({ sync: syncReport }).now();
      const report = doc().report;
      resetSources(report);
      openLinkedSource(report);
      openRequestedSample(report);
      void rehydrate(report);
      if (reportHasECharts(report)) void preloadECharts();
      void reportSession.pruneFiles(() => doc().report).catch(() => undefined);
    } finally {
      ui().setDraftLoading(false);
    }
  })();
}
