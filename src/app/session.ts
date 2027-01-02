import { describeConflicts } from "../document/describeChange";
import { sameValue } from "../document/history";
import { referencedFileIds } from "../document/images";
import { mergeReports, type Prefer } from "../document/merge";
import type { Report } from "../document/types";
import { parseReport, serializeReport } from "../document/serialize";
import { formatSaveError } from "../persistence/autosave";
import type { AiChange, FileRepository, ReportRepository, SaveResult, StoredReport } from "../persistence/repositories";
import type { UnsavedBuffer } from "../persistence/unsavedBuffer";

// Links the open report to storage through one serialized queue; new reports stay out of the library until first saved.
export type SaveStatus = "saved" | "saving" | "offline" | "error";

export type SessionSaveResult =
  | { ok: true }
  | { ok: false; error: string; reason?: Extract<SaveResult, { ok: false }>["reason"]; retryable?: boolean; currentRev?: number };

export type SaveConflict = {
  currentRev: number;
  /** What both sides changed differently. `null` when what this edit was made on isn't known, so nothing can be merged. */
  clashes: string[] | null;
};

/** The report on screen, which may be ahead of the one being saved. */
export type OpenReport = {
  current(): Report;
  /** Shows `merged`: the report on screen with what `remote` changed since `base`. */
  takeIn(base: Report, remote: StoredReport, merged: Report): void;
};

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
  /** Merges what was saved elsewhere into the open report. Returns the AI changes the open report now has or is offered. */
  sync(): Promise<AiChange[] | null>;
  /** Settles what both sides changed one way or the other, keeps everything else from both, and saves. */
  resolveConflict(prefer: Prefer): Promise<SessionSaveResult>;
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
const CLOSED_MESSAGE = "Another report was opened before this one was saved.";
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
  open?: OpenReport;
  retryDelayMs?: (attempt: number) => number;
  onBackgroundResult?: (result: SessionSaveResult) => void;
};

const MERGE_ATTEMPTS = 5;

const defaultRetryDelay = (attempt: number) => Math.min(2000 * 2 ** attempt, 30_000);

