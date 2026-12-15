import { useDocumentStore } from "../document/store";
import { newId } from "../document/ids";
import { isAggregatedField, isCalculatedField } from "../query/formula";
import { bigQueryTablePath, liveQuerySchemaSignature } from "../query/liveProtocol";
import { useQueryStore } from "../query/store";
import { initInteractionState } from "../ui/interaction";
import { queriesOnServer, useUiStore } from "../ui/store";
import { chooseWorkbookSheet } from "../ui/workbookSheetPrompt";
import { isLiveSource, type DataSource, type Report } from "../document/types";
import { mergeBigQueryFields, type ParsedBigQueryRef } from "./bigquery";
import { clearLiveQueryCache, invalidateLiveSource } from "./liveQuery";
import {
  bindBigQueryTable,
  deleteBigQueryBinding,
  refreshBigQueryBinding,
  updateBigQueryBinding,
  useBigQueryBindings,
  type SkippedColumn,
  type UpdateBigQueryPatch,
} from "../app/bigqueryBindings";
import {
  bindPostgresTable,
  deletePostgresBinding,
  refreshPostgresBinding,
  updatePostgresFreshness,
  usePostgresBindings,
  type PostgresRelation,
} from "../app/postgresBindings";
import {
  cacheFile,
  flushAutosave,
  googleConnectFlow,
  googleConnectOffered,
  googleConnectionDeps,
  libraryMode,
  postgresOffered,
  reportSession as librarySession,
} from "../app/library";
import { BIGQUERY_READONLY_SCOPE, connectGoogle, loadGoogleConnection, pickerAccessToken } from "../app/googleConnection";
import type { BoundSourceFailure } from "../persistence/boundSources";
import {
  bindSheetSource,
  canRebindSource,
  isBoundSource,
  refreshBoundSheet,
  setBindingFreshness,
  unbindSheetSource,
  useBoundSources,
  type RefreshNowResult,
  type ServerSnapshot,
} from "../app/sheetBindings";
import { createInFlightGuard } from "../app/inFlight";
import { attachCsv, loadCsv, rawEpoch, rebuildTypedTable, inferRawFields, sampleRawColumn, typedTableInfo } from "./csv";
import { exec, getDb, query } from "./duckdb";
import { fetchColumnSample, fetchDetectedFields } from "./sourceQueries";
import { fileFormatOf } from "./fileFormats";
import { asUserFile, isSnapshotFile } from "./snapshots";
import { uploadFile } from "./uploadFile";
import {
  fetchPrivateSheetWithAuth,
  getCachedGoogleToken,
  GoogleAuthError,
  listPrivateSheetTabs,
  pickPrivateSheet,
  preloadGoogleClients,
  type GoogleDriveDeps,
  type SheetTab,
} from "./googleDrive";
import { normalizeA1Range } from "./sheetValues";
import { isBrokenReason, type RefreshReason } from "./refreshRules";
import { fetchSheetCsv, SheetError, type SheetRef } from "./sheets";
import { countChangedFields, fieldDefaultsForTypeOption, mergeInferredFields, schemaSignature } from "./infer";
import { typeOptionOf, typeOptionPatch, type FieldTypeOption } from "../document/fieldSemantics";
import { sampleFile } from "./sample";
import { layOutSampleReport, SAMPLE_REPORT_NAME, sampleOrdersFile } from "./sampleReport";
import { useDataStatus, type SourceStatus } from "./status";

type SourceRefreshResult = NonNullable<SourceStatus["refreshSheetResult"]>;
import { quoteIdent, rawTableFor } from "./tables";
import type { Field } from "../document/types";

const status = () => useDataStatus.getState();
const doc = () => useDocumentStore.getState();

let enginePromise: Promise<void> | null = null;

