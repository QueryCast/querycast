import { referencedFileIds } from "../document/images";
import type { Report } from "../document/types";
import { parseReport, serializeReport } from "../document/serialize";
import { formatSaveError } from "../persistence/autosave";
import type { FileRepository, ReportRepository, SaveResult, StoredReport } from "../persistence/repositories";
import type { UnsavedBuffer } from "../persistence/unsavedBuffer";

// Links the open report to storage through one serialized queue; new reports stay out of the library until first saved.
export type SaveStatus = "saved" | "saving" | "offline" | "error";

export type SessionSaveResult =
  | { ok: true }
  | { ok: false; error: string; reason?: Extract<SaveResult, { ok: false }>["reason"]; retryable?: boolean; currentRev?: number };

export type SaveConflict = { currentRev: number };

export type RestoreResult = { ok: true; stored: StoredReport } | { ok: false; error: string };

export type ReportSession = {
  activate(stored: StoredReport | null): void;
  activeId(): string | null;
  save(report: Report): Promise<SessionSaveResult>;
  replay(): Promise<SessionSaveResult | null>;
  recover(stored: StoredReport): Promise<StoredReport | null>;
  recoverOffline(id: string): Promise<StoredReport | null>;
  status(): SaveStatus;
  subscribeStatus(listener: (status: SaveStatus) => void): () => void;
  conflict(): SaveConflict | null;
  subscribeConflict(listener: (conflict: SaveConflict | null) => void): () => void;
  reload(): Promise<StoredReport | null>;
  /** Restores a server version as the newest revision and adopts it, as `reload` does. */
  restore(versionId: string): Promise<RestoreResult>;
  saveAsCopy(report: Report): Promise<{ ok: true; id: string } | { ok: false; error: string }>;
  cacheFile(report: Report, fileId: string, file: File): Promise<void>;
  readFile(report: Pick<Report, "id">, fileId: string): Promise<File | null>;
  deleteFile(fileId: string): Promise<void>;
  pruneFiles(getReport: () => Report): Promise<void>;
  flushOnUnload(report: Report): void;
};

const CONFLICT_MESSAGE = "This report was changed elsewhere.";
const MISSING_MESSAGE = "This report no longer exists: it was deleted in another tab. Export it to keep a copy.";

function saveError(result: Extract<SaveResult, { ok: false }>): string {
  switch (result.reason) {
    case "conflict":
      return CONFLICT_MESSAGE;
    case "not-found":
      return MISSING_MESSAGE;
    case "error":
      return result.error;
  }
}

export type ReportSessionDeps = {
  reports: ReportRepository;
  files: FileRepository;
  buffer: UnsavedBuffer;
  retryDelayMs?: (attempt: number) => number;
  onBackgroundResult?: (result: SessionSaveResult) => void;
};

const defaultRetryDelay = (attempt: number) => Math.min(2000 * 2 ** attempt, 30_000);