export function createReportSession(deps: ReportSessionDeps): ReportSession {
  const { reports, files, buffer } = deps;
  const retryDelayMs = deps.retryDelayMs ?? defaultRetryDelay;
  let id: string | null = null;
  let rev = 0;
  /** The report as saved at `rev`. `null` when that isn't known, so a clash can't be merged. */
  let base: Report | null = null;
  let canManage = true;
  let epoch = 0;
  let pending = 0;
  /** This session's entry in the unsaved buffer, until what is saved catches up with the report. */
  let unsavedKey: string | undefined;
  /** Saves sent without an answer. The server may have any of them, so until it says, the report may not be saved as `base`. */
  let unconfirmed: Report[] = [];
  /** How many times `bringIn` changed the report on screen. */
  let takenIn = 0;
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
    if (sameValue(conflict, next)) return;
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

  const sameContent = (a: Report, b: Report) => {
    const read = parseReport(serializeReport({ ...b, id: a.id }));
    return read.ok && serializeReport(a) === serializeReport(read.report);
  };

  /** What an edit was made on. One that takes back a save still without an answer undoes that save, if it landed. */
  const madeOn = (report: Report) => (base !== null && unconfirmed.length > 0 && sameValue(base, report) ? unconfirmed.at(-1)! : base);

  /** Merges `remote` into the open report. `null` leaves both as they were, with the conflict pending. */
  function bringIn(remote: StoredReport, mine: Report, prefer?: Prefer): Report | null {
    const theirs = { ...remote.report, id: mine.id };
    // Our own save, whose answer never came.
    if (unconfirmed.some((sent) => sameContent(remote.report, sent))) base = theirs;
    if (!base) {
      setConflict({ currentRev: remote.rev, clashes: null });
      return null;
    }
    const { report: merged, conflicts } = mergeReports(base, mine, theirs, prefer);
    if (conflicts.length > 0 && !prefer) {
      setConflict({ currentRev: remote.rev, clashes: describeConflicts(conflicts, [mine, theirs]) });
      return null;
    }
    const before = base;
    unconfirmed = [];
    takenIn++;
    base = theirs;
    rev = remote.rev;
    if (remote.access !== undefined) canManage = remote.access.manage;
    confirmedFileIds = referencedFileIds(theirs);
    deps.open?.takeIn(before, { ...remote, report: theirs }, merged);
    return merged;
  }

  function settled(report: Report) {
    base = report;
    // One sent since, as the page was closing, may still land.
    unconfirmed = unconfirmed.slice(unconfirmed.indexOf(report) + 1);
    confirmedFileIds = referencedFileIds(report);
    for (const fileId of confirmedFileIds) addedImages.delete(fileId);
    cancelRetry();
    setConflict(null);
    setStatus("saved");
  }

  async function commit(reportId: string, given: Report, started: number, heldKey?: string): Promise<SessionSaveResult> {
    let report = given;
    let key = heldKey;
    const clearBuffered = async () => {
      const held = key ?? (started === epoch ? unsavedKey : undefined);
      if (held === undefined) return;
      await buffer.delete(reportId, held).catch(() => undefined);
      if (unsavedKey === held) unsavedKey = undefined;
    };
    try {
      for (let attempt = 1; ; attempt++) {
        if (conflict === null && base !== null && unconfirmed.length === 0 && sameValue(base, report)) {
          settled(report);
          await clearBuffered();
          return { ok: true };
        }
        setStatus("saving");
        // First thing, and synchronously started: a save from `pagehide` has to reach IndexedDB before the page goes.
        if (attempt > 1 || key === undefined) key = await buffer.put(reportId, report, rev, madeOn(report)).catch(() => undefined);
        if (started === epoch) unsavedKey = key;
        if (started === epoch) unconfirmed = [...unconfirmed, report];
        let result = await reports.save(reportId, report, rev);
        if (started === epoch && !result.ok && (result.reason !== "error" || result.retryable === false)) unconfirmed = unconfirmed.filter((sent) => sent !== report);
        if (!result.ok && result.reason === "conflict") {
          const current = await reports.get(reportId).catch(() => null);
          if (current && sameContent(current.report, report)) {
            result = { ok: true, summary: current };
          } else if (current && started === epoch) {
            const merged = attempt < MERGE_ATTEMPTS ? bringIn(current, deps.open?.current() ?? report) : null;
            if (merged) {
              setConflict(null);
              report = merged;
              continue;
            }
          }
        }
        if (result.ok) {
          if (started === epoch) {
            rev = result.summary.rev;
            settled(report);
          }
          // Only the edit just saved: a newer one may have taken its place while this was on its way.
          await clearBuffered();
          return { ok: true };
        }
        if (started !== epoch) return { ok: false, error: saveError(result), reason: result.reason };
        // Not merged and no conflict to show: the current report couldn't be loaded, or kept changing meanwhile.
        const again = result.reason === "conflict" && conflict === null;
        if (again || (result.reason === "error" && result.retryable !== false)) {
          setStatus("offline");
          scheduleRetry();
          return { ok: false, error: saveError(result), reason: "error" };
        }
        cancelRetry();
        setStatus("error");
        if (result.reason === "conflict") {
          return { ok: false, error: saveError(result), reason: "conflict", currentRev: result.currentRev };
        }
        if (result.reason === "not-found") return { ok: false, error: saveError(result), reason: "not-found" };
        return { ok: false, error: result.error, reason: "error", retryable: false };
      }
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
      if (started !== epoch) return null;
      // The entry may be another tab's: what this one has to save is what it shows.
      const mine = deps.open?.current() ?? change?.report;
      if (!mine || (!change && status === "saved")) return null;
      return commit(reportId, mine, started, change && sameContent(change.report, mine) ? change.key : undefined);
    });
  }

  /** For a queued save: `report`, or what is on screen once something was taken in that `report` is too old to have. */
  function latest(report: Report): () => Report {
    const had = takenIn;
    return () => (takenIn === had ? report : (deps.open?.current() ?? report));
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
    unsavedKey = undefined;
    unconfirmed = [];
    cancelRetry();
    rev = current.rev;
    base = current.report;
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
      base = report;
      confirmedFileIds = referencedFileIds(stored.report);
    }
    return stored.id;
  }

  return {
    activate(stored) {
      epoch++;
      unsavedKey = undefined;
      unconfirmed = [];
      cancelRetry();
      id = stored?.id ?? null;
      rev = stored?.rev ?? 0;
      base = stored ? (stored.editedFrom === undefined ? stored.report : stored.editedFrom) : null;
      canManage = stored?.access?.manage ?? true;
      confirmedFileIds = stored ? referencedFileIds(stored.report) : new Set();
      addedImages.clear();
      setConflict(null);
      setStatus("saved");
    },

    activeId: () => id,

    save(given) {
      const started = epoch;
      const mine = latest(given);
      return enqueue(async () => {
        if (started !== epoch) return { ok: false, error: CLOSED_MESSAGE };
        const report = mine();
        if (id !== null) return commit(id, report, started);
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
        if (!change) return null;
        const editedFrom = change.base ?? (change.baseRev === stored.rev ? stored.report : null);
        return { ...stored, report: change.report, name: change.report.name, rev: change.baseRev, editedFrom };
      } catch {
        return null;
      }
    },

    async recoverOffline(reportId) {
      try {
        const change = await buffer.get(reportId);
        if (!change) return null;
        return { id: reportId, name: change.report.name, rev: change.baseRev, createdAt: change.savedAt, updatedAt: change.savedAt, report: { ...change.report, id: reportId }, editedFrom: change.base };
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

    async sync() {
      if (id === null) return null;
      const started = epoch;
      const reportId = id;
      const seen = await reports.sync(reportId);
      if (!seen || started !== epoch) return null;
      if (seen.rev > rev) {
        await enqueue(async () => {
          if (started !== epoch || conflict !== null || seen.rev <= rev || !deps.open) return;
          const remote = await reports.get(reportId).catch(() => null);
          if (!remote || started !== epoch || remote.rev <= rev) return;
          if (bringIn(remote, deps.open.current())) return;
          cancelRetry();
          setStatus("error");
        });
      }
      return started === epoch ? seen.changes.filter((change) => (change.revAfter ?? 0) <= rev) : null;
    },

    resolveConflict(prefer) {
      return enqueue(async (): Promise<SessionSaveResult> => {
        if (id === null || !deps.open) return { ok: false, error: CONFLICT_MESSAGE };
        const started = epoch;
        const reportId = id;
        let remote: StoredReport | null;
        try {
          remote = await reports.get(reportId);
        } catch (err) {
          return { ok: false, error: formatSaveError(err) };
        }
        if (!remote) return { ok: false, error: MISSING_MESSAGE, reason: "not-found" };
        const merged = bringIn(remote, deps.open.current(), prefer);
        if (!merged) return { ok: false, error: CONFLICT_MESSAGE, reason: "conflict" };
        setConflict(null);
        return commit(reportId, merged, started);
      });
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
            setConflict({ currentRev: result.currentRev, clashes: null });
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

    cacheFile(given, fileId, file) {
      const requestedIn = epoch;
      const mine = latest(given);
      return enqueue(async () => {
        if (requestedIn !== epoch) return;
        const report = mine();
        if (file.type.startsWith("image/")) addedImages.set(fileId, file);
        const reportId = await ensureStored(report);
        // Ensure the document referencing this file is buffered before the file is registered on the server,
        // so a quick reload recovers the document and never drops the newly registered file.
        if (!confirmedFileIds.has(fileId) && referencedFileIds(report).has(fileId)) {
          await buffer.put(reportId, report, rev, base).catch(() => undefined);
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
      if (id === null || (base !== null && unconfirmed.length === 0 && sameValue(base, report))) return;
      const reportId = id;
      const baseRev = rev;
      // Bypass the queue so an in-flight upload or slow save cannot block writing to IndexedDB before unload.
      const started = epoch;
      void buffer.put(reportId, report, baseRev, madeOn(report)).then(
        (key) => {
          if (started === epoch) unsavedKey = key;
        },
        () => undefined,
      );
      unconfirmed = [...unconfirmed, report];
      void reports.save(reportId, report, baseRev, { keepalive: true }).catch(() => undefined);
    },
  };
}
