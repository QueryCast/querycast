/**
 * What AI tools do with reports, as the person they act for. Every call asks `authorise` again, and nothing here shares,
 * deletes or renames a report the person couldn't, connects data, or takes SQL. A change is saved whole or not at all,
 * once its charts have run. See docs/internals/11_ai-connections.md.
 */
import { createHash } from "node:crypto";
import { describeChange, describeConflicts } from "../../src/document/describeChange";
import { createEmptyReport } from "../../src/document/factory";
import { mergeReports } from "../../src/document/merge";
import { applyReportEdits, ReportEditError, type ReportEdit } from "../../src/document/reportEdits";
import { isDataWidget } from "../../src/document/selectors";
import { withFreeParameters } from "../../src/document/changes";
import { parseReport, serializeReport } from "../../src/document/serialize";
import { isLiveSource, type DataSource, type DataWidget, type QuerySpec, type Report } from "../../src/document/types";
import { metricFor } from "../../src/widgets/defaults";
import { allows, type Access, type Principal } from "../access";
import type { AppDeps } from "../app";
import type { Db, ReportKind } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";
import { fieldFactsOf, profileOf } from "../duckdb/profile";
import { snapshotHashOf, snapshotOf } from "../duckdb/service";
import { sharedWith } from "../links/grants";
import type { LiveService } from "../live/service";
import { WorkspaceGone } from "../reports/store";
import { withSavedData } from "../sources/links";
import { SavedSourceRefusal, savedSourcesOf } from "../sources/saved";
import type { ReportWrites } from "../reports/writes";
import { approvalReason } from "./approval";
import { changeOfRequest, proposalOf, ProposalMoved, recordChange, type AiChangeDocuments } from "./changes";
import { checkWidgets, type CheckTarget, type WidgetCheck } from "./check";
import { reportView, sourceView } from "./describe";
import { AiRefusal } from "./refusal";
import { isAddSource, realIdsOf, withRealSourceIds, type AddedSource, type OpenedReport, type RealIds } from "./sources";

export type AiCaller = {
  principal: Principal;
  /** The workspace the person's new reports go to. */
  workspaceId: string;
  owner: string;
  tool: string;
  /** Where the person opens this server, for links to their reports. */
  origin: string;
  signal?: AbortSignal | undefined;
};

type Opened = OpenedReport & { access: Access; rev: number };

/** `added`: saved data that only the pending change has, so the report can't read it yet. */
type Draft = { report: Report; pending: AiChangeDocuments | null; added: AddedSource[]; clashes: string[] };

const LISTED = 100;
const SAVE_ATTEMPTS = 3;
const SAMPLE_ROWS = 5;
const CHECK_ROWS = 5;
const PAGE_CHECK_ROWS = 20;
const QUERY_ROWS = 50;
const MAX_QUERY_ROWS = 200;
/** How long a tool that lost the answer may ask again and be told what it already did. */
const RETRY_MS = 10 * 60_000;

const NO_SUCH_DATA = "There is no such saved data, or this person can't use it. Use explore_data without a source to see what there is.";
const MISSING = "There is no such report, or this person can't edit it. Use list_reports to see the ones they can.";
const BLANK_PAGE = "page1";

/** Thrown inside a save when the report was shared after the tool's change was checked. */
class NeedsApproval extends Error {}

const byOf = (principal: Principal) => (principal.kind === "user" ? principal.userId : null);
const hashOf = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export type AiReports = ReturnType<typeof createAiReports>;