export function ensureEngine(): Promise<void> {
  enginePromise ??= (async () => {
    status().setEngine("booting");
    try {
      await getDb();
      status().setEngine("ready");
    } catch (e) {
      enginePromise = null;
      status().setEngine("error", e instanceof Error ? e.message : String(e));
      throw e;
    }
  })();
  return enginePromise;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const built = new Map<string, string>();
let queue: Promise<void> = Promise.resolve();
let reportSession = 0;
function markBuilt(ds: Pick<DataSource, "id" | "fields">) {
  built.set(ds.id, schemaSignature(ds.fields));
}

/** The server reads files and sheets into data snapshots. */
const readByServer = (): boolean => libraryMode() === "server";
const serverReadsSheet = (sheet: SheetRef | undefined): sheet is SheetRef => readByServer() && sheet !== undefined && !sheet.private;

const refreshFieldsGuard = createInFlightGuard();
const refreshSheetGuard = createInFlightGuard();
const attachFileGuard = createInFlightGuard();
const sampleGuard = createInFlightGuard();
const refreshFeedbackTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleFeedbackClear(key: string, clear: () => void, ms = 4000): void {
  const prev = refreshFeedbackTimers.get(key);
  if (prev !== undefined) clearTimeout(prev);
  refreshFeedbackTimers.set(
    key,
    setTimeout(() => {
      refreshFeedbackTimers.delete(key);
      clear();
    }, ms),
  );
}

/** A workbook with several sheets asks which one to read first; cancelling adds nothing. */
export async function addFile(picked: File, opts: { openEditor?: boolean } = {}): Promise<string | undefined> {
  const file = asUserFile(picked);
  if (fileFormatOf(file).id !== "excel") return addFileSource(file.name, async () => file, {}, opts);
  const { listWorkbookSheets } = await import("./xlsx");
  // A workbook that cannot be read fails while loading instead, where the error shows like any other file's.
  const sheets = await listWorkbookSheets(file).catch(() => []);
  if (sheets.length < 2) return addFileSource(file.name, async () => file, {}, opts);
  const sheet = await chooseWorkbookSheet(file.name, sheets);
  if (sheet === null) return undefined;
  const name = `${file.name.replace(/\.[^.]+$/, "")} (${sheet})`;
  return addFileSource(file.name, async () => file, { name, workbookSheet: sheet }, opts);
}

export function addSampleData(rows: number): Promise<string | undefined> {
  return sampleGuard.run("sample", () =>
    addFileSource(
      "sample-sales.csv",
      async () => {
        // Yield one tick so loading UI paints before synchronous CSV generation for large row counts.
        await new Promise((resolve) => setTimeout(resolve, 0));
        return sampleFile(rows);
      },
      {},
      { openEditor: false },
    ),
  );
}

export function addSampleReport(): Promise<string | undefined> {
  return sampleGuard.run("sample", () =>
    addFileSource(SAMPLE_REPORT_NAME, sampleOrdersFile, { name: "Sample orders" }, { openEditor: false, layOut: layOutSampleReport }).then((id) => {
      if (!id) return id;
      // Its controls start from their defaults, as they do when the report is opened again.
      initInteractionState();
      const page = doc().report.pages.find((p) => p.widgets.some((w) => "dataSourceId" in w && w.dataSourceId === id));
      if (page) useUiStore.getState().setActivePage(page.id);
      return id;
    }),
  );
}

const SHEET_LABEL = "Google Sheet";
const sheetFile = (csv: string) => new File([csv], "sheet.csv", { type: "text/csv" });

export function addSheet(
  sheet: SheetRef,
  opts: { name?: string; openEditor?: boolean; fetchImpl?: typeof fetch; accessToken?: string } = {},
): Promise<string | undefined> {
  const label = opts.name?.trim() || SHEET_LABEL;
  const identity = { name: label, kind: "sheets", fileName: label, sheet } as const;
  if (serverReadsSheet(sheet)) return addSource(label, (id) => newPublicSheet(id, identity), opts);
  return addFileSource(
    label,
    async () => sheetFile(await fetchSheetCsv(sheet, { fetchImpl: opts.fetchImpl, accessToken: opts.accessToken })),
    identity,
    opts,
  );
}

const publicTarget = (sheet: SheetRef) => ({
  public: true as const,
  fileId: sheet.id,
  ...(sheet.gid !== undefined && { sheetId: Number(sheet.gid) }),
  ...(sheet.range && { range: sheet.range }),
});

async function newPublicSheet(id: string, identity: SourceIdentity & { sheet: SheetRef }): Promise<DataSource> {
  const reportId = await savedReportId("Could not save the report before adding data.");
  const bound = await bindSheetSource(googleConnectionDeps(), reportId, id, publicTarget(identity.sheet));
  if (!bound.ok) throw new Error(bound.error);
  if (!bound.snapshot) {
    void unbindSheetSource(googleConnectionDeps(), reportId, id).catch(() => undefined);
    throw new Error(bound.refreshError ?? "The server couldn't read this sheet. Try again.");
  }
  const { hash, rowCount, asOf } = bound.snapshot;
  const source: DataSource = { id, name: SHEET_LABEL, kind: "sheets", fileName: SHEET_LABEL, ...identity, rowCount, fields: [], snapshot: { hash, rowCount, createdAt: asOf } };
  const fields = await fetchDetectedFields(source);
  useBoundSources.getState().mark(id, true, { freshnessSeconds: bound.freshnessSeconds, public: true });
  return { ...source, fields };
}

/** Has the server read a sheet it doesn't keep yet: one in a copied or imported report, or that it has let go. */
async function bindPublicSheet(reportId: string, dsId: string, sheet: SheetRef): Promise<RefreshNowResult> {
  const stillOpen = sameReport();
  const bound = await bindSheetSource(googleConnectionDeps(), reportId, dsId, publicTarget(sheet));
  if (!bound.ok) return bound;
  const { snapshot, freshnessSeconds, refreshError, refreshReason } = bound;
  if (stillOpen()) {
    const failure: BoundSourceFailure | undefined = refreshError ? { kind: "temporary", failedAt: new Date().toISOString(), retryAfter: null, ...(refreshReason && { reason: refreshReason }) } : undefined;
    useBoundSources.getState().mark(dsId, true, { freshnessSeconds, public: true, failure });
  }
  return snapshot && !refreshError ? { ok: true, outcome: "updated", snapshot } : { ok: false, error: refreshError ?? "The server couldn't read this sheet. Try again." };
}

export type PickedPrivateSheet = { id: string; name: string; tabs: SheetTab[] };

export async function pickPrivateSheetFile(opts: { google?: GoogleDriveDeps } = {}): Promise<PickedPrivateSheet | undefined> {
  let picked;
  try {
    picked = await pickPrivateSheet(opts.google);
  } catch (e) {
    if (e instanceof GoogleAuthError && e.code === "cancelled") return undefined;
    throw e;
  }
  if (!picked) return undefined;
  const tabs = await listPrivateSheetTabs(picked.id, { interactive: true, deps: opts.google });
  if (tabs.length === 0) throw new SheetError("This spreadsheet has no tabs with data.");
  return { ...picked, tabs };
}

export function addPrivateSheet(
  file: Pick<PickedPrivateSheet, "id" | "name">,
  choice: { tab: SheetTab; range?: string },
  opts: { openEditor?: boolean; google?: GoogleDriveDeps } = {},
): Promise<string | undefined> {
  const range = normalizeA1Range(choice.range ?? "");
  const sheet: SheetRef = {
    id: file.id,
    published: false,
    private: true,
    gid: String(choice.tab.sheetId),
    tabName: choice.tab.title,
    ...(range ? { range } : {}),
  };
  const accessToken = getCachedGoogleToken(opts.google?.now) ?? undefined;
  return addSheet(sheet, {
    name: file.name,
    openEditor: opts.openEditor,
    fetchImpl: opts.google?.fetchImpl,
    accessToken,
  }).then(async (id) => {
    if (id) await bindToServer(id);
    return id;
  });
}

const bindGuard = createInFlightGuard();

function bindable(ds: DataSource | undefined): ds is DataSource & { sheet: SheetRef } {
  return Boolean(
    ds?.sheet?.private &&
      ds.sheet.gid !== undefined &&
      libraryMode() === "server" &&
      googleConnectOffered() &&
      !useUiStore.getState().shareViewOnly,
  );
}

function bindToServer(dsId: string): Promise<void> {
  return bindGuard.run(dsId, async () => {
    const stillOpen = sameReport();
    const ds = doc().report.dataSources.find((d) => d.id === dsId);
    if (!bindable(ds)) return;
    const reportId = librarySession.activeId();
    if (!reportId) return;
    const setSnapshotting = (snapshotting: boolean, extra: { snapshotError?: string; bindError?: string } = {}) => {
      const cur = status().sources[dsId];
      if (cur) status().setSource(dsId, { state: cur.state, snapshotting, ...extra });
    };
    setSnapshotting(true);
    try {
      const result = await bindSheetSource(googleConnectionDeps(), reportId, dsId, {
        fileId: ds.sheet.id,
        sheetId: Number(ds.sheet.gid),
        ...(ds.sheet.range && { range: ds.sheet.range }),
      });
      if (!stillOpen()) return;
      if (!result.ok) {
        // Not connected: the source offers Reconnect instead of an error.
        if (result.code !== "not_connected") setSnapshotting(false, { bindError: result.error });
        return;
      }
      useBoundSources.getState().mark(dsId, true, { freshnessSeconds: result.freshnessSeconds, failure: failureFromBind(result.refreshReason) });
      if (result.snapshot) adoptServerSnapshot(dsId, result.snapshot);
      if (result.refreshError) setSnapshotting(false, { snapshotError: `The server couldn't read this sheet yet: ${result.refreshError}`, bindError: undefined });
      else setSnapshotting(false, { snapshotError: undefined, bindError: undefined });
    } catch (e) {
      if (stillOpen()) setSnapshotting(false, { bindError: message(e) });
    } finally {
      if (stillOpen() && status().sources[dsId]?.snapshotting) setSnapshotting(false);
    }
  });
}

/** Re-binding clears any earlier failure, but its first refresh may find a lasting one again. */
function failureFromBind(reason: RefreshReason | undefined): BoundSourceFailure | undefined {
  return isBrokenReason(reason) ? { kind: "broken", reason, failedAt: new Date().toISOString() } : undefined;
}

/**
 * Not `reportSession`: that also moves on the row-count and snapshot-reference patches a bound refresh makes itself while
 * the history is empty.
 */
function sameReport(): () => boolean {
  const id = doc().report.id;
  return () => doc().report.id === id;
}

function unbindFromServer(dsId: string): void {
  if (!isBoundSource(dsId)) return;
  const reportId = librarySession.activeId();
  if (!reportId) return;
  useBoundSources.getState().mark(dsId, false);
  void unbindSheetSource(googleConnectionDeps(), reportId, dsId).catch(() => undefined);
}

function adoptServerSnapshot(dsId: string, server: ServerSnapshot): void {
  if (!doc().report.dataSources.some((d) => d.id === dsId)) return;
  doc().setDataSourceSnapshot(dsId, { hash: server.hash, rowCount: server.rowCount, createdAt: server.asOf });
  doc().setDataSourceRowCount(dsId, server.rowCount);
  showServerSource(dsId);
  flushAutosave();
}

/** The server answers for the source from now on, so there is nothing to load. */
const showServerSource = (dsId: string) => status().setSource(dsId, { state: "ready", error: undefined, warning: undefined, needsAuth: undefined, needsGrant: undefined, noAccess: undefined, refreshError: undefined });

async function refreshThroughServer(dsId: string, interactive: boolean, hadData: boolean): Promise<RefreshSheetOutcome> {
  const stillOpen = sameReport();
  const reportId = librarySession.activeId();
  const finish = (result: SourceRefreshResult) => {
    if (!stillOpen()) return;
    const cur = status().sources[dsId];
    const shown = interactive && hadData ? { refreshSheetResult: result } : !hadData && result.kind === "error" ? { refreshError: result.message } : {};
    status().setSource(dsId, { state: cur?.state ?? "ready", refreshingSheet: false, ...shown });
    if (interactive && hadData) {
      scheduleFeedbackClear(`sheet:${dsId}`, () => {
        const latest = status().sources[dsId];
        if (stillOpen() && latest?.refreshSheetResult === result) status().setSource(dsId, { state: latest.state, refreshSheetResult: undefined });
      });
    }
  };
  if (!reportId) return null;
  const sheet = doc().report.dataSources.find((d) => d.id === dsId)?.sheet;
  const result =
    serverReadsSheet(sheet) && !isBoundSource(dsId) ? await bindPublicSheet(reportId, dsId, sheet) : await refreshBoundSheet(googleConnectionDeps(), reportId, dsId);
  if (!stillOpen()) return null;
  if (!result.ok) {
    if (result.broken) {
      const failure: BoundSourceFailure = { kind: "broken", reason: result.broken, failedAt: new Date().toISOString(), ...(result.limitMb && { limitMb: result.limitMb }) };
      useBoundSources.getState().update(dsId, { failure });
    }
    finish({ kind: "error", message: result.error });
    return { ok: false, error: result.error };
  }
  if (result.outcome === "refreshing") {
    finish({ kind: "ok", message: "Already refreshing. The new data shows next time the report opens." });
    return { ok: true };
  }
  adoptServerSnapshot(dsId, result.snapshot);
  useBoundSources.getState().update(dsId, { refreshing: false, pendingUpdate: null, failure: undefined });
  finish(result.outcome === "unchanged" ? { kind: "ok", message: "Already up to date" } : { kind: "ok", rowCount: result.snapshot.rowCount });
  return { ok: true, rowCount: result.snapshot.rowCount };
}

/** New data of a source a view link shows: every chart asks again at once, so one page never mixes old and new numbers. */
export function showNewServerData(dsId: string, update: { hash: string; asOf: string | null }): void {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds) return;
  doc().setDataSourceSnapshot(dsId, { hash: update.hash, rowCount: ds.rowCount ?? 0, createdAt: update.asOf ?? new Date().toISOString() });
  status().setSource(dsId, { state: "ready" });
}

