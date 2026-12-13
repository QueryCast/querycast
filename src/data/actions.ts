import { useDocumentStore } from "../document/store";
import { newId } from "../document/ids";
import { isAggregatedField, isCalculatedField } from "../query/formula";
import { bigQueryTablePath, liveQuerySchemaSignature } from "../query/liveProtocol";
import { useQueryStore } from "../query/store";
import { initInteractionState } from "../ui/interaction";
import { useUiStore } from "../ui/store";
import { chooseWorkbookSheet } from "../ui/workbookSheetPrompt";
import { sheetDataCredentials, shouldCacheSourceFile } from "../document/sheets";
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
  readCachedFile,
  snapshotLimitMb,
  snapshotsEnabled,
  storeFile,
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
  type ServerSnapshot,
} from "../app/sheetBindings";
import { createInFlightGuard } from "../app/inFlight";
import { attachCsv, attachTypedSnapshot, hasRawTable, loadCsv, rawEpoch, rebuildTypedTable, inferRawFields, sampleRawColumn, typedTableInfo } from "./csv";
import { exec, getDb, query } from "./duckdb";
import { ensureRawTable } from "./rawTable";
import { readDataSnapshot, storedSourceDeps } from "./storedFiles";
import { exportRawTableAsParquet, exportTypedTableAsParquet } from "./snapshotEngine";
import { fileFormatOf } from "./fileFormats";
import { asUserFile, isSnapshotFile, snapshotMissing, SnapshotTooLargeError, uploadSnapshot } from "./snapshots";
import { isTypedSnapshotFile, readStoredSourceFile, typedSignature, typedSignatureOf, typedSnapshotFileId, uploadTypedSnapshot, usableTypedSnapshot } from "./typedSnapshot";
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
const snapshotGeneration = new Map<string, number>();
/**
 * The data snapshot the loaded rows came from; none while they are a fetched or uploaded copy not stored yet. Only this says
 * which rows are on screen: a server snapshot is adopted (and a typed snapshot labelled) against this, never against the
 * report's snapshot reference.
 */
const loadedHash = new Map<string, string>();

function markBuilt(ds: Pick<DataSource, "id" | "fields">) {
  built.set(ds.id, schemaSignature(ds.fields));
}

const isSnapshotSource = (ds: DataSource): boolean => ds.kind === "csv" || Boolean(ds.sheet?.private && sheetDataCredentials(ds.sheet) === "owner");

const snapshotsInFlight = new Map<string, Promise<void>>();
/** Refused by the server as too large: not exported again until the file is re-attached. */
const snapshotRefused = new Set<string>();
const typedInFlight = new Map<string, Promise<void>>();
const typedGeneration = new Map<string, number>();
const typedTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Gave up this session, so a failing server is not retried on every save. */
const typedFailed = new Set<string>();
/** Stored typed snapshot turned out unreadable: the next save regenerates it even though its signature matches. */
const typedUnusable = new Set<string>();
/** The export blocks queries, so wait for field edits to pause before storing a new typed snapshot. */
const TYPED_SNAPSHOT_DELAY_MS = 3000;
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