export function createAiReports(deps: Pick<AppDeps, "db" | "blobs" | "authorise" | "log" | "now" | "snapshots">, { live, writes }: { live: LiveService; writes: ReportWrites }) {
  const { db, blobs, authorise, log } = deps;
  const now = deps.now ?? (() => new Date());
  const urlOf = (caller: AiCaller, id: string) => `${caller.origin}/r/${id}`;

  async function find(caller: AiCaller, reportId: string, kind: ReportKind = "report"): Promise<Opened | null> {
    const row = await db.selectFrom("reports").select(["workspace_id", "json", "rev"]).where("id", "=", String(reportId)).where("kind", "=", kind).executeTakeFirst();
    if (!row) return null;
    const access = await authorise(caller.principal, { kind: "report", workspaceId: row.workspace_id, reportId });
    if (!allows(access, "edit")) return null;
    const json = await withSavedData(db, reportId, row.json);
    const parsed = parseReport(json);
    if (!parsed.ok) throw new AiRefusal(`This report can't be read: ${parsed.error}`);
    return { reportId, workspaceId: row.workspace_id, json, report: { ...parsed.report, id: reportId }, access, rev: Number(row.rev) };
  }

  async function open(caller: AiCaller, reportId: string): Promise<Opened> {
    return (await find(caller, reportId)) ?? Promise.reject(new AiRefusal(MISSING));
  }

  async function openSaved(caller: AiCaller, savedId: string): Promise<{ saved: Opened; source: DataSource }> {
    const saved = await find(caller, savedId, "data");
    const source = saved?.report.dataSources[0];
    if (!saved || !source) throw new AiRefusal(NO_SUCH_DATA);
    return { saved, source };
  }

  /**
   * The report as the tool left it: with its change that waits for approval, if there is one, on top of what is saved.
   * Where the person has since changed the same thing, theirs stands, and `clashes` names it.
   */
  async function draftOf(caller: AiCaller, opened: Opened): Promise<Draft> {
    const pending = await proposalOf(db, opened.reportId, caller.owner);
    if (!pending?.before) return { report: opened.report, pending: null, added: [], clashes: [] };
    const [before, after] = [parseReport(pending.before), parseReport(pending.after)];
    if (!before.ok || !after.ok) throw new AiRefusal("Your earlier change to this report, which is still waiting, can't be read. Ask the person to open the report and discard it.");
    const { report: merged, conflicts } = mergeReports(before.report, opened.report, after.report);
    const report = { ...merged, id: opened.reportId };
    const added: AddedSource[] = [];
    for (const source of report.dataSources) {
      const savedId = pending.sources[source.id];
      if (savedId === undefined || opened.report.dataSources.some((ds) => ds.id === source.id)) continue;
      const saved = await find(caller, savedId, "data");
      if (saved) added.push({ source, saved });
    }
    return { report, pending, added, clashes: describeConflicts(conflicts, [opened.report, after.report, before.report]) };
  }

  const checker = (caller: AiCaller) => ({
    live,
    now: now(),
    signal: caller.signal,
    caller: {
      callerKey: `ai:${caller.owner}`,
      isEditor: true,
      // One budget for everything this person's tools ask, whichever report it is about.
      viewLinkKey: `ai:${caller.owner}`,
      ...(caller.principal.kind === "user" && { userId: caller.principal.userId, email: caller.principal.email }),
    },
  });

  async function runnable(caller: AiCaller, home: OpenedReport, report: Report, changed: readonly string[], added: readonly AddedSource[]): Promise<WidgetCheck[]> {
    const ids = new Set(changed);
    const targets = report.pages.flatMap((page) => page.widgets.filter((w): w is DataWidget => isDataWidget(w) && ids.has(w.id)).map((widget): CheckTarget => ({ pageId: page.id, widget })));
    const checks = await checkWidgets(checker(caller), home, report, targets, { added, rows: CHECK_ROWS });
    const failed = checks.filter((check) => check.error !== undefined);
    // Nobody is waiting for the answer any more, so nobody would know that it was saved.
    if (caller.signal?.aborted) throw new AiRefusal("The request was cancelled, so nothing was saved.");
    if (failed.length > 0) {
      throw new AiRefusal(`Nothing was saved, because ${failed.length === 1 ? "a widget doesn't" : "some widgets don't"} work:\n${failed.map((check) => `- "${check.title}" (${check.widgetId}): ${check.error}`).join("\n")}`);
    }
    return checks;
  }

  async function withSources(caller: AiCaller, edits: readonly ReportEdit[], target: { workspaceId: string; report: Report }): Promise<{ edits: ReportEdit[]; added: AddedSource[]; byEdit: Map<number, AddedSource>; ids: Record<string, string> }> {
    const byEdit = new Map<number, AddedSource>();
    const names = new Map<string, RealIds>();
    for (const [index, edit] of edits.entries()) {
      if (!isAddSource(edit)) continue;
      if (typeof edit.savedSourceId !== "string") throw new AiRefusal(`changes[${index}] (add_source): "savedSourceId" is missing. explore_data lists the ids.`);
      const { saved, source } = await openSaved(caller, edit.savedSourceId);
      if (saved.workspaceId !== target.workspaceId) throw new AiRefusal(`"${source.name}" can't be used in this report, because the report belongs to someone else's workspace.`);
      const name = edit.id ?? source.id;
      if (names.has(name) || target.report.dataSources.some((ds) => ds.id === name)) throw new AiRefusal(`changes[${index}] (add_source): "${name}" already means a data source here. Use the one that is there, or give this one a different id.`);
      const dataSources = [...target.report.dataSources, ...[...byEdit.values()].map((earlier) => earlier.source)];
      const added = withFreeParameters(source, { dataSources });
      names.set(name, realIdsOf(source, added));
      byEdit.set(index, { source: added, saved });
    }
    return { edits: withRealSourceIds(edits, names), added: [...byEdit.values()], byEdit, ids: Object.fromEntries([...names].map(([name, { id }]) => [name, id])) };
  }

  const applied = (report: Report, prepared: Awaited<ReturnType<typeof withSources>>) =>
    applyReportEdits(report, prepared.edits, { sourceFor: (_edit, index) => structuredClone(prepared.byEdit.get(index)?.source) });

  const refusing = (error: unknown): never => {
    throw error instanceof SavedSourceRefusal ? new AiRefusal(error.wording) : error;
  };

  const sourceIds = ({ ids }: { ids: Record<string, string> }) => (Object.keys(ids).length > 0 ? { sourceIds: ids } : {});

  async function propose(caller: AiCaller, opened: Opened, { report, added, pending }: { report: Report; added: readonly AddedSource[]; pending: AiChangeDocuments | null }, requestHash: string, reason: string) {
    // With those the person can't use right now: applying asks again whether they may.
    const savedIds = new Map([...Object.entries(pending?.sources ?? {}), ...added.map(({ source, saved }) => [source.id, saved.reportId] as const)]);
    const proposed = new Set(report.dataSources.map(({ id }) => id));
    const sources = Object.fromEntries([...savedIds].filter(([id]) => proposed.has(id)));
    await db.transaction().execute(async (trx) => {
      if (!(await holdWorkspace(trx, opened.workspaceId))) throw new WorkspaceGone();
      const still = await trx.selectFrom("reports").select("rev").where("id", "=", opened.reportId).executeTakeFirst();
      if (!still) throw new AiRefusal(MISSING);
      await recordChange(trx, {
        workspaceId: opened.workspaceId,
        reportId: opened.reportId,
        owner: caller.owner,
        tool: caller.tool,
        requestHash,
        summary: describeChange(opened.report, report),
        revBefore: opened.rev,
        before: opened.json,
        after: serializeReport(report),
        at: now(),
        status: "proposed",
        sources,
        builtOn: pending?.change.id ?? null,
      });
    });
    return waiting(caller, opened.reportId, reason);
  }

  const waiting = (caller: AiCaller, reportId: string, reason: string) => ({
    status: "waiting for approval" as const,
    url: urlOf(caller, reportId),
    note: `Nothing has changed yet, because ${reason}. Ask the person to open the report, look at the preview and choose Apply or Discard. More edits you make are added to the same preview.`,
  });

  /** What this same request already did, when a tool asks again because it never got the answer. */
  async function repeated(caller: AiCaller, requestHash: string, at: Db = db) {
    const change = await changeOfRequest(at, caller.owner, requestHash);
    if (!change || now().getTime() - Date.parse(change.createdAt) > RETRY_MS) return null;
    const row = await at.selectFrom("reports").select("rev").where("id", "=", change.reportId).executeTakeFirst();
    // Anything saved since means it may be a new request that happens to read the same.
    return row && Number(row.rev) === (change.revAfter ?? change.revBefore) ? change : null;
  }

  return {
    async list(caller: AiCaller, { search }: { search?: string | undefined }) {
      const mine = allows(await authorise(caller.principal, { kind: "workspace", workspaceId: caller.workspaceId }), "edit") ? await writes.storeIn(caller.workspaceId).list() : [];
      const shared = caller.principal.kind === "user" ? await sharedWith(db, caller.principal.userId, now()) : [];
      const wanted = search?.trim().toLowerCase();
      const all = [...mine.map((r) => ({ ...r, owner: undefined })), ...shared.filter((r) => !mine.some((m) => m.id === r.id))]
        .filter((r) => !wanted || r.name.toLowerCase().includes(wanted))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return {
        reports: all.slice(0, LISTED).map((r) => ({ id: r.id, name: r.name, updatedAt: r.updatedAt, url: urlOf(caller, r.id), ...("owner" in r && r.owner && { sharedBy: r.owner }) })),
        ...(all.length > LISTED && { note: `These are the ${LISTED} changed most recently of ${all.length}. Use search to find others by name.` }),
      };
    },

    async read(caller: AiCaller, { reportId, pageId }: { reportId: string; pageId?: string | undefined }) {
      const opened = await open(caller, reportId);
      const { report, pending } = await draftOf(caller, opened);
      if (pageId !== undefined && !report.pages.some((page) => page.id === pageId)) throw new AiRefusal(`There is no page "${pageId}". Pages: ${report.pages.map((p) => `${p.id} (${p.name})`).join(", ")}.`);
      return {
        id: reportId,
        url: urlOf(caller, reportId),
        ...(pending && { waitingForApproval: `This includes your earlier change (${pending.change.summary}), which the person hasn't applied yet.` }),
        ...reportView(report, pageId),
      };
    },

    /** The data the person could build on: theirs, and what their workspace shares. */
    async sources(caller: AiCaller, { search }: { search?: string | undefined }) {
      const mine = allows(await authorise(caller.principal, { kind: "workspace", workspaceId: caller.workspaceId }), "edit") ? await savedSourcesOf(db, caller.workspaceId, caller.owner) : [];
      const wanted = search?.trim().toLowerCase();
      const found = mine.filter(({ name, source }) => !wanted || `${name} ${source.description ?? ""}`.toLowerCase().includes(wanted));
      if (mine.length === 0) return { dataSources: [], note: "No data yet. The person adds data in QueryCast, on the Data page or in a report. You can't connect data yourself." };
      return {
        dataSources: found.map(({ id, name, source, reports }) => {
          const { kind, rowCount, description } = sourceView(source);
          return { id, name, ...(description && { description }), kind, ...(rowCount !== undefined && { rowCount }), fields: source.fields.length, usedInReports: reports.length };
        }),
      };
    },

    /** One of a report's sources, or saved data on its own. */
    async explore(caller: AiCaller, { reportId, sourceId, query }: { reportId?: string | undefined; sourceId: string; query?: Partial<QuerySpec> | undefined }) {
      const opened = reportId === undefined ? (await openSaved(caller, sourceId)).saved : await open(caller, reportId);
      const { report, added } = await draftOf(caller, opened);
      const ds = reportId === undefined ? report.dataSources[0] : report.dataSources.find((source) => source.id === sourceId);
      if (!ds) throw new AiRefusal(`Report "${report.name}" has no data source "${sourceId}". It has: ${report.dataSources.map((d) => `${d.id} (${d.name})`).join(", ") || "none"}.`);
      if (query !== undefined) return ask(caller, { opened, report, added }, ds, query);
      const view = { ...sourceView(ds), ...(reportId === undefined && { id: sourceId }) };
      if (isLiveSource(ds)) return { ...view, note: "This is a live source, so its values aren't listed here. Use query to look at some." };
      const from = added.find(({ source }) => source.id === ds.id)?.saved ?? opened;
      const hash = await snapshotHashOf(db, from.reportId, ds.id, from, {});
      const engine = deps.snapshots;
      if (!engine || !hash) return view;
      const snapshot = snapshotOf(blobs, opened.workspaceId, hash);
      const [{ preview, parseStats }, facts] = await Promise.all([profileOf(engine, snapshot, ds.fields), fieldFactsOf(engine, snapshot, ds.fields)]);
      return {
        ...view,
        fields: view.fields.map((field) => {
          const stats = parseStats[field.id];
          const unread = stats ? stats.nonNullRaw - stats.nonNullTyped : 0;
          return { ...field, ...facts[field.id], ...(unread > 0 && { unreadable: `${unread} values aren't a ${field.type}, so they count as empty` }) };
        }),
        sampleRows: { columns: preview.columns, rows: preview.rows.slice(0, SAMPLE_ROWS) },
      };
    },

    async create(caller: AiCaller, { name, changes }: { name: string; changes: readonly ReportEdit[] }) {
      if (!allows(await authorise(caller.principal, { kind: "workspace", workspaceId: caller.workspaceId }), "edit")) {
        throw new AiRefusal("This person has no workspace of their own on this server, so they can only edit reports shared with them.");
      }
      const requestHash = hashOf("create", name, changes);
      const alreadyMade = (id: string) => ({ status: "created" as const, id, url: urlOf(caller, id), note: "You already made this report." });
      const done = await repeated(caller, requestHash);
      if (done) return alreadyMade(done.reportId);
      const refused = await writes.limits.refuseNewReport(caller.workspaceId);
      if (refused) throw new AiRefusal(refused.body.error);

      const blank = createEmptyReport(name.trim() || undefined);
      blank.pages[0]!.id = BLANK_PAGE;
      const home: OpenedReport = { reportId: blank.id, workspaceId: caller.workspaceId, json: serializeReport(blank), report: blank };
      const prepared = await withSources(caller, changes, home);
      const { report, changedWidgetIds } = applied(blank, prepared);
      const [first] = report.pages;
      if (first!.id === BLANK_PAGE && first!.widgets.length === 0 && report.pages.length > 1) report.pages.shift();
      const checks = await runnable(caller, home, report, changedWidgetIds, prepared.added);

      const links = prepared.added.map(({ saved }) => saved.reportId);
      const created = await (await writes.guardedIn(caller.workspaceId, { newReport: true })).create(report, byOf(caller.principal), { links }).catch(refusing);
      try {
        const twin = await db.transaction().execute(async (trx) => {
          if (!(await holdWorkspace(trx, caller.workspaceId))) throw new WorkspaceGone();
          // The same request, sent again while this one was still checking its charts.
          const first = await repeated(caller, requestHash, trx);
          if (first) return first;
          await recordChange(trx, { workspaceId: caller.workspaceId, reportId: created.id, owner: caller.owner, tool: caller.tool, requestHash, summary: "Made this report", revBefore: 0, before: null, after: serializeReport(created.report), at: now(), status: "applied", revAfter: created.rev });
          return null;
        });
        if (twin) {
          await writes.storeIn(caller.workspaceId).delete(created.id);
          return alreadyMade(twin.reportId);
        }
      } catch (error) {
        await writes.storeIn(caller.workspaceId).delete(created.id);
        throw error;
      }
      log.debug(`an AI tool created report ${created.id}`);
      return { status: "created" as const, id: created.id, url: urlOf(caller, created.id), ...sourceIds(prepared), pages: created.report.pages.map(({ id, name: pageName }) => ({ id, name: pageName })), checks };
    },

    async edit(caller: AiCaller, { reportId, changes }: { reportId: string; changes: readonly ReportEdit[] }) {
      if (changes.length === 0) throw new AiRefusal("changes is empty, so there is nothing to do.");
      const requestHash = hashOf("edit", reportId, changes);
      let opened = await open(caller, reportId);
      const alreadyDone = async () => {
        const done = await repeated(caller, requestHash);
        if (done?.status === "applied") return { status: "saved" as const, url: urlOf(caller, reportId), note: "You already made this change." };
        return done && waiting(caller, reportId, (await approvalReason(db, reportId, opened.access, now())) ?? "you already proposed this change");
      };
      const before = await alreadyDone();
      if (before) return before;

      const prepared = await withSources(caller, changes, { workspaceId: opened.workspaceId, report: (await draftOf(caller, opened)).report });
      for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
        if (attempt > 0) {
          opened = await open(caller, reportId);
          // What got in first may have been this same request, sent twice.
          const meanwhile = await alreadyDone();
          if (meanwhile) return meanwhile;
        }
        const { report: draft, pending, added: waitingSources, clashes } = await draftOf(caller, opened);
        if (clashes.length > 0) {
          throw new AiRefusal(`Your earlier change is still waiting, and the report has since been changed in the same place: ${clashes.join(", ")}. Nothing was added to it. Ask the person to open the report and apply or discard that change first.`);
        }
        const { report, changedWidgetIds } = applied(draft, prepared);
        const refused =
          report.name !== opened.report.name && !allows(opened.access, "manage")
            ? "Only the report's owner can rename it."
            : await writes.refuseSave(caller.principal, opened.access, reportId, opened.rev, report);
        if (refused) throw new AiRefusal(refused);
        const added = [...waitingSources, ...prepared.added];
        const checks = await runnable(caller, opened, report, changedWidgetIds, added);

        // A change still waiting goes on waiting with this one, even if the report stopped being shared.
        const reason = (await approvalReason(db, reportId, opened.access, now())) ?? (pending ? "an earlier change of yours is still waiting" : null);
        if (reason) {
          const proposed = await propose(caller, opened, { report, added, pending }, requestHash, reason).catch((error: unknown) => {
            if (error instanceof ProposalMoved) return null;
            throw error;
          });
          if (proposed) return { ...proposed, ...sourceIds(prepared), checks };
          continue;
        }

        await writes.versionsIn(opened.workspaceId).recordBeforeAi(reportId);
        const { access, workspaceId, rev } = opened;
        const summary = describeChange(opened.report, report);
        const within = async (trx: Db, saved: { rev: number; previousJson: string; json: string }) => {
          if (await approvalReason(trx, reportId, access, now())) throw new NeedsApproval();
          await recordChange(trx, { workspaceId, reportId, owner: caller.owner, tool: caller.tool, requestHash, summary, revBefore: rev, before: saved.previousJson, after: saved.json, at: now(), status: "applied", revAfter: saved.rev });
        };
        const result = await writes.saveEdit(workspaceId, reportId, report, rev, byOf(caller.principal), { within, links: prepared.added.map(({ saved }) => saved.reportId) }).catch((error: unknown) => {
          if (error instanceof NeedsApproval) return null;
          return refusing(error);
        });
        if (result?.ok) return { status: "saved" as const, url: urlOf(caller, reportId), summary, ...sourceIds(prepared), checks };
        if (result?.reason === "not-found") throw new AiRefusal(MISSING);
        if (result?.reason === "error") throw new AiRefusal(result.error);
      }
      throw new AiRefusal("Someone is editing this report right now, so the change couldn't be saved. Read the report again and try once more.");
    },

    async checkPage(caller: AiCaller, { reportId, pageId }: { reportId: string; pageId?: string | undefined }) {
      const opened = await open(caller, reportId);
      const { report, pending, added } = await draftOf(caller, opened);
      const page = pageId === undefined ? report.pages[0]! : report.pages.find((candidate) => candidate.id === pageId);
      if (!page) throw new AiRefusal(`There is no page "${pageId}". Pages: ${report.pages.map((p) => `${p.id} (${p.name})`).join(", ")}.`);
      const everywhere = report.pages.flatMap((p) => p.widgets.filter((w) => isDataWidget(w) && w.reportControl === true && !w.hiddenPageIds?.includes(page.id) && p !== page)) as DataWidget[];
      const targets = [...page.widgets.filter(isDataWidget), ...everywhere].map((widget): CheckTarget => ({ pageId: page.id, widget }));
      const checks = await checkWidgets(checker(caller), opened, report, targets, { added, rows: PAGE_CHECK_ROWS });
      const layouts = new Map(targets.map(({ widget }) => [widget.id, widget.layout]));
      return {
        page: { id: page.id, name: page.name },
        ...(pending && { waitingForApproval: "This includes your change that the person hasn't applied yet." }),
        widgets: checks.map((check) => ({ ...check, layout: layouts.get(check.widgetId) })),
      };
    },
  };

  async function ask(caller: AiCaller, { opened, report, added }: { opened: Opened; report: Report; added: readonly AddedSource[] }, ds: DataSource, asked: Partial<QuerySpec>) {
    const limit = Math.min(Math.max(1, Math.trunc(Number(asked.limit ?? QUERY_ROWS)) || QUERY_ROWS), MAX_QUERY_ROWS);
    const metrics = (asked.metrics ?? []).map((metric) => {
      if (metric.agg !== undefined) return metric;
      if (metric.fieldId === "*") return { ...metric, agg: "count" as const };
      const field = ds.fields.find((f) => f.id === metric.fieldId);
      return field ? { ...metric, ...metricFor(field, ds.fields) } : metric;
    });
    const page = report.pages[0]!;
    const id = "ai_query";
    // Through the same edit a chart goes through, so a query is checked and worded the same.
    const asQuery = () => {
      try {
        return applyReportEdits({ ...report, filterIds: [], pages: [{ id: page.id, name: page.name, widgets: [] }] }, [
          { op: "add_widget", pageId: page.id, widget: { id, type: "table", dataSourceId: ds.id, query: { filters: [], sort: [], ...asked, dimensions: asked.dimensions ?? [], metrics, limit } } },
        ]).report;
      } catch (error) {
        if (!(error instanceof ReportEditError)) throw error;
        throw new AiRefusal(`Fix the query and ask again:\n${error.problems.map((problem) => `- ${problem.replace(`${id} (table): `, "")}`).join("\n")}`);
      }
    };
    const asIf = asQuery();
    const widget = asIf.pages[0]!.widgets.find((w): w is DataWidget => w.id === id && isDataWidget(w))!;
    const [result] = await checkWidgets(checker(caller), opened, asIf, [{ pageId: page.id, widget }], { added, rows: limit });
    if (result!.error !== undefined) throw new AiRefusal(result!.error);
    const { columns = [], rows = [], notes } = result!;
    return { columns, rows, ...(rows.length === limit && { note: `Only the first ${limit} rows. Add filters or fewer dimensions to see the rest.` }), ...(notes && { notes }) };
  }
}