/** Shows the newest data the server has. The page, control values, drill state and cross-filters all stay as they are. */
export function applyBoundUpdates(): { updated: number; asOf: string | null } {
  let updated = 0;
  let latest: string | null = null;
  for (const [dsId, { pendingUpdate }] of Object.entries(useBoundSources.getState().bound)) {
    const ds = pendingUpdate && doc().report.dataSources.find((d) => d.id === dsId);
    if (!ds) continue;
    const asOf = pendingUpdate.asOf ?? new Date().toISOString();
    doc().setDataSourceSnapshot(dsId, { hash: pendingUpdate.hash, rowCount: ds.rowCount ?? 0, createdAt: asOf });
    showServerSource(dsId);
    useBoundSources.getState().update(dsId, { pendingUpdate: null });
    updated++;
    if (!latest || Date.parse(asOf) >= Date.parse(latest)) latest = asOf;
  }
  if (updated > 0 && useUiStore.getState().mode === "edit" && !useUiStore.getState().shareViewOnly) flushAutosave();
  return { updated, asOf: latest };
}

/** Saved on the server's binding only, not in the report: no undo step, never exported or duplicated. */
export async function changeBindingFreshness(dsId: string, freshnessSeconds: number | null): Promise<void> {
  const reportId = librarySession.activeId();
  if (!reportId || !isBoundSource(dsId)) throw new Error("This source is not kept up to date by the server.");
  const stillOpen = sameReport();
  const result = await setBindingFreshness(googleConnectionDeps(), reportId, dsId, freshnessSeconds);
  if (!result.ok) throw new Error(result.error);
  if (stillOpen()) useBoundSources.getState().update(dsId, { freshnessSeconds: result.freshnessSeconds });
}

type SourceIdentity = NonNullable<Parameters<typeof loadCsv>[3]>;

const showPhase = (dsId: string, session: number) => (phase: Pick<SourceStatus, "phase" | "progress">) => {
  if (session === reportSession) status().setSource(dsId, { state: "loading", ...phase });
};

async function loadInBrowser(id: string, file: File, identity: SourceIdentity): Promise<DataSource> {
  const show = showPhase(id, reportSession);
  await ensureEngine();
  const ds = await loadCsv(id, file, (phase) => show({ phase }), identity);
  markBuilt(ds);
  return ds;
}

async function uploadNewSource(id: string, file: File, identity: SourceIdentity): Promise<DataSource> {
  const onPhase = showPhase(id, reportSession);
  const reportId = await savedReportId("Could not save the report before adding data.");
  const { fields, snapshot } = await uploadFile({ reportId, dataSourceId: id }, file, { sheet: identity.workbookSheet, onPhase });
  return { id, name: file.name.replace(/\.[^.]+$/, ""), kind: "csv", fileName: file.name, rowCount: snapshot.rowCount, fields, ...identity, snapshot };
}

/** Data is stored with a report the server has, so one that was never saved is saved first. */
async function savedReportId(problem: string): Promise<string> {
  const open = librarySession.activeId();
  if (open) return open;
  const saved = await librarySession.save(doc().report);
  const reportId = saved.ok && librarySession.activeId();
  if (!reportId) throw new Error((!saved.ok && saved.error) || problem);
  return reportId;
}

type AddOptions = { openEditor?: boolean; layOut?: (draft: Report, dataSourceId: string) => void };

async function addFileSource(label: string, getFile: () => Promise<File>, identity: SourceIdentity, opts: AddOptions): Promise<string | undefined> {
  let file: File | undefined;
  const id = await addSource(
    label,
    async (newId) => {
      file = await getFile();
      return readByServer() ? uploadNewSource(newId, file, identity) : loadInBrowser(newId, file, identity);
    },
    opts,
  );
  if (id && file && !readByServer()) cacheFile(id, file);
  return id;
}

async function addSource(label: string, read: (id: string) => Promise<DataSource>, opts: AddOptions): Promise<string | undefined> {
  const session = reportSession;
  // Widgets laid out on the new source join its undo step.
  const addToReport = (ds: DataSource) =>
    opts.layOut
      ? doc().apply((r) => {
          r.dataSources.push(ds);
          opts.layOut!(r, ds.id);
        })
      : doc().addDataSource(ds);
  const id = newId("");
  status().setSource(id, { state: "loading", fileName: label, phase: "reading", startedAt: Date.now() });
  try {
    const ds = await read(id);
    if (session !== reportSession) {
      status().removeSource(id);
      return undefined;
    }
    addToReport(ds);
    flushAutosave();
    status().bumpVersion(id);
    status().setSource(id, { state: "ready", error: undefined, phase: undefined });
    const ui = useUiStore.getState();
    if (opts.openEditor !== false && ui.mode === "edit") ui.openDataSource(id);
    return id;
  } catch (e) {
    if (session === reportSession) status().setSource(id, { state: "error", error: message(e) });
    else status().removeSource(id);
    return undefined;
  }
}

