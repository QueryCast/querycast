import { create } from "zustand";
import { describeConflicts } from "../document/describeChange";
import { sameValue } from "../document/history";
import { mergeReports } from "../document/merge";
import { useDocumentStore } from "../document/store";
import type { Report } from "../document/types";
import type { AiChange, AiChangeReports, ProposedSources, StoredReport } from "../persistence/repositories";
import { bringSavedSources } from "../data/actions";
import { createInFlightGuard } from "./inFlight";
import { reportRepository, reportSession, tookIn } from "./library";

const DISMISSED_KEY = "querycast:ai-changes-dismissed";
const APPLY_KEY = "querycast:apply-ai-change";
const DISMISSED_KEPT = 100;
const GONE = "This change was already applied, undone or discarded.";

function stored(kind: "localStorage" | "sessionStorage", key: string): string | null {
  try {
    return window[kind].getItem(key);
  } catch {
    return null;
  }
}

function store(kind: "localStorage" | "sessionStorage", key: string, value: string | null): boolean {
  try {
    if (value === null) window[kind].removeItem(key);
    else window[kind].setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function dismissedIds(): string[] {
  try {
    const ids: unknown = JSON.parse(stored("localStorage", DISMISSED_KEY) ?? "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** What AI tools changed in the open report, newest first, and what they want to change. */
export const useAiChanges = create<{ changes: AiChange[]; dismissed: string[] }>(() => ({ changes: [], dismissed: dismissedIds() }));

/** In the report already, though the server may not know yet: the report isn't saved, or telling it failed. */
const merged = new Set<string>();

export function showAiChanges(changes: AiChange[]): void {
  useAiChanges.setState({ changes: changes.filter(({ id }) => !merged.has(id)) });
  if (reportSession.status() !== "saved") return;
  for (const { id, reportId } of changes) if (merged.has(id)) void reportRepository.settleAiChange(reportId, id).catch(() => undefined);
}

const drop = (id: string) => useAiChanges.setState((state) => ({ changes: state.changes.filter((change) => change.id !== id) }));

/** Only hides what was made so far, here. The changes stay, and Version history can still go back to before them. */
export function dismissAiChanges(): void {
  const made = useAiChanges.getState().changes.flatMap(({ id, status }) => (status === "proposed" ? [] : [id]));
  const dismissed = [...dismissedIds().filter((id) => !made.includes(id)), ...made].slice(-DISMISSED_KEPT);
  store("localStorage", DISMISSED_KEY, JSON.stringify(dismissed));
  useAiChanges.setState({ dismissed });
}

const guard = createInFlightGuard();
const sourcesIn = (report: Report) => report.dataSources.map(({ id }) => id);

/** Before the report names the data, as adding it by hand does. Returns `to` with what that data holds now, which may have changed since the proposal. */
async function linkProposed(reportId: string, { after, sources }: AiChangeReports, to: Report): Promise<Report> {
  const has = (id: string) => useDocumentStore.getState().report.dataSources.some((ds) => ds.id === id);
  const savedIds = after.dataSources.flatMap(({ id }) => (sources[id] !== undefined && !has(id) ? [sources[id]] : []));
  if (savedIds.length === 0) return to;
  const linked = new Map((await bringSavedSources(reportId, savedIds)).map((source) => [source.id, source]));
  const dataSources = to.dataSources.map((ds) => {
    const now = linked.get(ds.id);
    if (!now) return ds;
    const { rowCount, snapshot, fileName, workbookSheet, sheet } = now;
    return { ...ds, rowCount, snapshot, fileName, workbookSheet, sheet };
  });
  return { ...to, dataSources };
}

/** Merges a change into the open report, or back out of it, as one undo step. Where the person changed the same thing, theirs stays. */
async function mergeIntoReport(change: AiChange, done: string, sides: (found: AiChangeReports) => { from: Report; to: Report }): Promise<string> {
  const found = await reportRepository.getAiChange(change.reportId, change.id);
  if (!found) {
    drop(change.id);
    throw new Error(GONE);
  }
  const { from, to: wanted } = sides(found);
  const stillOpen = () => {
    if (reportSession.activeId() !== change.reportId) throw new Error("Another report was opened first.");
  };
  stillOpen();
  const to = await linkProposed(change.reportId, found, wanted);
  stillOpen();
  const mine = useDocumentStore.getState().report;
  const { report, conflicts } = mergeReports(from, mine, { ...to, id: mine.id });
  useDocumentStore.getState().replaceReport({ ...report, id: mine.id });
  const saved = await reportSession.save(useDocumentStore.getState().report);
  const retried = !saved.ok && saved.reason === "error" && saved.retryable !== false;
  if (!saved.ok && !retried) throw new Error(saved.error);
  // Unsaved, it is an edit like any other, kept and retried. `showAiChanges` tells the server once it is saved.
  merged.add(change.id);
  drop(change.id);
  if (saved.ok) await reportRepository.settleAiChange(change.reportId, change.id).catch(() => undefined);
  if (!sameValue(sourcesIn(mine), sourcesIn(report))) {
    const current = await reportRepository.get(change.reportId).catch(() => null);
    if (current && reportSession.activeId() === change.reportId) tookIn(current, mine);
  }
  const clashes = describeConflicts(conflicts, [mine, from, to]);
  return [
    done,
    ...(retried ? ["It isn't saved yet, and QueryCast keeps trying."] : []),
    ...(clashes.length > 0 ? [`What you had changed yourself stayed as it is: ${clashes.join(", ")}.`] : []),
  ].join(" ");
}

export function undoAiChange(change: AiChange): Promise<string> {
  return guard.run(change.id, () => mergeIntoReport(change, "Change undone.", ({ before, after }) => ({ from: after, to: before })));
}

export function discardAiChange(change: AiChange): Promise<void> {
  return guard.run(change.id, async () => {
    await reportRepository.settleAiChange(change.reportId, change.id);
    drop(change.id);
  });
}

/** The saved report with the proposed change in it, for its preview. `null` once the proposal is gone. */
export async function loadProposal(reportId: string, changeId: string): Promise<{ stored: StoredReport; change: AiChange; sources: ProposedSources } | null> {
  const [current, found] = await Promise.all([reportRepository.get(reportId), reportRepository.getAiChange(reportId, changeId)]);
  if (!current || found?.change.status !== "proposed") return null;
  const { report } = mergeReports(found.before, current.report, found.after);
  return { stored: { ...current, report: { ...report, id: current.report.id } }, change: found.change, sources: found.sources };
}

/** Applied in the editor, so it is an edit of that person like any other: saved, and undone with Undo. */
export function applyInEditor(change: AiChange): void {
  if (!store("sessionStorage", APPLY_KEY, change.id)) throw new Error("Your browser blocks storage for this site. Allow it, then apply the change again.");
  window.location.assign(`/r/${encodeURIComponent(change.reportId)}`);
}

/** The change the preview sent here to be applied, if any. */
export async function applySentChange(reportId: string): Promise<string | null> {
  const id = stored("sessionStorage", APPLY_KEY);
  if (id === null) return null;
  store("sessionStorage", APPLY_KEY, null);
  const change: AiChange = { id, reportId, tool: "", status: "proposed", summary: "", createdAt: "", revAfter: null };
  return guard.run(id, () => mergeIntoReport(change, "Change applied.", ({ before, after }) => ({ from: before, to: after })));
}