/** Runs `job` after everything queued so far, so it never sees a table half-rebuilt. */
function inQueue<T>(job: () => Promise<T>): Promise<T> {
  const result = queue.then(job);
  queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * Typed snapshots are an optimisation: the reference is recorded only once the file is stored, any failure clears it (the
 * report then opens from the data snapshot), and nothing is shown to the user beyond a console warning. Never throws.
 */
function scheduleTypedSnapshot(dsId: string, delayMs = 0): void {
  if (!snapshotsEnabled() || useUiStore.getState().shareViewOnly) return;
  clearTimeout(typedTimers.get(dsId));
  typedTimers.delete(dsId);
  if (delayMs > 0) {
    typedTimers.set(
      dsId,
      setTimeout(() => {
        typedTimers.delete(dsId);
        void makeTypedSnapshot(dsId);
      }, delayMs),
    );
    return;
  }
  void makeTypedSnapshot(dsId);
}

function makeTypedSnapshot(dsId: string): Promise<void> {
  const session = reportSession;
  const start = doc().report.dataSources.find((d) => d.id === dsId);
  const hasPhysicalFields = start?.fields.some((f) => !isCalculatedField(f));
  if (!snapshotsEnabled() || !start?.snapshot || !hasPhysicalFields || !isSnapshotSource(start)) return Promise.resolve();
  // Rebuilding or reloading: whatever finishes that schedules a fresh run. A data snapshot being made: it schedules ours.
  if (status().sources[dsId]?.state !== "ready" || snapshotsInFlight.has(dsId)) return Promise.resolve();
  // The typed table is labelled with the data it was built from: rows not loaded from the recorded snapshot get no typed snapshot.
  const rawHash = loadedHash.get(dsId);
  if (rawHash !== start.snapshot.hash) return Promise.resolve();
  const generation = (typedGeneration.get(dsId) ?? 0) + 1;
  typedGeneration.set(dsId, generation);
  const current = () => session === reportSession && typedGeneration.get(dsId) === generation;
  let schema: string | undefined;
  let signature: string | undefined;
  const clearReference = () => {
    const latest = doc().report.dataSources.find((d) => d.id === dsId);
    if (!latest?.snapshot?.typed) return;
    const { typed: _stale, ...bare } = latest.snapshot;
    doc().setDataSourceSnapshot(dsId, bare);
    flushAutosave();
  };
  const done = (async () => {
    try {
      // Edited and then undone before the run came round: the stored typed snapshot already is this table.
      const builtNow = built.get(dsId);
      if (builtNow !== undefined && !typedUnusable.has(dsId) && start.snapshot?.typed?.signature === (await typedSignatureOf(builtNow))) return;
      const hash = await uploadTypedSnapshot(
        { id: dsId, name: start.name },
        {
          exportParquet: () =>
            inQueue(async () => {
              if (!current() || loadedHash.get(dsId) !== rawHash) throw new Error("Typed snapshot superseded");
              schema = built.get(dsId);
              if (schema === undefined) throw new Error("The typed table is not built.");
              signature = await typedSignatureOf(schema);
              const fields = doc().report.dataSources.find((d) => d.id === dsId)?.fields;
              const statsFields = hasRawTable(dsId) && fields && schemaSignature(fields) === schema ? fields : undefined;
              // The raw header it records is the file's: placeholder columns would hide a "columns differ" notice on reopen.
              const columns = fileColumns(dsId);
              return exportTypedTableAsParquet(dsId, { signature, rawHash, ...(columns && { columns }) }, statsFields);
            }),
          store: (file) => (current() ? storeFile(typedSnapshotFileId(dsId), file) : Promise.reject(new Error("Typed snapshot superseded"))),
          limitMb: snapshotLimitMb(),
        },
      );
      if (!current()) return;
      const latest = doc().report.dataSources.find((d) => d.id === dsId);
      // Changed while uploading: a later run covers it.
      if (!latest?.snapshot || latest.snapshot.hash !== rawHash || built.get(dsId) !== schema) return;
      doc().setDataSourceSnapshot(dsId, { ...latest.snapshot, typed: { hash, signature: signature! } });
      typedUnusable.delete(dsId);
      flushAutosave();
    } catch (e) {
      if (!current()) return;
      typedFailed.add(dsId);
      console.warn("[querycast] typed snapshot not stored; reports open from the data snapshot:", e);
      clearReference();
    } finally {
      if (typedGeneration.get(dsId) === generation) typedInFlight.delete(dsId);
    }
  })();
  typedInFlight.set(dsId, done);
  return done;
}

/** Runs only on an author's save, so merely opening a report never writes. */
async function upgradeTypedSnapshots(): Promise<void> {
  if (!snapshotsEnabled()) return;
  for (const ds of doc().report.dataSources) {
    if (!ds.snapshot || !isSnapshotSource(ds) || status().sources[ds.id]?.state !== "ready") continue;
    if (typedFailed.has(ds.id) || typedInFlight.has(ds.id) || typedTimers.has(ds.id) || snapshotsInFlight.has(ds.id)) continue;
    const schema = built.get(ds.id);
    if (schema === undefined || !typedTableInfo(ds.id)) continue;
    const upToDate = ds.snapshot.typed?.signature === (await typedSignatureOf(schema)) && !typedUnusable.has(ds.id);
    if (!upToDate) scheduleTypedSnapshot(ds.id);
  }
}

function startSnapshot(ds: DataSource): Promise<void> {
  const session = reportSession;
  const generation = (snapshotGeneration.get(ds.id) ?? 0) + 1;
  snapshotGeneration.set(ds.id, generation);
  const currentGeneration = () => session === reportSession && snapshotGeneration.get(ds.id) === generation;
  const setSnapshotting = (snapshotting: boolean) => {
    const cur = status().sources[ds.id];
    if (cur) status().setSource(ds.id, { state: cur.state, snapshotting });
  };
  setSnapshotting(true);
  let recorded = false;
  const done = (async () => {
    try {
      const snapshot = await uploadSnapshot(
        { id: ds.id, name: ds.name, rowCount: ds.rowCount ?? 0 },
        { exportParquet: exportRawTableAsParquet, store: (parquet) => currentGeneration() ? storeFile(ds.id, parquet) : Promise.reject(new Error("Snapshot superseded")), limitMb: snapshotLimitMb(), now: () => new Date() },
      );
      if (!currentGeneration()) return;
      doc().setDataSourceSnapshot(ds.id, snapshot);
      loadedHash.set(ds.id, snapshot.hash);
      flushAutosave();
      recorded = true;
      const current = status().sources[ds.id];
      if (current?.snapshotError) status().setSource(ds.id, { ...current, state: current.state, snapshotError: undefined });
    } catch (e) {
      if (!currentGeneration()) return;
      if (e instanceof SnapshotTooLargeError) snapshotRefused.add(ds.id);
      const current = status().sources[ds.id];
      if (current) status().setSource(ds.id, { ...current, state: current.state, snapshotError: message(e) });
      // The old snapshot (if any) no longer matches the data on screen: do not leave a stale reference behind.
      doc().setDataSourceSnapshot(ds.id, undefined);
    } finally {
      if (snapshotGeneration.get(ds.id) === generation) {
        snapshotsInFlight.delete(ds.id);
        if (session === reportSession) setSnapshotting(false);
        // Not gated on `session`: recording the reference above is a document change, which in a session with no edits yet
        // counts as "a report was loaded".
        if (recorded) scheduleTypedSnapshot(ds.id);
      }
    }
  })();
  snapshotsInFlight.set(ds.id, done);
  return done;
}

function keepAttachedData(ds: DataSource, file: File): void {
  if (isSnapshotFile(file) || useUiStore.getState().shareViewOnly) return;
  if (!snapshotsEnabled() || !isSnapshotSource(ds)) {
    cacheFile(ds.id, file);
    return;
  }
  snapshotRefused.delete(ds.id);
  typedFailed.delete(ds.id);
  typedUnusable.delete(ds.id);
  void startSnapshot(ds);
}

export function snapshotUnsnapshottedSources(): Promise<void> {
  if (useUiStore.getState().shareViewOnly) return Promise.resolve();
  void upgradeTypedSnapshots().catch(() => undefined);
  return snapshotMissing(doc().report.dataSources, {
    snapshotsEnabled: snapshotsEnabled(),
    isEligible: (ds) => isSnapshotSource(ds) && !snapshotRefused.has(ds.id),
    isLoaded: (ds) => status().sources[ds.id]?.state === "ready",
    pending: (ds) => snapshotsInFlight.get(ds.id),
    snapshot: startSnapshot,
  });
}

/** A workbook with several sheets asks which one to read first; cancelling adds nothing. */
export async function addFile(picked: File, opts: { openEditor?: boolean } = {}): Promise<string | undefined> {
  const file = asUserFile(picked);
  if (fileFormatOf(file).id !== "excel") return addSource(file.name, async () => file, {}, opts);
  const { listWorkbookSheets } = await import("./xlsx");
  // A workbook that cannot be read fails while loading instead, where the error shows like any other file's.
  const sheets = await listWorkbookSheets(file).catch(() => []);
  if (sheets.length < 2) return addSource(file.name, async () => file, {}, opts);
  const sheet = await chooseWorkbookSheet(file.name, sheets);
  if (sheet === null) return undefined;
  const name = `${file.name.replace(/\.[^.]+$/, "")} (${sheet})`;
  return addSource(file.name, async () => file, { name, workbookSheet: sheet }, opts);
}

export function addSampleData(rows: number): Promise<string | undefined> {
  return sampleGuard.run("sample", () =>
    addSource(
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
    addSource(SAMPLE_REPORT_NAME, sampleOrdersFile, { name: "Sample orders" }, { openEditor: false, layOut: layOutSampleReport }).then((id) => {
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
  return addSource(
    label,
    async () => sheetFile(await fetchSheetCsv(sheet, { fetchImpl: opts.fetchImpl, accessToken: opts.accessToken })),
    identity,
    opts,
  );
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
      sheetDataCredentials(ds.sheet) === "owner" &&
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
      if (result.snapshot) await adoptServerSnapshot(dsId, result.snapshot);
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

/**
 * A report never records a snapshot against rows that are not its rows, so the server's snapshot is attached here first
 * unless the loaded rows came from it. The server never builds typed snapshots; this browser does.
 */
async function adoptServerSnapshot(dsId: string, server: ServerSnapshot): Promise<void> {
  const stillOpen = sameReport();
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds) return;
  const snapshot = { hash: server.hash, rowCount: server.rowCount, createdAt: server.asOf };
  if (loadedHash.get(dsId) !== server.hash) {
    const file = await readDataSnapshot(doc().report, { id: dsId, snapshot });
    if (!file) throw new Error("The refreshed data could not be downloaded. Try again.");
    if (!stillOpen()) return;
    await attachFile({ ...ds, snapshot }, file);
    const after = status().sources[dsId];
    if (after?.error || after?.state === "needs-file") throw new Error(after.error ?? "The refreshed data could not be opened.");
    if (loadedHash.get(dsId) !== server.hash) throw new Error("The refreshed data could not be opened.");
  }
  if (!stillOpen() || !doc().report.dataSources.some((d) => d.id === dsId)) return;
  const current = doc().report.dataSources.find((d) => d.id === dsId);
  const typed = current?.snapshot?.hash === server.hash ? current.snapshot.typed : undefined;
  doc().setDataSourceSnapshot(dsId, { ...snapshot, ...(typed && { typed }) });
  doc().setDataSourceRowCount(dsId, server.rowCount);
  flushAutosave();
  if (!typed) scheduleTypedSnapshot(dsId);
}

async function refreshThroughServer(dsId: string, interactive: boolean, hadData: boolean): Promise<RefreshSheetOutcome> {
  const stillOpen = sameReport();
  const reportId = librarySession.activeId();
  const finish = (result: SourceRefreshResult) => {
    if (!stillOpen()) return;
    const cur = status().sources[dsId];
    status().setSource(dsId, { state: cur?.state ?? "ready", refreshingSheet: false, ...(interactive && hadData ? { refreshSheetResult: result } : {}) });
    if (interactive && hadData) {
      scheduleFeedbackClear(`sheet:${dsId}`, () => {
        const latest = status().sources[dsId];
        if (stillOpen() && latest?.refreshSheetResult === result) status().setSource(dsId, { state: latest.state, refreshSheetResult: undefined });
      });
    }
  };
  if (!reportId) return null;
  const result = await refreshBoundSheet(googleConnectionDeps(), reportId, dsId);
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
  try {
    await adoptServerSnapshot(dsId, result.snapshot);
  } catch (e) {
    finish({ kind: "error", message: message(e) });
    return { ok: false, error: message(e) };
  }
  useBoundSources.getState().update(dsId, { refreshing: false, pendingUpdate: null, failure: undefined });
  finish(result.outcome === "unchanged" ? { kind: "ok", message: "Already up to date" } : { kind: "ok", rowCount: result.snapshot.rowCount });
  return { ok: true, rowCount: result.snapshot.rowCount };
}

const updateBoundGuard = createInFlightGuard();

export type ApplyBoundUpdatesResult = { updated: number; asOf: string | null };

/**
 * Keeps the current page, control values, drill state and cross-filters intact because snapshot and row-count patches
 * never bump `loadEpoch`.
 */
export function applyBoundUpdates(): Promise<ApplyBoundUpdatesResult> {
  return updateBoundGuard.run("bound-update", async () => {
    const stillOpen = sameReport();
    const bound = useBoundSources.getState().bound;
    const targets = Object.entries(bound)
      .filter(([, state]) => state.pendingUpdate !== null)
      .map(([dsId, state]) => ({ dsId, pending: state.pendingUpdate! }));
    let updated = 0;
    let latestAsOf: string | null = null;
    for (const { dsId, pending } of targets) {
      if (!stillOpen()) return { updated, asOf: latestAsOf };
      const ds = doc().report.dataSources.find((d) => d.id === dsId);
      if (!ds) continue;
      const asOf = pending.asOf ?? new Date().toISOString();
      if (loadedHash.get(dsId) !== pending.hash) {
        const placeholder = { hash: pending.hash, rowCount: ds.rowCount ?? 0, createdAt: asOf };
        const file = await readDataSnapshot(doc().report, { id: dsId, snapshot: placeholder });
        if (!file) throw new Error("Couldn't load the new data. Try again.");
        if (!stillOpen()) return { updated, asOf: latestAsOf };
        await attachFile({ ...ds, snapshot: placeholder }, file);
        if (!stillOpen()) return { updated, asOf: latestAsOf };
        const after = status().sources[dsId];
        if (after?.error || after?.state === "needs-file" || loadedHash.get(dsId) !== pending.hash) throw new Error("Couldn't load the new data. Try again.");
      }
      if (!stillOpen()) return { updated, asOf: latestAsOf };
      const current = doc().report.dataSources.find((d) => d.id === dsId);
      if (!current) continue;
      const rowCount = current.rowCount ?? ds.rowCount ?? 0;
      const typed = current.snapshot?.hash === pending.hash ? current.snapshot.typed : undefined;
      doc().setDataSourceSnapshot(dsId, { hash: pending.hash, rowCount, createdAt: asOf, ...(typed && { typed }) });
      if (useUiStore.getState().mode === "edit" && !useUiStore.getState().shareViewOnly) {
        flushAutosave();
        if (!typed) scheduleTypedSnapshot(dsId);
      }
      // Only clear if an even newer hash didn't arrive while this one was downloading.
      if (useBoundSources.getState().bound[dsId]?.pendingUpdate?.hash === pending.hash) {
        useBoundSources.getState().update(dsId, { pendingUpdate: null });
      }
      updated++;
      if (!latestAsOf || Date.parse(asOf) >= Date.parse(latestAsOf)) latestAsOf = asOf;
    }
    return { updated, asOf: latestAsOf };
  });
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

async function addSource(
  label: string,
  getFile: () => Promise<File>,
  identity: Parameters<typeof loadCsv>[3],
  opts: { openEditor?: boolean; layOut?: (draft: Report, dataSourceId: string) => void },
): Promise<string | undefined> {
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
    const file = await getFile();
    await ensureEngine();
    const ds = await loadCsv(
      id,
      file,
      (phase) => {
        if (session === reportSession) status().setSource(id, { state: "loading", phase });
      },
      identity,
    );
    if (session !== reportSession) {
      status().removeSource(id);
      return undefined;
    }
    markBuilt(ds);
    let finalDs = ds;
    let snapshotError: string | undefined;
    if (shouldCacheSourceFile(ds, libraryMode()) && snapshotsEnabled() && isSnapshotSource(ds)) {
      snapshotRefused.delete(ds.id);
      status().setSource(id, { state: "loading", phase: "saving" });
      try {
        const reportWithDs = { ...doc().report, dataSources: [...doc().report.dataSources, ds] };
        const snapshot = await uploadSnapshot(
          { id: ds.id, name: ds.name, rowCount: ds.rowCount ?? 0 },
          {
            exportParquet: exportRawTableAsParquet,
            store: (parquet) =>
              session === reportSession ? storeFile(ds.id, parquet, reportWithDs) : Promise.reject(new Error("Snapshot superseded")),
            limitMb: snapshotLimitMb(),
            now: () => new Date(),
          },
        );
        if (session !== reportSession) {
          status().removeSource(id);
          return undefined;
        }
        finalDs = { ...ds, snapshot };
      } catch (e) {
        if (session !== reportSession) {
          status().removeSource(id);
          return undefined;
        }
        if (e instanceof SnapshotTooLargeError) snapshotRefused.add(ds.id);
        snapshotError = message(e);
      }
      addToReport(finalDs);
      flushAutosave();
    } else {
      addToReport(finalDs);
      if (shouldCacheSourceFile(finalDs, libraryMode())) cacheFile(finalDs.id, file);
      flushAutosave();
    }
    if (finalDs.snapshot) loadedHash.set(id, finalDs.snapshot.hash);
    status().bumpVersion(id);
    status().setSource(id, { state: "ready", error: undefined, phase: undefined, snapshotError });
    typedFailed.delete(id);
    typedUnusable.delete(id);
    if (finalDs.snapshot) scheduleTypedSnapshot(id);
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
    if (!ds?.sheet?.private || sheetDataCredentials(ds.sheet) !== "owner" || libraryMode() !== "server" || !googleConnectOffered()) {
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
      if (result.snapshot) await adoptServerSnapshot(dsId, result.snapshot);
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

export function changeSheetCredentials(id: string, credentials: "owner" | "viewer"): void {
  const ds = doc().report.dataSources.find((source) => source.id === id);
  if (!ds?.sheet?.private || sheetDataCredentials(ds.sheet) === credentials) return;
  if (isBoundSource(id) && !canRebindSource(id)) return;
  snapshotGeneration.set(id, (snapshotGeneration.get(id) ?? 0) + 1);
  typedGeneration.set(id, (typedGeneration.get(id) ?? 0) + 1); // a typed snapshot being made is of the owner's data too
  clearTimeout(typedTimers.get(id));
  typedTimers.delete(id);
  doc().setSheetCredentials(id, credentials);
  if (libraryMode() !== "server") return;
  if (credentials === "viewer") {
    // Viewer's data is never kept on the server: neither the data snapshot nor the typed one derived from it.
    unbindFromServer(id);
    void librarySession.deleteFile(id);
    void librarySession.deleteFile(typedSnapshotFileId(id));
    void refreshSheet(id);
  } else if (["ready", "rebuilding"].includes(status().sources[id]?.state ?? "")) {
    // If the server cannot keep it up to date, this browser stores the rows it has as the snapshot.
    void bindToServer(id)
      // Only the kind of error: never a server answer or the sheet's name.
      .catch((e) => console.warn("[querycast] binding the sheet to the server failed:", e instanceof Error ? e.name : typeof e))
      .then(() => {
        const updated = doc().report.dataSources.find((source) => source.id === id);
        if (updated && !isBoundSource(id) && sheetDataCredentials(updated.sheet!) === "owner") {
          keepAttachedData(updated, new File([], "sheet.csv", { type: "text/csv" }));
        }
      });
  }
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
    // A bound source refreshes through the server, on the owner's credential, never through this browser.
    if (isBoundSource(dsId) && !normalized.tab) {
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
      // If refreshing an owner's-credentials private sheet triggered a server re-snapshot, wait for it so feedback covers it.
      const pendingSnapshot = snapshotsInFlight.get(dsId);
      if (pendingSnapshot) await pendingSnapshot;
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
  const ownerSnapshot = libraryMode() === "server" && ds.sheet?.private && sheetDataCredentials(ds.sheet) === "owner";
  if (ds.sheet?.private && !ownerSnapshot) preloadGoogleClients();
  if (cached) await attachFile(ds, cached);
  else status().setSource(ds.id, { state: "needs-file" });
  if (ownerSnapshot) return;
  const normalized = typeof opts === "function" ? { fetchImpl: opts } : (opts ?? {});
  await refreshSheet(ds.id, { ...normalized, interactive: false });
}

// A source opened from a typed snapshot has no raw table; editors preload it once the report settles so it never holds up a
// first paint. Keyed by report id, not `reportSession`: that also moves on row-count and snapshot-reference patches while the
// history is empty, which would cancel a warmup for no reason.
const warmups = new Map<string, string>();
const WARMUP_QUIET_MS = 300;
/** A source that never leaves "none" (a bug elsewhere) must not keep editors waiting for ever. */
const WARMUP_MAX_WAIT_MS = 30_000;

function reportSettled(): boolean {
  if (Object.values(useQueryStore.getState().entries).some((entry) => entry.status === "loading")) return false;
  const sources = status().sources;
  return doc().report.dataSources.every((ds) => {
    const source = sources[ds.id];
    const state = source?.state ?? "none";
    // A live sheet with no cached copy reads as needs-file while its first fetch runs: that is still opening.
    if (state === "needs-file" && source?.refreshingSheet) return false;
    return state !== "none" && state !== "loading" && state !== "rebuilding";
  });
}

function whenReportSettles(quietMs = WARMUP_QUIET_MS): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cap = setTimeout(() => done(), WARMUP_MAX_WAIT_MS);
    const done = () => {
      clearTimeout(timer);
      clearTimeout(cap);
      unsubscribeQueries();
      unsubscribeStatus();
      unsubscribeDocument();
      resolve();
    };
    const check = () => {
      clearTimeout(timer);
      if (reportSettled()) timer = setTimeout(done, quietMs);
    };
    const unsubscribeQueries = useQueryStore.subscribe(check);
    const unsubscribeStatus = useDataStatus.subscribe(check);
    const unsubscribeDocument = useDocumentStore.subscribe(check); // a source still opening may be removed
    check();
  });
}

function warmupWanted(dsId: string, reportId: string): boolean {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  return (
    ds !== undefined &&
    !isLiveSource(ds) &&
    doc().report.id === reportId &&
    useUiStore.getState().mode === "edit" &&
    !hasRawTable(dsId) &&
    status().sources[dsId]?.state === "ready"
  );
}

function scheduleRawWarmup(dsId: string): void {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds || isLiveSource(ds)) return;
  const reportId = doc().report.id;
  if (useUiStore.getState().mode !== "edit" || hasRawTable(dsId) || warmups.get(dsId) === reportId) return;
  warmups.set(dsId, reportId);
  void whenReportSettles().then(() => {
    if (warmups.get(dsId) === reportId) warmups.delete(dsId);
    if (!warmupWanted(dsId, reportId)) return;
    queue = queue
      .then(() => (warmupWanted(dsId, reportId) ? ensureRawTable(dsId) : undefined))
      .catch((e) => console.warn("[querycast] original columns not preloaded; they load when first needed:", e));
  });
}

export function warmRawTables(): void {
  for (const ds of doc().report.dataSources) {
    if (!isLiveSource(ds) && status().sources[ds.id]?.state === "ready") scheduleRawWarmup(ds.id);
  }
}

export function attachFile(ds: DataSource, file: File): Promise<void> {
  return attachFileGuard.run(ds.id, () => {
    const session = reportSession;
    if (status().sources[ds.id]?.state === "loading") return queue;
    status().setSource(ds.id, { state: "loading", fileName: file.name, phase: "reading", startedAt: Date.now() });
    queue = queue.then(async () => {
      if (session !== reportSession) return;
      // A fresh attach is a fresh start for the typed snapshot too: a run waiting on edits is for data that is being replaced.
      clearTimeout(typedTimers.get(ds.id));
      typedTimers.delete(ds.id);
      typedFailed.delete(ds.id);
      typedUnusable.delete(ds.id);
      try {
        // Opening a stored source with a typed snapshot that matches its fields, but given its data snapshot: the typed file could
        // not be read (gone, e.g. a restored version whose typed file was collected). Have the next save replace it.
        if (isSnapshotFile(file) && !isTypedSnapshotFile(file) && (await usableTypedSnapshot(ds))) typedUnusable.add(ds.id);
        await ensureEngine();
        const { warning, rowCount } = await (isTypedSnapshotFile(file) ? attachWithTypedSnapshot(ds, file, session) : attachWithSavedFields(ds, file, session));
        if (session !== reportSession) return;
        // The row total of the fresh copy (a refreshed sheet may have grown or shrunk) is data, not an undo step.
        doc().setDataSourceRowCount(ds.id, rowCount);
        markBuilt(ds);
        // A stored snapshot (or the typed one made from it) is the snapshot `ds` names; a fetched or uploaded copy is none yet.
        if (isSnapshotFile(file) && ds.snapshot) loadedHash.set(ds.id, ds.snapshot.hash);
        else loadedHash.delete(ds.id);
        const source = doc().report.dataSources.find((item) => item.id === ds.id);
        if (source && shouldCacheSourceFile(source, libraryMode())) keepAttachedData({ ...source, rowCount }, file);
        status().bumpVersion(ds.id);
        useQueryStore.getState().invalidateAll();
        status().setSource(ds.id, { state: "ready", warning, error: undefined, phase: undefined });
        const current = doc().report.dataSources.find((source) => source.id === ds.id);
        if (current && current.fields !== ds.fields) scheduleRebuild(ds.id);
        scheduleRawWarmup(ds.id); // opened from a typed snapshot in edit mode: load the raw table once the widgets have their data
      } catch (e) {
        loadedHash.delete(ds.id);
        if (session === reportSession) status().setSource(ds.id, { state: "needs-file", error: message(e) });
      }
    }).catch(() => {});
    return queue;
  });
}

/** Header case alone is no difference: attaching matches names ignoring case. */
function columnsWarning(columns: readonly string[], savedNames: ReadonlySet<string>): string | undefined {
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

const savedColumnNames = (ds: DataSource) => new Set(ds.fields.filter((field) => !isCalculatedField(field)).map((field) => field.sourceName));

async function attachWithTypedSnapshot(
  ds: DataSource,
  file: File,
  session: number,
): Promise<{ warning: string | undefined; rowCount: number }> {
  try {
    const typed = ds.snapshot?.typed;
    if (!typed || !ds.snapshot) throw new Error("The report has no typed snapshot for this source.");
    if (typed.signature !== (await typedSignature(ds.fields))) throw new Error("The typed snapshot was built from other field types.");
    if (session === reportSession) status().setSource(ds.id, { state: "loading", phase: "building" });
    const { rowCount, columns } = await attachTypedSnapshot(ds, file, { signature: typed.signature, rawHash: ds.snapshot.hash });
    return { warning: columnsWarning(columns, savedColumnNames(ds)), rowCount };
  } catch (e) {
    console.warn("[querycast] typed snapshot not used; opening the data snapshot instead:", e);
    typedUnusable.add(ds.id);
    const raw = await readDataSnapshot(doc().report, ds);
    if (!raw) throw new Error("This source's stored data could not be opened. Re-attach the file.");
    return attachWithSavedFields(ds, raw, session);
  }
}

export function readStoredSource(report: Pick<Report, "id">, ds: DataSource): Promise<File | null> {
  if (libraryMode() !== "server") return readCachedFile(report, ds.id);
  return readStoredSourceFile(ds, storedSourceDeps(report));
}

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

export type RefreshFieldsData = "fetched" | "reloaded" | "last-copy";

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
async function inferWithRawTable(dsId: string): Promise<Field[]> {
  await ensureRawTable(dsId);
  const placeholders = currentPlaceholders(dsId);
  return (await inferRawFields(dsId)).filter((field) => !placeholders.has(field.sourceName));
}

/**
 * "Refresh fields" infers from the source's current data: a bound source's recorded snapshot (read again if not loaded), an
 * unbound sheet fetched first, anything else the rows already loaded (`undefined`: nothing to wait for).
 */
function currentDataForFields(dsId: string): Promise<RefreshFieldsData> | undefined {
  const ds = doc().report.dataSources.find((d) => d.id === dsId);
  if (!ds) return undefined;
  if (isBoundSource(dsId) && ds.snapshot) {
    const snapshot = ds.snapshot;
    if (loadedHash.get(dsId) === snapshot.hash) return undefined;
    return (async () => {
      const file = await readDataSnapshot(doc().report, ds);
      if (!file) throw new Error("This source's stored data could not be read back. Try Refresh now.");
      // A Refresh now that landed meanwhile loaded and recorded a newer snapshot: those rows are current, not these.
      if (doc().report.dataSources.find((d) => d.id === dsId)?.snapshot?.hash !== snapshot.hash) return "reloaded" as const;
      await attachFile(ds, file);
      if (loadedHash.get(dsId) !== snapshot.hash) throw new Error(status().sources[dsId]?.error ?? "This source's stored data could not be opened.");
      return "reloaded" as const;
    })();
  }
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
      const inferred = await (opts.infer ?? inferWithRawTable)(ds.id);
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
      await ensureRawTable(ds.id);
      sample = await sampleRawColumn(ds.id, field.sourceName, ds.rowCount ?? 0);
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

/** Saves a never-saved report first so the binding has an authoritative report row. */
export async function addBigQuerySource(
  ref: ParsedBigQueryRef,
  opts: { name?: string; openEditor?: boolean } = {},
): Promise<AddBigQueryOutcome> {
  if (libraryMode() !== "server" || !googleConnectOffered()) {
    throw new Error("BigQuery requires a server with Google connection enabled.");
  }
  const stillOpen = sameReport();
  let reportId = librarySession.activeId();
  if (!reportId) {
    const saved = await librarySession.save(doc().report);
    if (!saved.ok) throw new Error(saved.error || "Could not save the report before connecting BigQuery.");
    reportId = librarySession.activeId();
    if (!reportId) throw new Error("Could not save the report before connecting BigQuery.");
  }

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

/** Saves a never-saved report first so the binding has an authoritative report row. */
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
  // A live source has no local DuckDB table: field edits only change the spec/SQL on the server.
  if (!ds || isLiveSource(ds)) return;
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
    await ensureRawTable(dsId); // a source opened from a typed snapshot reads its data snapshot back now
    try {
      await rebuildTypedTable(ds);
    } catch (e) {
      // A field whose column the file lacks (an undone Refresh fields on a raw table read back from the data snapshot)
      // comes back as a NULL column, as on attach.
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
    // The stored typed snapshot no longer matches these fields: replace it once the edits settle.
    scheduleTypedSnapshot(dsId, TYPED_SNAPSHOT_DELAY_MS);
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
      // Another report (a copy keeps the source ids): nothing it names is loaded until its sources are attached.
      loadedHash.clear();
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