export function reconnectBoundSheet(dsId: string): Promise<RefreshSheetOutcome> {
  return bindGuard.run(dsId, async () => {
    const stillOpen = sameReport();
    const ds = doc().report.dataSources.find((d) => d.id === dsId);
    if (!ds?.sheet?.private || libraryMode() !== "server" || !googleConnectOffered()) {
      return null;
    }
    const reportId = librarySession.activeId();
    if (!reportId) return null;
    try {
      const token = await pickerAccessToken(googleConnectionDeps(), googleConnectFlow);
      if (!token || !stillOpen()) return null;
      let gid = ds.sheet.gid;
      if (gid === undefined) {
        const tabs = await listPrivateSheetTabs(ds.sheet.id, { interactive: true });
        if (!stillOpen()) return null;
        if (tabs.length === 0) return { ok: false, error: "This spreadsheet has no tabs with data." };
        const first = tabs[0]!;
        gid = String(first.sheetId);
        doc().setSheetTab(dsId, { gid, tabName: first.title, ...(ds.sheet.range ? { range: ds.sheet.range } : {}) });
      }
      const result = await bindSheetSource(googleConnectionDeps(), reportId, dsId, {
        fileId: ds.sheet.id,
        sheetId: Number(gid),
        ...(ds.sheet.range && { range: ds.sheet.range }),
      });
      if (!stillOpen()) return null;
      if (!result.ok) return { ok: false, error: result.error };
      // The server cleared the connection failures of every source on this connection.
      useBoundSources.getState().clearReconnected();
      useBoundSources.getState().mark(dsId, true, { freshnessSeconds: result.freshnessSeconds, failure: failureFromBind(result.refreshReason) });
      if (result.snapshot) adoptServerSnapshot(dsId, result.snapshot);
      if (result.refreshError) {
        const cur = status().sources[dsId];
        if (cur) status().setSource(dsId, { ...cur, state: cur.state, snapshotError: result.refreshError, bindError: undefined });
        return { ok: false, error: result.refreshError };
      }
      const cur = status().sources[dsId];
      if (cur?.snapshotError || cur?.bindError) status().setSource(dsId, { ...cur, state: cur.state, snapshotError: undefined, bindError: undefined });
      return { ok: true, rowCount: result.snapshot?.rowCount };
    } catch (e) {
      return { ok: false, error: message(e) };
    }
  });
}

export type RefreshSheetOptions = {
  fetchImpl?: typeof fetch;
  /** True for user-initiated refreshes (may open Google sign-in); false for background refresh on open. */
  interactive?: boolean;
  google?: GoogleDriveDeps;
  attach?: (ds: DataSource, file: File) => Promise<void>;
  /** Saved on the source only once its rows are fetched: a failed fetch leaves the source as it was. */
  tab?: { gid: string; tabName: string; range?: string };
};

export type RefreshSheetOutcome =
  | { ok: true; rowCount?: number }
  | { ok: false; error: string }
  | null;

export function refreshSheet(
  dsId: string,
  opts?: typeof fetch | RefreshSheetOptions,
): Promise<RefreshSheetOutcome> {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds?.sheet) return Promise.resolve(null);
  return refreshSheetGuard.run(dsId, async () => {
    const session = reportSession;
    const currentBefore = doc().report.dataSources.find((d) => d.id === dsId);
    if (!currentBefore?.sheet || status().sources[dsId]?.state === "loading") return null;
    const normalized: RefreshSheetOptions = typeof opts === "function" ? { fetchImpl: opts } : (opts ?? {});
    const interactive = normalized.interactive ?? true;
    const fetchImpl = normalized.fetchImpl ?? normalized.google?.fetchImpl;
    const attach = normalized.attach ?? attachFile;
    const prevState = status().sources[dsId]?.state ?? "ready";
    const hadData = ["ready", "rebuilding"].includes(prevState);

    status().setSource(dsId, {
      state: prevState,
      refreshingSheet: true,
      refreshSheetResult: undefined,
      refreshError: undefined,
    });
    // A bound source refreshes through the server, on its owner's credential if it is private, never through this browser.
    if ((isBoundSource(dsId) || serverReadsSheet(currentBefore.sheet)) && !normalized.tab) {
      const stillOpen = sameReport();
      try {
        return await refreshThroughServer(dsId, interactive, hadData);
      } finally {
        const cur = status().sources[dsId];
        if (stillOpen() && cur?.refreshingSheet) status().setSource(dsId, { state: cur.state, refreshingSheet: false });
      }
    }
    try {
      const { tab } = normalized;
      const ref: SheetRef = tab ? { ...withoutRange(currentBefore.sheet), gid: tab.gid, ...(tab.range ? { range: tab.range } : {}) } : currentBefore.sheet;
      const csv = ref.private
        ? await fetchPrivateSheetWithAuth(ref, {
            interactive,
            deps: fetchImpl ? { ...normalized.google, fetchImpl } : normalized.google,
          })
        : await fetchSheetCsv(ref, fetchImpl);
      if (session !== reportSession) return null;
      if (tab && doc().report.dataSources.some((d) => d.id === dsId)) doc().setSheetTab(dsId, tab);
      const current = doc().report.dataSources.find((d) => d.id === dsId);
      if (!current) return null;
      // attachFile starts from a clean status (while keeping refreshingSheet), which clears refreshError and needsAuth.
      await attach(current, sheetFile(csv));
      if (session !== reportSession) return null;
      const after = doc().report.dataSources.find((d) => d.id === dsId);
      const latestStatus = status().sources[dsId];
      const nextState = latestStatus?.state ?? "ready";
      if (latestStatus?.error) {
        const result = { kind: "error" as const, message: latestStatus.error };
        status().setSource(dsId, { state: nextState, refreshingSheet: false, ...(interactive && hadData ? { refreshSheetResult: result } : {}) });
        return { ok: false, error: latestStatus.error };
      }
      const snapshotErr = latestStatus?.snapshotError;
      if (snapshotErr) {
        const result = { kind: "error" as const, message: snapshotErr };
        status().setSource(dsId, { state: nextState, refreshingSheet: false, ...(interactive && hadData ? { refreshSheetResult: result } : {}) });
        return { ok: false, error: snapshotErr };
      }
      const result = { kind: "ok" as const, rowCount: after?.rowCount };
      status().setSource(dsId, {
        state: nextState,
        refreshingSheet: false,
        ...(interactive && hadData ? { refreshSheetResult: result } : { refreshSheetResult: undefined }),
      });
      if (interactive && hadData) {
        scheduleFeedbackClear(`sheet:${dsId}`, () => {
          const cur = status().sources[dsId];
          if (session === reportSession && cur?.refreshSheetResult === result) {
            status().setSource(dsId, { state: cur.state, refreshSheetResult: undefined });
          }
        });
      }
      return { ok: true, rowCount: after?.rowCount };
    } catch (e) {
      if (session !== reportSession) return null;
      const hasData = ["ready", "rebuilding"].includes(status().sources[dsId]?.state ?? "") || hadData;
      const needsAuth =
        e instanceof GoogleAuthError && (e.code === "sign-in-required" || e.code === "cancelled");
      const needsGrant = e instanceof GoogleAuthError && e.code === "grant-required";
      const noAccess = e instanceof GoogleAuthError && e.code === "no-access";
      const refreshError =
        e instanceof GoogleAuthError && e.code === "cancelled"
          ? hasData
            ? "Sign in with Google to refresh this sheet."
            : "Sign in with Google to fetch this sheet."
          : message(e);
      status().setSource(dsId, {
        state: hasData ? "ready" : "needs-file",
        refreshingSheet: false,
        needsAuth,
        needsGrant,
        noAccess,
        refreshError,
        ...(interactive && hadData ? { refreshSheetResult: { kind: "error", message: refreshError } } : {}),
      });
      return { ok: false, error: refreshError };
    } finally {
      const cur = status().sources[dsId];
      if (session === reportSession && cur?.refreshingSheet) {
        status().setSource(dsId, { state: cur.state, refreshingSheet: false });
      }
    }
  });
}

