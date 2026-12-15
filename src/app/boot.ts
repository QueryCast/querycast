import { addSampleReport, attachFile, ensureEngine, openSheet, readStoredSource, snapshotUnsnapshottedSources, startSchemaSync, warmRawTables } from "../data/actions";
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
import { queriesOnServer, sendsDraftQueries, useUiStore, type Mode } from "../ui/store";
import { preloadECharts } from "../widgets/charts/EChart";
import { reportHasECharts, resolveBootReport, type InitialReportLoad } from "./earlyStart";
import { releaseImageUrlsExcept } from "./imageUrls";
import { createInFlightGuard } from "./inFlight";
import { bindingStatusDeps, fileRepository, libraryMode, notifyReportClosed, registerAutosaveFlush, reportRepository, reportSession, warmGoogleConnect } from "./library";
import { loadBigQueryBindingsFor, useBigQueryBindings } from "./bigqueryBindings";
import { loadPostgresBindingsFor, usePostgresBindings } from "./postgresBindings";
import { startUrlPresetSync } from "./urlPresetSync";
import { startBoundPolling } from "./boundPolling";
import { useBoundSources } from "./sheetBindings";

function activate(stored: StoredReport | null): void {
  reportSession.activate(stored);
  useBoundSources.getState().reset(stored?.bindings);
  loadLiveBindingsOf(stored);
}

function loadLiveBindingsOf(stored: StoredReport | null): void {
  if (!stored || libraryMode() !== "server") {
    useBigQueryBindings.getState().reset();
    usePostgresBindings.getState().reset();
    return;
  }
  const reportId = stored.id;
  const report = { id: reportId, dataSources: stored.report.dataSources };
  const stillOpen = () => reportSession.activeId() === reportId;
  loadBigQueryBindingsFor(bindingStatusDeps(), report, stillOpen);
  loadPostgresBindingsFor(bindingStatusDeps(), report, stillOpen);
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

const SERVER_AUTOSAVE_MS = 1000;
const LOCAL_AUTOSAVE_MS = 500;

function autosave(): AutosaveHandle {
  const handle = startAutosave(useDocumentStore.subscribe, () => doc().report, libraryMode() === "server" ? SERVER_AUTOSAVE_MS : LOCAL_AUTOSAVE_MS, {
    save: (report) => {
      void snapshotUnsnapshottedSources();
      return reportSession.save(report);
    },
    onUnload: (report) => reportSession.flushOnUnload(report),
    // Offline is not an error to dismiss: the indicator says it and the change is kept on this device.
    // A conflict is the "Changed elsewhere" dialog, not a toast.
    onSaveError: (error) => ui().setAutosaveError(reportSession.status() === "offline" || reportSession.conflict() ? null : error),
    onSaveSuccess: () => ui().setAutosaveError(null),
  });
  registerAutosaveFlush(handle.flush);
  return handle;
}

function replayUnsaved(): void {
  void reportSession.replay().then((result) => {
    if (!result) return;
    if (result.ok) ui().setAutosaveError(null);
    else if (result.reason !== "error" && result.reason !== "conflict") ui().setAutosaveError(result.error);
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

/**
 * Saves first while an edit is unsaved (held by autosave, or handed over but failed), and stops if that save fails, so the
 * restore never drops one. Then opens the restored report as Reload does: the undo history starts again, and restoring the
 * version listed before the restore undoes it.
 */
export function restoreReportVersion(versionId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  return actionGuard.run("restore-version", async () => {
    const unsaved = (stopAutosave?.hasUnsaved() ?? false) || reportSession.status() !== "saved";
    stopAutosave?.();
    const saved = unsaved ? await reportSession.save(doc().report) : { ok: true as const };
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

/** Sources the server answers for have nothing to load, but a view link's local source with no data yet has no answers. */
export function markServerSourcesReady(report: Pick<Report, "dataSources">): void {
  const status = useDataStatus.getState();
  for (const ds of report.dataSources) {
    if (queriesOnServer(ds, ui())) status.setSource(ds.id, { state: isLiveSource(ds) || ds.snapshot ? "ready" : "needs-file" });
  }
}

async function rehydrate(report: Report) {
  const session = ++reportCounter;
  const status = useDataStatus.getState();
  markServerSourcesReady(report);
  for (const ds of report.dataSources) {
    if (queriesOnServer(ds, ui())) continue;
    const sheetWithoutSnapshot = libraryMode() === "server" && ds.sheet?.private && !ds.snapshot;
    // A view link gets no stored files: a public sheet comes straight from Google.
    const file = sheetWithoutSnapshot || !sendsDraftQueries(ui()) ? null : await readStoredSource(report, ds);
    if (session !== reportCounter) return;
    const current = doc().report.dataSources.find((source) => source.id === ds.id) ?? ds;
    if (current.kind === "sheets") void openSheet(current, file); // cached copy first, then a refresh; do not hold up other sources
    else if (file) await attachFile(current, file);
    else status.setSource(ds.id, { state: "needs-file" });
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
      const fallback = libraryMode() === "server" ? "Could not add the report to the server." : "Could not add the report to browser storage.";
      failure = err instanceof Error && err.message ? err.message : fallback;
    }
    stopAutosave?.();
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
  if (mode === "edit") warmRawTables();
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
    reportSession.subscribeConflict((conflict) => ui().setSaveConflict(conflict !== null));
    window.addEventListener("online", replayUnsaved);
    window.addEventListener("pagehide", () => {
      const id = reportSession.activeId();
      if (id) notifyReportClosed(id);
    });

    const syncMode = () => {
      const mode = isViewMode() ? "view" : "edit";
      ui().setMode(mode);
      if (mode === "edit") warmRawTables();
    };
    syncMode();
    window.addEventListener("hashchange", syncMode);
    warmGoogleConnect();
  }
  startInteractionSync();
  startSchemaSync();
  startBoundPolling();
  if (sendsDraftQueries(ui())) void ensureEngine().catch(() => {});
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
      const id = decodeURIComponent(window.location.pathname.slice(3));
      const { stored, hasUnsaved, error } = await resolveBootReport(id, preloaded, {
        getReport: (reportId) => reportRepository.get(reportId),
        migrateImages: (loaded) => migrateReportImages(loaded, { reports: reportRepository, files: fileRepository }),
        recover: (loaded) => reportSession.recover(loaded),
        recoverOffline: (reportId) => reportSession.recoverOffline(reportId),
      });
      if (error !== null) {
        const fallback = libraryMode() === "server" ? "The server is unavailable." : "Browser storage is unavailable.";
        ui().setAutosaveError(error instanceof Error && error.message ? error.message : fallback);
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
      const report = doc().report;
      resetSources(report);
      openLinkedSource(report);
      openRequestedSample(report);
      void rehydrate(report);
      if (reportHasECharts(report)) void preloadECharts();
      await reportSession.pruneFiles(() => doc().report).catch(() => undefined);
    } finally {
      ui().setDraftLoading(false);
    }
  })();
}