export function createReportSession(deps: ReportSessionDeps): ReportSession {
  const { reports, files, buffer } = deps;
  const retryDelayMs = deps.retryDelayMs ?? defaultRetryDelay;
  let id: string | null = null;
  let rev = 0;
  let canManage = true;
  let epoch = 0;
  let pending = 0;
  let tail: Promise<unknown> = Promise.resolve();
  let status: SaveStatus = "saved";
  const listeners = new Set<(status: SaveStatus) => void>();
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;
  let conflict: SaveConflict | null = null;
  const conflictListeners = new Set<(conflict: SaveConflict | null) => void>();
  let confirmedFileIds = new Set<string>();
  /** Images added since the last save the server accepted. */
  const addedImages = new Map<string, File>();

  function setConflict(next: SaveConflict | null) {
    if (conflict?.currentRev === next?.currentRev) return;
    conflict = next;
    for (const listener of [...conflictListeners]) listener(next);
  }

  function setStatus(next: SaveStatus) {
    if (status === next) return;
    status = next;
    for (const listener of [...listeners]) listener(next);
  }

  function cancelRetry() {
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    retryAttempt = 0;
  }

  function scheduleRetry() {
    if (retryTimer !== null) return;
    const forEpoch = epoch;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (forEpoch !== epoch) return;
      retryAttempt++;
      void replay().then((result) => result && deps.onBackgroundResult?.(result));
    }, retryDelayMs(retryAttempt));
  }

  async function serverHolds(reportId: string, report: Report): Promise<StoredReport | null> {
    try {
      const stored = await reports.get(reportId);
      const mine = parseReport(serializeReport({ ...report, id: reportId }));
      if (stored && mine.ok && serializeReport(stored.report) === serializeReport(mine.report)) return stored;
    } catch {
    }
    return null;
  }

  async function commit(reportId: string, report: Report, started: number, fromBuffer: boolean): Promise<SessionSaveResult> {
    setStatus("saving");
    try {
      // First thing, and synchronously started: a save from `pagehide` has to reach IndexedDB before the page goes.
      if (!fromBuffer) await buffer.put(reportId, report, rev).catch(() => undefined);
      let result = await reports.save(reportId, report, rev);
      if (!result.ok && result.reason === "conflict") {
        const held = await serverHolds(reportId, report);
        if (held) result = { ok: true, summary: held };
      }
      if (started === epoch && result.ok) {
        rev = result.summary.rev;
        confirmedFileIds = referencedFileIds(report);
        for (const fileId of confirmedFileIds) addedImages.delete(fileId);
      }
      if (result.ok) {
        if (started === epoch) {
          cancelRetry();
          setConflict(null);
          setStatus("saved");
        }
        await buffer.delete(reportId).catch(() => undefined);
        return { ok: true };
      }
      if (started !== epoch) return { ok: false, error: saveError(result), reason: result.reason };
      if (result.reason === "error" && result.retryable !== false) {
        setStatus("offline");
        scheduleRetry();
        return { ok: false, error: result.error, reason: "error" };
      }
      cancelRetry();
      setStatus("error");
      if (result.reason === "conflict") {
        setConflict({ currentRev: result.currentRev });
        return { ok: false, error: saveError(result), reason: "conflict", currentRev: result.currentRev };
      }
      if (result.reason === "not-found") return { ok: false, error: saveError(result), reason: "not-found" };
      return { ok: false, error: result.error, reason: "error", retryable: false };
    } catch (err) {
      if (started === epoch) setStatus("error");
      return { ok: false, error: formatSaveError(err) };
    }
  }

  /**
   * `saveCopy` brings only what the saved report uses, and someone with an edit link can't read back the rest. So images
   * this change added come from memory, and data it added is asked for again, as when importing a report.
   */
  async function withNewFiles(report: Report, copyId: string): Promise<Report> {
    const copied = (await reports.get(copyId))?.report;
    for (const [fileId, file] of addedImages) {
      if (referencedFileIds(report).has(fileId)) await files.put(copyId, fileId, file);
    }
    const copiedData = new Map(copied?.dataSources.map((source) => [source.id, source.snapshot]));
    return {
      ...report,
      dataSources: report.dataSources.map((source) => {
        const { snapshot, ...withoutData } = source;
        const held = copiedData.get(source.id);
        if (!snapshot || held?.hash === snapshot.hash) return source;
        // A linked sheet may have refreshed since: the copy holds its latest data.
        return source.sheet && held ? { ...source, snapshot: held } : withoutData;
      }),
    };
  }

  function replay(): Promise<SessionSaveResult | null> {
    return enqueue(async () => {
      const started = epoch;
      if (id === null) return null;
      const reportId = id;
      let change;
      try {
        change = await buffer.get(reportId);
      } catch {
        return null;
      }
      if (!change || started !== epoch) return null;
      return commit(reportId, change.report, started, true);
    });
  }

  // Starts synchronously when idle so a pagehide save reaches IndexedDB before unload.
  function enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = pending === 0 ? op() : tail.then(op);
    pending++;
    const done = run.finally(() => {
      pending--;
    });
    tail = done.catch(() => undefined);
    return done;
  }

  async function adoptCurrent(reportId: string): Promise<StoredReport | null> {
    let current: StoredReport | null;
    try {
      current = await reports.get(reportId);
    } catch {
      return null;
    }
    if (!current) return null;
    await buffer.delete(reportId).catch(() => undefined);
    epoch++;
    cancelRetry();
    rev = current.rev;
    if (current.access !== undefined) canManage = current.access.manage;
    confirmedFileIds = referencedFileIds(current.report);
    addedImages.clear();
    setConflict(null);
    setStatus("saved");
    return current;
  }

  async function ensureStored(report: Report): Promise<string> {
    if (id !== null) return id;
    const started = epoch;
    const stored = await reports.create(report);
    if (started === epoch) {
      id = stored.id;
      rev = stored.rev;
      confirmedFileIds = referencedFileIds(stored.report);
    }
    return stored.id;
  }

  return {
    activate(stored) {
      epoch++;
      cancelRetry();
      id = stored?.id ?? null;
      rev = stored?.rev ?? 0;
      canManage = stored?.access?.manage ?? true;
      confirmedFileIds = stored ? referencedFileIds(stored.report) : new Set();
      addedImages.clear();
      setConflict(null);
      setStatus("saved");
    },

    activeId: () => id,

    save(report) {
      return enqueue(async () => {
        const started = epoch;
        if (id !== null) return commit(id, report, started, false);
        setStatus("saving");
        try {
          await ensureStored(report);
          if (started === epoch) setStatus("saved");
          return { ok: true };
        } catch (err) {
          if (started === epoch) setStatus("error");
          return { ok: false, error: formatSaveError(err) };
        }
      });
    },

    replay,

    async recover(stored) {
      try {
        const change = await buffer.get(stored.id);
        return change ? { ...stored, report: change.report, name: change.report.name, rev: change.baseRev } : null;
      } catch {
        return null;
      }
    },

    async recoverOffline(reportId) {
      try {
        const change = await buffer.get(reportId);
        if (!change) return null;
        return { id: reportId, name: change.report.name, rev: change.baseRev, createdAt: change.savedAt, updatedAt: change.savedAt, report: { ...change.report, id: reportId } };
      } catch {
        return null;
      }
    },

    status: () => status,

    subscribeStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    conflict: () => conflict,

    subscribeConflict(listener) {
      conflictListeners.add(listener);
      return () => conflictListeners.delete(listener);
    },

    reload() {
      return enqueue(async () => (id === null ? null : adoptCurrent(id)));
    },

    restore(versionId) {
      return enqueue(async (): Promise<RestoreResult> => {
        if (id === null || !reports.restoreVersion) return { ok: false, error: "This report is not in the library." };
        const reportId = id;
        let result: SaveResult;
        try {
          result = await reports.restoreVersion(reportId, versionId, rev);
        } catch (err) {
          return { ok: false, error: formatSaveError(err) };
        }
        if (!result.ok) {
          if (result.reason === "conflict") {
            setStatus("error");
            setConflict({ currentRev: result.currentRev });
          }
          return { ok: false, error: saveError(result) };
        }
        const current = await adoptCurrent(reportId);
        return current ? { ok: true, stored: current } : { ok: false, error: "Restored, but could not load the report. Reload the page." };
      });
    },

    saveAsCopy(report) {
      return enqueue(async () => {
        if (id === null) return { ok: false, error: "This report is not in the library." };
        const original = id;
        let unfinished: string | null = null;
        try {
          const copy = canManage ? await reports.duplicate(original) : await reports.saveCopy(original);
          if (!copy) return { ok: false, error: MISSING_MESSAGE };
          unfinished = copy.id;
          const mine = canManage ? { ...report, name: `${report.name} (copy)` } : { ...(await withNewFiles(report, copy.id)), name: copy.name };
          const saved = await reports.save(copy.id, mine, copy.rev);
          if (!saved.ok) return { ok: false, error: saved.reason === "error" ? saved.error : saveError(saved) };
          unfinished = null;
          await buffer.delete(original).catch(() => undefined);
          setConflict(null);
          return { ok: true, id: copy.id };
        } catch (err) {
          return { ok: false, error: formatSaveError(err) };
        } finally {
          if (unfinished !== null) await reports.delete(unfinished).catch(() => undefined);
        }
      });
    },

    cacheFile(report, fileId, file) {
      const requestedIn = epoch;
      return enqueue(async () => {
        if (requestedIn !== epoch) return;
        if (file.type.startsWith("image/")) addedImages.set(fileId, file);
        const reportId = await ensureStored(report);
        // Ensure the document referencing this file is buffered before the file is registered on the server,
        // so a quick reload recovers the document and never drops the newly registered file.
        if (!confirmedFileIds.has(fileId) && referencedFileIds(report).has(fileId)) {
          await buffer.put(reportId, report, rev).catch(() => undefined);
        }
        await files.put(reportId, fileId, file);
      });
    },

    deleteFile(fileId) {
      const requestedIn = epoch;
      return enqueue(async () => {
        if (requestedIn === epoch && id !== null) await files.delete(id, fileId);
      });
    },

    readFile(report, fileId) {
      return files.get(id ?? report.id, fileId);
    },

    pruneFiles(getReport) {
      return enqueue(async () => {
        if (id === null || conflict !== null || status === "offline" || status === "error") return;
        const reportId = id;
        const referenced = referencedFileIds(getReport());
        const buffered = await buffer.get(reportId).catch(() => undefined);
        if (buffered) {
          for (const fileId of referencedFileIds(buffered.report)) referenced.add(fileId);
        }
        const cached = await files.list(reportId);
        await Promise.all(cached.filter((fileId) => !referenced.has(fileId)).map((fileId) => files.delete(reportId, fileId)));
      });
    },

    flushOnUnload(report) {
      if (id === null) return;
      const reportId = id;
      const baseRev = rev;
      // Bypass the queue so an in-flight upload or slow save cannot block writing to IndexedDB before unload.
      void buffer.put(reportId, report, baseRev).catch(() => undefined);
      void reports.save(reportId, report, baseRev, { keepalive: true }).catch(() => undefined);
    },
  };
}