const withoutRange = ({ range: _range, ...rest }: SheetRef): SheetRef => rest;

const changeTabGuard = createInFlightGuard();

export function changeSheetTab(
  dsId: string,
  choice: { tab: SheetTab; range?: string },
  opts: Omit<RefreshSheetOptions, "tab" | "interactive"> = {},
): Promise<RefreshSheetOutcome> {
  return changeTabGuard.run(dsId, async () => {
    const ds = doc().report.dataSources.find((d) => d.id === dsId);
    if (!ds?.sheet?.private) return null;
    if (!canRebindSource(dsId)) {
      return { ok: false, error: "Only the person whose Google account is connected to this source can change its sheet, tab or range." };
    }
    let range: string | undefined;
    try {
      range = normalizeA1Range(choice.range ?? "");
    } catch (e) {
      return { ok: false, error: message(e) };
    }
    // A refresh of the current tab already running would otherwise swallow this one (same in-flight key).
    while (refreshSheetGuard.isRunning(dsId)) await refreshSheetGuard.run(dsId, async () => null).catch(() => null);
    const tab = { gid: String(choice.tab.sheetId), tabName: choice.tab.title, ...(range ? { range } : {}) };
    const outcome = await refreshSheet(dsId, { ...opts, interactive: true, tab });
    if (outcome?.ok) await bindToServer(dsId);
    return outcome;
  });
}

export function listSourceSheetTabs(dsId: string, opts: { google?: GoogleDriveDeps } = {}): Promise<SheetTab[]> {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds?.sheet?.private || !canRebindSource(dsId)) return Promise.resolve([]);
  return listPrivateSheetTabs(ds.sheet.id, { interactive: true, deps: opts.google });
}

/** The cached copy first, so the report shows even offline or with an expired Google token; then a background refresh. */
export async function openSheet(
  ds: DataSource,
  cached: File | null,
  opts?: typeof fetch | Omit<RefreshSheetOptions, "interactive">,
): Promise<void> {
  const ownerSnapshot = libraryMode() === "server" && ds.sheet?.private;
  if (ds.sheet?.private && !ownerSnapshot) preloadGoogleClients();
  if (cached) await attachFile(ds, cached);
  else status().setSource(ds.id, { state: "needs-file" });
  if (ownerSnapshot) return;
  const normalized = typeof opts === "function" ? { fetchImpl: opts } : (opts ?? {});
  await refreshSheet(ds.id, { ...normalized, interactive: false });
}

export function attachFile(ds: DataSource, file: File): Promise<void> {
  return attachFileGuard.run(ds.id, () => {
    const session = reportSession;
    if (status().sources[ds.id]?.state === "loading") return queue;
    status().setSource(ds.id, { state: "loading", fileName: file.name, phase: "reading", startedAt: Date.now() });
    queue = queue.then(async () => {
      if (session !== reportSession) return;
      try {
        if (readByServer()) {
          await attachByUpload(ds, file, session);
          return;
        }
        await ensureEngine();
        const { warning, rowCount } = await attachWithSavedFields(ds, file, session);
        if (session !== reportSession) return;
        // The row total of the fresh copy (a refreshed sheet may have grown or shrunk) is data, not an undo step.
        doc().setDataSourceRowCount(ds.id, rowCount);
        markBuilt(ds);
        if (!isSnapshotFile(file) && !useUiStore.getState().shareViewOnly) cacheFile(ds.id, file);
        status().bumpVersion(ds.id);
        useQueryStore.getState().invalidateAll();
        status().setSource(ds.id, { state: "ready", warning, error: undefined, phase: undefined });
        const current = doc().report.dataSources.find((source) => source.id === ds.id);
        if (current && current.fields !== ds.fields) scheduleRebuild(ds.id);
      } catch (e) {
        // The server keeps the data from before until a new file is read.
        if (session === reportSession) status().setSource(ds.id, { state: readByServer() && ds.snapshot ? "ready" : "needs-file", error: message(e), phase: undefined });
      }
    }).catch(() => {});
    return queue;
  });
}

async function attachByUpload(ds: DataSource, file: File, session: number): Promise<void> {
  const reportId = await savedReportId("Could not save the report before adding data.");
  const { columns, snapshot } = await uploadFile({ reportId, dataSourceId: ds.id }, file, { sheet: ds.workbookSheet, onPhase: showPhase(ds.id, session) });
  if (session !== reportSession) return;
  const current = doc().report.dataSources.find((source) => source.id === ds.id);
  if (!current) return;
  // New rows are data, not an undo step.
  doc().setDataSourceSnapshot(ds.id, snapshot);
  doc().setDataSourceRowCount(ds.id, snapshot.rowCount);
  status().setSource(ds.id, { state: "ready", warning: columnsWarning(columns, savedColumnNames(current)), error: undefined, phase: undefined });
  flushAutosave();
}

/** Header case alone is no difference: attaching matches names ignoring case. */
export function columnsWarning(columns: readonly string[], savedNames: ReadonlySet<string>): string | undefined {
  const byKey = (names: Iterable<string>) => new Map([...names].map((name) => [name.toLowerCase(), name]));
  const inFile = byKey(columns);
  const saved = byKey(savedNames);
  const added = [...inFile].filter(([key]) => !saved.has(key)).map(([, name]) => name);
  const missing = [...saved].filter(([key]) => !inFile.has(key)).map(([, name]) => name);
  if (added.length === 0 && missing.length === 0) return undefined;
  const list = (names: string[]) => (names.length <= 5 ? names.join(", ") : `${names.slice(0, 5).join(", ")} and ${names.length - 5} more`);
  const parts = [added.length > 0 && `new: ${list(added)}`, missing.length > 0 && `missing: ${list(missing)}`].filter(Boolean);
  return `The file's columns differ from the saved fields (${parts.join("; ")}). Matching columns were attached by name.`;
}

export const savedColumnNames = (ds: DataSource) => new Set(ds.fields.filter((field) => !isCalculatedField(field)).map((field) => field.sourceName));

async function attachWithSavedFields(
  ds: DataSource,
  file: File,
  session: number,
): Promise<{ warning: string | undefined; rowCount: number }> {
  const raw = quoteIdent(rawTableFor(ds.id));
  // Read the raw table's actual headers so checking names uses the same CSV dialect and quoting as the import.
  let headers: Promise<string[]> | undefined;
  let buildError: { cause: unknown } | undefined;
  let rowCount: number | undefined;
  try {
    rowCount = await attachCsv(ds, file, (phase) => {
      if (session === reportSession) status().setSource(ds.id, { state: "loading", phase });
      if (phase === "building") headers = query(`SELECT * FROM ${raw} LIMIT 0`).then((result) => result.columns);
    });
  } catch (cause) {
    if (!headers) throw cause;
    buildError = { cause };
  }

  const columns = await headers ?? [];
  if (buildError) {
    if (!(await addPlaceholderColumns(ds, columns))) throw buildError.cause;
    await rebuildTypedTable(ds);
  }

  rowCount ??= Number((await query(`SELECT count(*) FROM ${raw}`)).rows[0]?.[0] ?? 0);
  return { warning: columnsWarning(columns, savedColumnNames(ds)), rowCount };
}

/**
 * Keeps saved fields whose column the raw table lacks queryable as NULL text (a re-attached file without them, or an undone
 * Refresh fields), recorded as placeholders so they are never taken for the file's columns.
 */
async function addPlaceholderColumns(ds: DataSource, columns: readonly string[]): Promise<boolean> {
  const have = new Set(columns.map((column) => column.toLowerCase()));
  const missing = [...savedColumnNames(ds)].filter((name) => !have.has(name.toLowerCase()));
  if (missing.length === 0) return false;
  const raw = quoteIdent(rawTableFor(ds.id));
  for (const name of missing) await exec(`ALTER TABLE ${raw} ADD COLUMN ${quoteIdent(name)} VARCHAR`);
  const epoch = rawEpoch(ds.id);
  const before = placeholderColumns.get(ds.id);
  placeholderColumns.set(ds.id, { epoch, names: [...(before?.epoch === epoch ? before.names : []), ...missing] });
  return true;
}

function fileColumns(dsId: string): string[] | undefined {
  const columns = typedTableInfo(dsId)?.columns;
  if (!placeholderColumns.has(dsId) || !columns) return undefined;
  const placeholders = currentPlaceholders(dsId);
  return placeholders.size > 0 ? columns.filter((column) => !placeholders.has(column)) : undefined;
}

export type RefreshFieldsData = "fetched" | "last-copy";

export type RefreshFieldsOutcome =
  | { ok: true; changed: number; data?: RefreshFieldsData }
  | { ok: false; error: string }
  | null;

/** Tagged with the raw table's epoch: a newer raw table has none of them. */
const placeholderColumns = new Map<string, { epoch: number; names: string[] }>();

function currentPlaceholders(dsId: string): ReadonlySet<string> {
  const placeholders = placeholderColumns.get(dsId);
  return placeholders && placeholders.epoch === rawEpoch(dsId) ? new Set(placeholders.names) : new Set();
}

/** Placeholder columns are not inferred back as fields, but stay in the raw table so an Undo still finds its fields' columns. */
async function detectFields(dsId: string): Promise<Field[]> {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (ds && queriesOnServer(ds, useUiStore.getState())) return fetchDetectedFields(ds);
  const placeholders = currentPlaceholders(dsId);
  return (await inferRawFields(dsId)).filter((field) => !placeholders.has(field.sourceName));
}

/** "Refresh fields" fetches a sheet the server doesn't keep up to date first; `undefined`: nothing to wait for. */
function currentDataForFields(dsId: string): Promise<RefreshFieldsData> | undefined {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds) return undefined;
  if (ds.kind === "sheets" && ds.sheet && !isBoundSource(dsId)) {
    return refreshSheet(dsId, { interactive: true }).then((outcome) => (outcome?.ok ? "fetched" : "last-copy"));
  }
  return undefined;
}

export function refreshDataSourceFields(
  dsId: string,
  opts: { infer?: (id: string) => Promise<Field[]> } = {},
): Promise<RefreshFieldsOutcome> {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds || (isLiveSource(ds) && !opts.infer)) return Promise.resolve(null);
  return refreshFieldsGuard.run(dsId, async () => {
    const session = reportSession;
    const curState = status().sources[dsId]?.state ?? "ready";
    status().setSource(dsId, {
      state: curState,
      refreshingFields: true,
      refreshFieldsResult: undefined,
      error: undefined,
    });
    try {
      const fetching = currentDataForFields(dsId);
      const data = fetching && (await fetching);
      if (session !== reportSession) return null;
      const inferred = await (opts.infer ?? detectFields)(ds.id);
      const current = doc().report.dataSources.find((d) => d.id === dsId);
      if (session !== reportSession || !current) return null;
      const merged = mergeInferredFields(current.fields, inferred);
      const changed = countChangedFields(current.fields, merged);
      if (changed > 0) doc().replaceFields(dsId, merged);
      const result = { kind: "ok" as const, changed, ...(data && { data }) };
      const latestState = status().sources[dsId]?.state ?? "ready";
      status().setSource(dsId, { state: latestState, refreshingFields: false, refreshFieldsResult: result, warning: undefined });
      scheduleFeedbackClear(`fields:${dsId}`, () => {
        const cur = status().sources[dsId];
        if (session === reportSession && cur?.refreshFieldsResult === result) {
          status().setSource(dsId, { state: cur.state, refreshFieldsResult: undefined });
        }
      });
      return { ok: true, changed, ...(data && { data }) };
    } catch (e) {
      if (session !== reportSession) return null;
      const errMsg = message(e);
      const latestState = status().sources[dsId]?.state ?? "ready";
      status().setSource(dsId, {
        state: latestState,
        refreshingFields: false,
        refreshFieldsResult: { kind: "error", message: errMsg },
        error: errMsg,
      });
      return { ok: false, error: errMsg };
    } finally {
      const cur = status().sources[dsId];
      if (session === reportSession && cur?.refreshingFields) {
        status().setSource(dsId, { state: cur.state, refreshingFields: false });
      }
    }
  });
}

export async function changeFieldTypeOption(dsId: string, fieldId: string, option: FieldTypeOption): Promise<void> {
  const session = reportSession;
  // A later pick on the same field wins, even when this one is still reading its sample. Every pick takes a ticket, even
  // one that changes nothing (picking the field's current type again), so it still cancels an earlier pending pick.
  const key = `${dsId}\u0000${fieldId}`;
  const ticket = (typePickTickets.get(key) ?? 0) + 1;
  typePickTickets.set(key, ticket);
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  const field = ds?.fields.find((f) => f.id === fieldId);
  if (!ds || !field || typeOptionOf(field) === option) return;
  const calculated = isCalculatedField(field);
  let sample: (string | null)[] = [];
  if (!calculated && (typeOptionPatch(option).type !== field.type || option === "currency")) {
    try {
      sample = queriesOnServer(ds, useUiStore.getState())
        ? await fetchColumnSample(ds, field.sourceName)
        : await sampleRawColumn(ds.id, field.sourceName, ds.rowCount ?? 0);
    } catch {
      // Without a sample the defaults are the plain ones (decimal point, USD).
    }
  }
  if (session !== reportSession || typePickTickets.get(key) !== ticket) return;
  // Read the field again: it may have changed while the sample loaded.
  const current = doc().report.dataSources.find((d) => d.id === dsId)?.fields.find((f) => f.id === fieldId);
  if (!current) return;
  const patch = fieldDefaultsForTypeOption(option, current, sample, { aggregated: calculated && isAggregatedField(current, ds.fields) });
  if (Object.keys(patch).length === 0) return;
  // A calculated field's type comes from its formula, so it is never "overridden".
  doc().updateField(dsId, fieldId, calculated ? patch : { ...patch, typeOverridden: true });
}

const typePickTickets = new Map<string, number>();

/** DuckDB tables are kept so undo can restore the source. */
export function removeDataSource(dsId: string): void {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  unbindFromServer(dsId);
  if (ds && isLiveSource(ds)) {
    const reportId = librarySession.activeId();
    useBigQueryBindings.getState().remove(dsId);
    usePostgresBindings.getState().remove(dsId);
    invalidateLiveSource(dsId);
    if (reportId && libraryMode() === "server" && !useUiStore.getState().shareViewOnly) {
      const unbind = ds.kind === "postgres" ? deletePostgresBinding : deleteBigQueryBinding;
      void unbind(googleConnectionDeps(), reportId, dsId).catch(() => undefined);
    }
  }
  doc().removeDataSource(dsId);
  if (useUiStore.getState().activeDataSourceId === dsId) useUiStore.getState().closeDataSource();
}

const refreshLiveGuard = createInFlightGuard();
const reconnectBigQueryGuard = createInFlightGuard();

export type AddBigQueryOutcome = {
  id: string;
  skipped: SkippedColumn[];
};

export async function addBigQuerySource(
  ref: ParsedBigQueryRef,
  opts: { name?: string; openEditor?: boolean } = {},
): Promise<AddBigQueryOutcome> {
  if (libraryMode() !== "server" || !googleConnectOffered()) {
    throw new Error("BigQuery requires a server with Google connection enabled.");
  }
  const stillOpen = sameReport();
  const reportId = await savedReportId("Could not save the report before connecting BigQuery.");

  const id = newId("");
  const result = await bindBigQueryTable(googleConnectionDeps(), reportId, {
    dataSourceId: id,
    projectId: ref.projectId,
    datasetId: ref.datasetId,
    tableId: ref.tableId,
    ...(ref.billingProjectId && { billingProjectId: ref.billingProjectId }),
  });
  if (!result.ok) throw new Error(result.error);
  if (!stillOpen()) return { id, skipped: result.skipped };

  const tablePath = bigQueryTablePath(ref);
  const ds: DataSource = {
    id,
    name: opts.name?.trim() || ref.tableId,
    kind: "bigquery",
    fileName: tablePath,
    ...(result.rowCount !== null && { rowCount: result.rowCount }),
    fields: result.fields,
    bigquery: {
      projectId: ref.projectId,
      datasetId: ref.datasetId,
      tableId: ref.tableId,
      ...(ref.billingProjectId && { billingProjectId: ref.billingProjectId }),
      ...(result.location && { location: result.location }),
    },
  };

  useBigQueryBindings.getState().set(id, result.binding);
  doc().addDataSource(ds);
  status().setSource(id, { state: "ready", error: undefined, phase: undefined });
  flushAutosave();
  if (opts.openEditor && useUiStore.getState().mode === "edit") useUiStore.getState().openDataSource(id);
  return { id, skipped: result.skipped };
}

export type RefreshLiveOutcome =
  | { ok: true; added: number; removed: number; updated: number; rowCount: number | null }
  | { ok: false; error: string }
  | null;

/** Reads the table's columns again and starts a new binding revision, so cached results stop counting. */
export function refreshLiveSource(dsId: string): Promise<RefreshLiveOutcome> {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds || !isLiveSource(ds)) return Promise.resolve(null);
  const postgres = ds.kind === "postgres";
  return refreshLiveGuard.run(dsId, async () => {
    const stillOpen = sameReport();
    const reportId = librarySession.activeId();
    const prevState = status().sources[dsId]?.state ?? "ready";
    status().setSource(dsId, { state: prevState, refreshingSheet: true, refreshSheetResult: undefined });

    const finish = (result: SourceRefreshResult) => {
      if (!stillOpen()) return;
      const cur = status().sources[dsId];
      status().setSource(dsId, { state: cur?.state ?? "ready", refreshingSheet: false, refreshSheetResult: result });
      scheduleFeedbackClear(`bq:${dsId}`, () => {
        const latest = status().sources[dsId];
        if (stillOpen() && latest?.refreshSheetResult === result) {
          status().setSource(dsId, { state: latest.state, refreshSheetResult: undefined });
        }
      });
    };

    if (!reportId) {
      const error = "Save the report before refreshing this table.";
      finish({ kind: "error", message: error });
      return { ok: false, error };
    }
    try {
      const res = postgres
        ? await refreshPostgresBinding(googleConnectionDeps(), reportId, dsId)
        : await refreshBigQueryBinding(googleConnectionDeps(), reportId, dsId);
      if (!stillOpen()) return null;
      if (!res.ok) {
        if (res.code === "not_editor") (postgres ? usePostgresBindings.getState() : useBigQueryBindings.getState()).markNotEditor(dsId);
        finish({ kind: "error", message: res.error });
        return { ok: false, error: res.error };
      }
      const current = doc().report.dataSources.find((d) => d.id === dsId);
      if (!current) return null;
      const merged = mergeBigQueryFields(current.fields, res.fields);
      const changed = merged.added + merged.removed + merged.updated;
      if (changed > 0) doc().replaceFields(dsId, merged.fields);
      if (res.rowCount !== null) doc().setDataSourceRowCount(dsId, res.rowCount);
      if ("location" in res && res.location !== (current.bigquery?.location ?? null)) doc().setBigQueryRef(dsId, { location: res.location });
      if ("location" in res) useBigQueryBindings.getState().set(dsId, res.binding);
      else usePostgresBindings.getState().set(dsId, res.binding);
      invalidateLiveSource(dsId);
      flushAutosave();
      const summary =
        changed > 0
          ? `Refreshed · ${changed} ${changed === 1 ? "field" : "fields"} updated`
          : "Refreshed · cache cleared";
      finish({ kind: "ok", message: summary, ...(res.rowCount !== null && { rowCount: res.rowCount }) });
      return { ok: true, added: merged.added, removed: merged.removed, updated: merged.updated, rowCount: res.rowCount };
    } catch (e) {
      const errMsg = message(e);
      finish({ kind: "error", message: errMsg });
      return { ok: false, error: errMsg };
    } finally {
      const cur = status().sources[dsId];
      if (stillOpen() && cur?.refreshingSheet) status().setSource(dsId, { state: cur.state, refreshingSheet: false });
    }
  });
}

export async function updateBigQuerySourceSettings(dsId: string, patch: UpdateBigQueryPatch): Promise<void> {
  const reportId = librarySession.activeId();
  if (!reportId) throw new Error("Save the report before changing BigQuery settings.");
  const stillOpen = sameReport();
  const res = await updateBigQueryBinding(googleConnectionDeps(), reportId, dsId, patch);
  if (!res.ok) throw new Error(res.error);
  if (!stillOpen()) return;
  useBigQueryBindings.getState().set(dsId, res.binding);
  if ("billingProjectId" in patch) {
    doc().setBigQueryRef(dsId, { billingProjectId: res.binding.billingProjectId });
    flushAutosave();
  }
  // Re-run live queries when the billing project or byte cap changed (clearing a prior billing/bytes error), or when
  // switching to Live so charts don't keep showing stale cached results.
  if ("billingProjectId" in patch || "maxBytesBilled" in patch || patch.freshnessSeconds === 0) {
    invalidateLiveSource(dsId);
  }
}

export async function addPostgresSource(connectionId: string, relation: PostgresRelation): Promise<AddBigQueryOutcome> {
  if (libraryMode() !== "server" || !postgresOffered()) throw new Error("PostgreSQL sources need a QueryCast server.");
  const stillOpen = sameReport();
  let reportId = librarySession.activeId();
  if (!reportId) {
    const saved = await librarySession.save(doc().report);
    reportId = saved.ok ? librarySession.activeId() : null;
    if (!reportId) throw new Error((!saved.ok && saved.error) || "Could not save the report before connecting the table.");
  }
  const id = newId("");
  const result = await bindPostgresTable(googleConnectionDeps(), reportId, {
    dataSourceId: id,
    connectionId,
    schema: relation.schema,
    table: relation.name,
  });
  if (!result.ok) throw new Error(result.error);
  if (!stillOpen()) return { id, skipped: result.skipped };
  const ds: DataSource = {
    id,
    name: relation.name,
    kind: "postgres",
    fileName: `${relation.schema}.${relation.name}`,
    ...(result.rowCount !== null && { rowCount: result.rowCount }),
    fields: result.fields,
    postgres: { schema: relation.schema, table: relation.name },
  };
  usePostgresBindings.getState().set(id, result.binding);
  doc().addDataSource(ds);
  status().setSource(id, { state: "ready", error: undefined, phase: undefined });
  flushAutosave();
  return { id, skipped: result.skipped };
}

/** Binds an existing source's table on the caller's own connection, as when its owner can no longer edit the report. */
export async function rebindPostgresSource(dsId: string, connectionId: string, relation: PostgresRelation): Promise<void> {
  const reportId = librarySession.activeId();
  if (!reportId) throw new Error("Save the report before connecting the table.");
  const stillOpen = sameReport();
  const res = await bindPostgresTable(googleConnectionDeps(), reportId, { dataSourceId: dsId, connectionId, schema: relation.schema, table: relation.name });
  if (!res.ok) throw new Error(res.error);
  if (!stillOpen()) return;
  const current = doc().report.dataSources.find((d) => d.id === dsId);
  if (!current) return;
  const merged = mergeBigQueryFields(current.fields, res.fields);
  if (merged.added + merged.removed + merged.updated > 0) doc().replaceFields(dsId, merged.fields);
  if (res.rowCount !== null) doc().setDataSourceRowCount(dsId, res.rowCount);
  usePostgresBindings.getState().set(dsId, res.binding);
  invalidateLiveSource(dsId);
  flushAutosave();
}

export async function setPostgresFreshness(dsId: string, freshnessSeconds: number): Promise<void> {
  const reportId = librarySession.activeId();
  if (!reportId) throw new Error("Save the report before changing how long results are cached.");
  const stillOpen = sameReport();
  const res = await updatePostgresFreshness(googleConnectionDeps(), reportId, dsId, freshnessSeconds);
  if (!res.ok) throw new Error(res.error);
  if (!stillOpen()) return;
  usePostgresBindings.getState().set(dsId, res.binding);
  if (freshnessSeconds === 0) invalidateLiveSource(dsId);
}

export function reconnectBigQuerySource(dsId: string): Promise<{ ok: true } | { ok: false; error: string } | null> {
  return reconnectBigQueryGuard.run(dsId, async () => {
    const stillOpen = sameReport();
    const ds = doc().report.dataSources.find((d) => d.id === dsId);
    const reportId = librarySession.activeId();
    if (!ds?.bigquery || !reportId || libraryMode() !== "server" || !googleConnectOffered()) return null;
    try {
      const conn = await loadGoogleConnection(googleConnectionDeps());
      const hasScope = conn.connected && conn.status === "active" && conn.scopes.includes(BIGQUERY_READONLY_SCOPE);
      if (!hasScope) {
        const flow = googleConnectFlow("bigquery");
        if (!flow) return { ok: false, error: "Google sign-in isn't set up on this server." };
        const connected = await connectGoogle(googleConnectionDeps(), flow, { purpose: "bigquery" });
        if (!connected || !stillOpen()) return null;
      }
      const bound = await bindBigQueryTable(googleConnectionDeps(), reportId, {
        dataSourceId: dsId,
        projectId: ds.bigquery.projectId,
        datasetId: ds.bigquery.datasetId,
        tableId: ds.bigquery.tableId,
        ...(ds.bigquery.billingProjectId && { billingProjectId: ds.bigquery.billingProjectId }),
      });
      if (!stillOpen()) return null;
      if (!bound.ok) return { ok: false, error: bound.error };
      useBigQueryBindings.getState().clearReconnected();
      useBigQueryBindings.getState().set(dsId, bound.binding);
      invalidateLiveSource(dsId);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: message(e) };
    }
  });
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const REBUILD_DEBOUNCE_MS = 250;

function scheduleRebuild(dsId: string) {
  clearTimeout(timers.get(dsId));
  timers.set(
    dsId,
    setTimeout(() => {
      timers.delete(dsId);
      queue = queue.then(() => rebuildIfStale(dsId)).catch(() => {});
    }, REBUILD_DEBOUNCE_MS),
  );
}

async function rebuildIfStale(dsId: string) {
  const session = reportSession;
  if (status().sources[dsId]?.state !== "ready") return;
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds || queriesOnServer(ds, useUiStore.getState())) return;
  const sig = schemaSignature(ds.fields);
  // The fields may no longer match the file's columns, or match them again (Refresh fields undone or redone).
  const warning = () => {
    const header = fileColumns(dsId) ?? typedTableInfo(dsId)?.columns;
    return header ? { warning: columnsWarning(header, savedColumnNames(ds)) } : {};
  };
  if (built.get(dsId) === sig) {
    // Undone before the rebuild ran: the table is already this one, but the notice may not be.
    status().setSource(dsId, { state: "ready", ...warning() });
    return;
  }
  status().setSource(dsId, { state: "rebuilding", error: undefined });
  try {
    const t0 = performance.now();
    try {
      await rebuildTypedTable(ds);
    } catch (e) {
      // A field whose column the file lacks (an undone Refresh fields) comes back as a NULL column, as on attach.
      const { columns } = await query(`SELECT * FROM ${quoteIdent(rawTableFor(dsId))} LIMIT 0`);
      if (!(await addPlaceholderColumns(ds, columns))) throw e;
      await rebuildTypedTable(ds);
    }
    if (session !== reportSession) return;
    if (import.meta.env.DEV) console.debug(`[querycast] rebuilt typed table ${dsId} in ${Math.round(performance.now() - t0)} ms`);
    built.set(dsId, sig);
    status().bumpVersion(dsId);
    useQueryStore.getState().invalidateAll();
    status().setSource(dsId, { state: "ready", error: undefined, ...warning() });
  } catch (e) {
    // Keep the previous typed table; surface the reason (e.g. an invalid custom date format).
    if (session === reportSession) status().setSource(dsId, { state: "ready", error: message(e) });
  }
}

let syncStarted = false;

export function startSchemaSync(): void {
  if (syncStarted) return;
  syncStarted = true;
  useDocumentStore.subscribe((state, prev) => {
    if (state.report === prev.report) return;
    if (state.loadEpoch !== prev.loadEpoch) {
      reportSession++;
      clearLiveQueryCache();
      return;
    }
    if (state.report.dataSources === prev.report.dataSources) return;
    const prevById = new Map(prev.report.dataSources.map((d) => [d.id, d]));
    for (const ds of state.report.dataSources) {
      if (isLiveSource(ds)) {
        const prevDs = prevById.get(ds.id);
        // Only query-affecting schema edits (types, formulas, defaultAgg, parameters, table ref) invalidate live caches.
        // Cosmetic edits (display names, descriptions, number formats, colors) leave the signature unchanged.
        if (prevDs && liveQuerySchemaSignature(prevDs) !== liveQuerySchemaSignature(ds)) {
          invalidateLiveSource(ds.id);
        }
        continue;
      }
      const known = built.get(ds.id);
      if (known === undefined) continue; // not loaded in this session
      if (known !== schemaSignature(ds.fields)) scheduleRebuild(ds.id);
    }
  });
}
