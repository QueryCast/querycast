/**
 * Bindings are found through a report the requester is authorised for, never from ids a request names on its own, and a
 * refresh trusts nothing in the report JSON. A bound source's data snapshot is the binding's `snapshot_hash`; the report
 * JSON's reference is advisory, kept so export and duplicate carry the last data.
 */

import { parseReport, serializeReport } from "../../src/document/serialize";
import type { DataSource, Report } from "../../src/document/types";
import { normalizeA1Range, parseA1Range } from "../../src/data/sheetValues";
import { BROKEN_REASONS, CREDENTIAL_BROKEN_REASONS, DEFAULT_FRESHNESS_SECONDS, isBrokenReason, type BrokenReason } from "../../src/data/refreshRules";
import { writeRefs } from "../blobs/refs";
import type { GridRange } from "../google/google";
import type { Db, SheetBindingsTable, SheetBindingStatus } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";
import { uuidv7 } from "../ids";
import { keeperOf, keepersOf, keptFor } from "../sources/links";

/** The live connector whose bindings run on a Google credential, so they break and go with it. */
const GOOGLE_CONNECTOR = "bigquery";

/** Stands in for a credential's user on a sheet anyone can open, which is read without one and is any editor's to change. */
export const PUBLIC_SHEET = "public";
export const isPublicSheet = (binding: Pick<Binding, "credentialUserId">): boolean => binding.credentialUserId === PUBLIC_SHEET;

export type Binding = {
  id: string;
  workspaceId: string;
  reportId: string;
  dataSourceId: string;
  credentialUserId: string;
  fileId: string;
  range: GridRange;
  revision: number;
  freshnessSeconds: number | null;
  snapshotHash: string | null;
  rowCount: number | null;
  lastCheckedAt: string | null;
  lockToken: string | null;
  lockUntil: string | null;
  refreshRequestedAt: string | null;
  backoffUntil: string | null;
  status: SheetBindingStatus;
  brokenReason: string | null;
  failureCount: number;
  lastFailureAt: string | null;
};

export { DEFAULT_FRESHNESS_SECONDS, FRESHNESS_CHOICES, isFreshnessChoice } from "../../src/data/refreshRules";

/** Locks, backoff and cooldowns are the refresher's to decide, not this. */
export function refreshDue(binding: Binding, at: Date): boolean {
  if (binding.freshnessSeconds === null || binding.status !== "active") return false;
  const retry = retryAfter(binding);
  if (retry && Date.parse(retry) > at.getTime()) return false;
  if (!binding.lastCheckedAt || !binding.snapshotHash) return true;
  return Date.parse(binding.lastCheckedAt) + binding.freshnessSeconds * 1000 <= at.getTime();
}

export const FAILURE_BACKOFF_SECONDS = 15 * 60;

/**
 * min(freshness, 15 min), doubling with each failure up to the freshness interval. Manual only (`null`) has no view
 * retries and its Refresh now is never held back by this, so the 15 minute base is only nominal there.
 */
export function failureBackoffSeconds(freshnessSeconds: number | null, failureCount: number): number {
  const cap = freshnessSeconds ?? FAILURE_BACKOFF_SECONDS;
  const base = Math.min(cap, FAILURE_BACKOFF_SECONDS);
  return Math.min(cap, base * 2 ** Math.max(0, Math.min(failureCount, 32) - 1));
}

/** The doubling backoff from the last failure, or Google's `Retry-After` if later. A broken binding never retries. */
export function retryAfter(binding: Pick<Binding, "status" | "failureCount" | "lastFailureAt" | "freshnessSeconds" | "backoffUntil">): string | null {
  if (binding.status !== "active" || binding.failureCount <= 0 || !binding.lastFailureAt) return null;
  const backoff = Date.parse(binding.lastFailureAt) + failureBackoffSeconds(binding.freshnessSeconds, binding.failureCount) * 1000;
  const google = binding.backoffUntil ? Date.parse(binding.backoffUntil) : 0;
  return new Date(Math.max(backoff, google)).toISOString();
}

const num = (value: number | null) => (value === null ? undefined : Number(value));

export function bindingOf(row: SheetBindingsTable): Binding {
  const range: GridRange = { sheetId: Number(row.sheet_id) };
  const indices = {
    startRowIndex: num(row.start_row_index),
    endRowIndex: num(row.end_row_index),
    startColumnIndex: num(row.start_column_index),
    endColumnIndex: num(row.end_column_index),
  };
  for (const [key, value] of Object.entries(indices)) if (value !== undefined) range[key as keyof typeof indices] = value;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    reportId: row.report_id,
    dataSourceId: row.data_source_id,
    credentialUserId: row.credential_user_id,
    fileId: row.file_id,
    range,
    revision: Number(row.revision),
    freshnessSeconds: row.freshness_seconds === null ? null : Number(row.freshness_seconds),
    snapshotHash: row.snapshot_hash,
    rowCount: row.row_count === null ? null : Number(row.row_count),
    lastCheckedAt: row.last_checked_at,
    lockToken: row.lock_token,
    lockUntil: row.lock_until,
    refreshRequestedAt: row.refresh_requested_at,
    backoffUntil: row.backoff_until,
    status: row.status,
    brokenReason: row.broken_reason,
    failureCount: Number(row.failure_count ?? 0),
    lastFailureAt: row.last_failure_at,
  };
}

/** Each is under the document that keeps it, which for a saved source is not the report. */
export async function bindingsOfReport(db: Db, reportId: string): Promise<Binding[]> {
  const keepers = await keepersOf(db, reportId);
  const kept = [reportId, ...[...keepers.values()].filter((id): id is string => id !== null)];
  const rows = await db.selectFrom("sheet_bindings").selectAll().where("report_id", "in", kept).orderBy("created_at").execute();
  return keptFor(reportId, keepers, rows).map(bindingOf);
}

export function dataSourceIdsOf(json: string): Set<string> {
  try {
    const sources = (JSON.parse(json) as { dataSources?: unknown }).dataSources;
    return new Set(Array.isArray(sources) ? sources.map((ds) => (ds as { id?: unknown })?.id).filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/** A binding whose source is gone from the report never refreshes on anyone's credential again. */
export async function liveBindingsOfReport(db: Db, reportId: string): Promise<Binding[]> {
  const report = await db.selectFrom("reports").select("json").where("id", "=", reportId).executeTakeFirst();
  if (!report) return [];
  const ids = dataSourceIdsOf(report.json);
  return (await bindingsOfReport(db, reportId)).filter((binding) => ids.has(binding.dataSourceId));
}

/**
 * Run in the save's transaction. The bindings of a source someone removed wait out gc's grace, so undo, or restoring a
 * version, finds the source still connected; meanwhile nothing refreshes them by itself. `dropDetachedBindings` ends the wait.
 */
export async function keepRemovedSourceBindings(trx: Db, reportId: string, previousJson: string, json: string, at: string): Promise<void> {
  const kept = dataSourceIdsOf(json);
  const removed = [...dataSourceIdsOf(previousJson)].filter((id) => !kept.has(id));
  if (removed.length === 0) return;
  for (const table of ["sheet_bindings", "live_bindings", "saved_source_links"] as const) {
    await trx.updateTable(table).set({ removed_at: at, updated_at: at }).where("report_id", "=", reportId).where("data_source_id", "in", removed).execute();
  }
}

/**
 * Before someone new can edit the report, so they can't bring back a source that was removed first and query it on its
 * owner's account. A binding no save has removed belongs to a source whose first save hasn't landed yet.
 */
export async function dropDetachedBindings(trx: Db, reportId: string): Promise<void> {
  const report = await trx.selectFrom("reports").select("json").where("id", "=", reportId).executeTakeFirst();
  if (!report) return;
  const kept = [...dataSourceIdsOf(report.json)];
  for (const table of ["sheet_bindings", "live_bindings", "saved_source_links"] as const) {
    await trx
      .deleteFrom(table)
      .where("report_id", "=", reportId)
      .where("removed_at", "is not", null)
      .$if(kept.length > 0, (query) => query.where("data_source_id", "not in", kept))
      .execute();
  }
}

/** As `dropDetachedBindings`, for someone who can now edit every report in the workspace. */
export async function dropDetachedBindingsIn(trx: Db, workspaceId: string): Promise<void> {
  const reports = await trx
    .selectFrom("reports")
    .select("id")
    .where("workspace_id", "=", workspaceId)
    .where((eb) =>
      eb.or(
        (["sheet_bindings", "live_bindings", "saved_source_links"] as const).map((table) =>
          eb.exists(eb.selectFrom(table).select(`${table}.report_id`).whereRef(`${table}.report_id`, "=", "reports.id").where(`${table}.removed_at`, "is not", null)),
        ),
      ),
    )
    .execute();
  for (const { id } of reports) await dropDetachedBindings(trx, id);
}

/** An AI tool's change can bring back a source it added or removed for as long as the change is kept. */
async function inSomeChange(db: Db, { reportId, dataSourceId }: { reportId: string; dataSourceId: string }): Promise<boolean> {
  const changes = await db.selectFrom("ai_changes").select(["before_json", "after_json"]).where("report_id", "=", reportId).execute();
  return changes.some((change) => [change.before_json, change.after_json].some((json) => json && dataSourceIdsOf(json).has(dataSourceId)));
}

export async function bindingFor(db: Db, reportId: string, dataSourceId: string): Promise<Binding | null> {
  const keeper = await keeperOf(db, reportId, dataSourceId);
  return keeper === null ? null : bindingAt(db, keeper, dataSourceId);
}

async function bindingAt(db: Db, reportId: string, dataSourceId: string): Promise<Binding | null> {
  const row = await db
    .selectFrom("sheet_bindings")
    .selectAll()
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .executeTakeFirst();
  return row ? bindingOf(row) : null;
}

export type BindingTarget = {
  workspaceId: string;
  reportId: string;
  dataSourceId: string;
  /** Always the signed-in user's own credential owner, or `PUBLIC_SHEET`. */
  credentialUserId: string;
  fileId: string;
  range: GridRange;
  /** Who asked for it. */
  by?: string | null;
};

export function bindsTo(binding: Binding, target: BindingTarget): boolean {
  const { range } = target;
  return (
    binding.credentialUserId === target.credentialUserId &&
    binding.fileId === target.fileId &&
    (["sheetId", "startRowIndex", "endRowIndex", "startColumnIndex", "endColumnIndex"] as const).every((key) => binding.range[key] === range[key])
  );
}

/**
 * Binds the source, in place of `replacing`: the binding the caller checked it may replace. `null` when another request
 * bound it to something else meanwhile. The revision bumps, so a refresh that read the old binding cannot publish.
 */
export async function saveBinding(db: Db, target: BindingTarget, replacing: Binding | null, now: Date): Promise<Binding | null> {
  const at = now.toISOString();
  const where = {
    credential_user_id: target.credentialUserId,
    bound_by: target.by ?? null,
    file_id: target.fileId,
    sheet_id: target.range.sheetId,
    start_row_index: target.range.startRowIndex ?? null,
    end_row_index: target.range.endRowIndex ?? null,
    start_column_index: target.range.startColumnIndex ?? null,
    end_column_index: target.range.endColumnIndex ?? null,
    lock_token: null,
    lock_until: null,
    backoff_until: null,
    status: "active" as const,
    broken_reason: null,
    failure_count: 0,
    last_failure_at: null,
    updated_at: at,
  };
  if (replacing) {
    await db
      .updateTable("sheet_bindings")
      .set({ ...where, revision: replacing.revision + 1 })
      .where("id", "=", replacing.id)
      .where("revision", "=", replacing.revision)
      .execute();
  } else {
    await db
      .insertInto("sheet_bindings")
      .values({
        id: uuidv7(),
        workspace_id: target.workspaceId,
        report_id: target.reportId,
        data_source_id: target.dataSourceId,
        ...where,
        revision: 1,
        freshness_seconds: DEFAULT_FRESHNESS_SECONDS,
        snapshot_hash: null,
        row_count: null,
        last_checked_at: null,
        refresh_requested_at: null,
        created_at: at,
      })
      // Two tabs opening the report at once both bind it.
      .onConflict((oc) => oc.columns(["report_id", "data_source_id"]).doNothing())
      .execute();
  }
  const saved = await bindingAt(db, target.reportId, target.dataSourceId);
  return saved && bindsTo(saved, target) ? saved : null;
}

/** Not a re-bind: the revision stays, so a refresh that is running still publishes. */
export async function setFreshness(db: Db, bindingId: string, freshnessSeconds: number | null, now: Date): Promise<boolean> {
  const result = await db
    .updateTable("sheet_bindings")
    .set({ freshness_seconds: freshnessSeconds, updated_at: now.toISOString() })
    .where("id", "=", bindingId)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) > 0;
}

export { CREDENTIAL_BROKEN_REASONS, type BrokenReason, type CredentialBrokenReason } from "../../src/data/refreshRules";

export function brokenReasonOf(binding: { status: string; brokenReason: string | null }, credentialBroken: boolean): BrokenReason | null {
  if (binding.status === "broken") return isBrokenReason(binding.brokenReason) ? binding.brokenReason : "credential_broken";
  return credentialBroken ? "credential_broken" : null;
}

/** Sheet reasons stay: they need a re-pick. */
export async function clearCredentialBreaks(db: Db, credentialUserId: string, now: Date): Promise<number> {
  const at = now.toISOString();
  const sheets = await db
    .updateTable("sheet_bindings")
    .set({ status: "active", broken_reason: null, failure_count: 0, backoff_until: null, updated_at: at })
    .where("credential_user_id", "=", credentialUserId)
    .where("status", "=", "broken")
    .where("broken_reason", "in", [...CREDENTIAL_BROKEN_REASONS])
    .executeTakeFirst();
  const bigquery = await db
    .updateTable("live_bindings")
    .set({ last_error_reason: null, last_error_at: null, updated_at: at })
    .where("connector", "=", GOOGLE_CONNECTOR)
    .where("credential_owner", "=", credentialUserId)
    .where("last_error_reason", "in", [...CREDENTIAL_BROKEN_REASONS])
    .executeTakeFirst();
  return Number(sheets.numUpdatedRows) + Number(bigquery.numUpdatedRows);
}

export async function countBindingsForCredential(db: Db, credentialUserId: string): Promise<number> {
  return (await liveBindingsOfCredential(db, credentialUserId)).length;
}

async function liveBindingsOfCredential(db: Db, credentialUserId: string, options: { brokenOnly?: boolean } = {}) {
  let sheetQuery = db
    .selectFrom("sheet_bindings")
    .innerJoin("reports", "reports.id", "sheet_bindings.report_id")
    .select(["sheet_bindings.report_id as reportId", "sheet_bindings.data_source_id as dataSourceId", "reports.json as json"])
    .where("sheet_bindings.credential_user_id", "=", credentialUserId);
  if (options.brokenOnly) sheetQuery = sheetQuery.where("sheet_bindings.status", "=", "broken");

  let bqQuery = db
    .selectFrom("live_bindings")
    .innerJoin("reports", "reports.id", "live_bindings.report_id")
    .select(["live_bindings.report_id as reportId", "live_bindings.data_source_id as dataSourceId", "reports.json as json"])
    .where("live_bindings.connector", "=", GOOGLE_CONNECTOR)
    .where("live_bindings.credential_owner", "=", credentialUserId);
  if (options.brokenOnly) bqQuery = bqQuery.where("live_bindings.last_error_reason", "in", [...BROKEN_REASONS]);

  const [sheetRows, bqRows] = await Promise.all([sheetQuery.execute(), bqQuery.execute()]);
  const sources = new Map<string, Set<string>>();
  return [...sheetRows, ...bqRows].filter((row) => {
    if (!sources.has(row.reportId)) sources.set(row.reportId, dataSourceIdsOf(row.json));
    return sources.get(row.reportId)!.has(row.dataSourceId);
  });
}

/** Restoring that version then finds its data, as it finds a file's that was the report's own. */
async function inSomeVersion(db: Db, { reportId, dataSourceId }: { reportId: string; dataSourceId: string }): Promise<boolean> {
  const versions = await db.selectFrom("report_versions").select("json").where("report_id", "=", reportId).execute();
  return versions.some((version) => dataSourceIdsOf(version.json).has(dataSourceId));
}

/** Links to saved sources go the same way, unless an earlier version has the source. A binding whose save is merely late is younger than `before` (the gc grace), so it stays. */
export async function dropOrphanBindings(db: Db, before: Date): Promise<number> {
  const cutoff = before.toISOString();
  const sheetRows = await db
    .selectFrom("sheet_bindings")
    .innerJoin("reports", "reports.id", "sheet_bindings.report_id")
    .select(["sheet_bindings.id as id", "sheet_bindings.report_id as reportId", "sheet_bindings.data_source_id as dataSourceId", "reports.json as json"])
    .where("sheet_bindings.updated_at", "<", cutoff)
    .execute();
  const sheetOrphans: string[] = [];
  for (const row of sheetRows) if (!dataSourceIdsOf(row.json).has(row.dataSourceId) && !(await inSomeChange(db, row))) sheetOrphans.push(row.id);
  let deleted = 0;
  if (sheetOrphans.length > 0) {
    // Still untouched: a rebind or save since the read keeps it.
    const del = db.deleteFrom("sheet_bindings").where("id", "in", sheetOrphans).where("updated_at", "<", cutoff);
    deleted += Number((await del.executeTakeFirst()).numDeletedRows);
  }

  for (const table of ["live_bindings", "saved_source_links"] as const) {
    const rows = await db
      .selectFrom(table)
      .innerJoin("reports", "reports.id", `${table}.report_id`)
      .select([`${table}.report_id as reportId`, `${table}.data_source_id as dataSourceId`, "reports.json as json"])
      .where(`${table}.updated_at`, "<", cutoff)
      .execute();
    for (const orphan of rows.filter((row) => !dataSourceIdsOf(row.json).has(row.dataSourceId))) {
      if (table === "saved_source_links" && (await inSomeVersion(db, orphan))) continue;
      if (await inSomeChange(db, orphan)) continue;
      const del = await db
        .deleteFrom(table)
        .where("report_id", "=", orphan.reportId)
        .where("data_source_id", "=", orphan.dataSourceId)
        .where("updated_at", "<", cutoff)
        .executeTakeFirst();
      deleted += Number(del.numDeletedRows);
    }
  }
  return deleted;
}

/**
 * The new account can't read what the old one bound until it is rebound. Run it in the transaction that stores the new
 * credential.
 */
export async function breakBindingsForReplacedAccount(db: Db, credentialUserId: string, now: Date): Promise<number> {
  const at = now.toISOString();
  const sheets = await db
    .updateTable("sheet_bindings")
    .set({ status: "broken", broken_reason: "account_replaced", last_failure_at: at, backoff_until: null, updated_at: at })
    .where("credential_user_id", "=", credentialUserId)
    .executeTakeFirst();
  const bigquery = await db
    .updateTable("live_bindings")
    .set({ last_error_reason: "account_replaced", last_error_at: at, updated_at: at })
    .where("connector", "=", GOOGLE_CONNECTOR)
    .where("credential_owner", "=", credentialUserId)
    .executeTakeFirst();
  return Number(sheets.numUpdatedRows) + Number(bigquery.numUpdatedRows);
}

async function credentialIsBroken(db: Db, credentialUserId: string): Promise<boolean> {
  const row = await db.selectFrom("google_credentials").select("status").where("user_id", "=", credentialUserId).executeTakeFirst();
  return Boolean(row && row.status !== "active");
}

/** Only bindings on that credential count, so nobody else's broken sources ever show. */
export async function brokenSourceCounts(db: Db, credentialUserId: string): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const brokenOnly = !(await credentialIsBroken(db, credentialUserId));
  const broken = await liveBindingsOfCredential(db, credentialUserId, { brokenOnly });
  if (broken.length === 0) return counts;
  const links = await db
    .selectFrom("saved_source_links as link")
    .innerJoin("reports", "reports.id", "link.report_id")
    .select(["link.report_id as reportId", "link.data_source_id as dataSourceId", "link.saved_id as savedId", "reports.json as json"])
    .where("link.saved_id", "in", [...new Set(broken.map((row) => row.reportId))])
    .execute();
  const using = links.filter((link) => dataSourceIdsOf(link.json).has(link.dataSourceId));
  for (const { reportId } of [...broken, ...using]) counts.set(reportId, (counts.get(reportId) ?? 0) + 1);
  return counts;
}

export type BrokenSource = {
  reportId: string;
  reportName: string;
  dataSourceId: string;
  sourceName: string;
  reason: BrokenReason;
  kind?: "bigquery";
  /** `reportId` is a saved source, which has a page of its own. */
  saved?: true;
};

/** Only that credential's own bindings, never a co-editor's. */
export async function brokenSourcesOf(db: Db, credentialUserId: string): Promise<BrokenSource[]> {
  const credentialBroken = await credentialIsBroken(db, credentialUserId);
  let sheetQuery = db
    .selectFrom("sheet_bindings")
    .innerJoin("reports", "reports.id", "sheet_bindings.report_id")
    .select([
      "sheet_bindings.report_id as reportId",
      "sheet_bindings.data_source_id as dataSourceId",
      "sheet_bindings.status as status",
      "sheet_bindings.broken_reason as brokenReason",
      "reports.name as reportName",
      "reports.kind as reportKind",
      "reports.json as json",
      "reports.updated_at as updatedAt",
    ])
    .where("sheet_bindings.credential_user_id", "=", credentialUserId);
  if (!credentialBroken) sheetQuery = sheetQuery.where("sheet_bindings.status", "=", "broken");

  let bqQuery = db
    .selectFrom("live_bindings")
    .innerJoin("reports", "reports.id", "live_bindings.report_id")
    .select([
      "live_bindings.report_id as reportId",
      "live_bindings.data_source_id as dataSourceId",
      "live_bindings.last_error_reason as brokenReason",
      "reports.name as reportName",
      "reports.kind as reportKind",
      "reports.json as json",
      "reports.updated_at as updatedAt",
    ])
    .where("live_bindings.connector", "=", GOOGLE_CONNECTOR)
    .where("live_bindings.credential_owner", "=", credentialUserId);
  if (!credentialBroken) bqQuery = bqQuery.where("live_bindings.last_error_reason", "in", [...BROKEN_REASONS]);

  const [sheetRows, bqRows] = await Promise.all([sheetQuery.execute(), bqQuery.execute()]);
  const combined = [
    ...sheetRows.map((row) => ({ ...row, kind: undefined })),
    ...bqRows.map((row) => ({
      ...row,
      status: isBrokenReason(row.brokenReason) ? "broken" : "active",
      kind: "bigquery" as const,
    })),
  ];
  combined.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : a.reportId < b.reportId ? -1 : a.reportId > b.reportId ? 1 : 0));

  const sourcesOf = new Map<string, DataSource[]>();
  const listed: (BrokenSource & { order: number })[] = [];
  for (const row of combined) {
    if (!sourcesOf.has(row.reportId)) {
      const parsed = parseReport(row.json);
      sourcesOf.set(row.reportId, parsed.ok ? parsed.report.dataSources : []);
    }
    const sources = sourcesOf.get(row.reportId)!;
    const index = sources.findIndex((ds) => ds.id === row.dataSourceId);
    if (index === -1) continue;
    const reason = brokenReasonOf(row, credentialBroken) ?? "credential_broken";
    listed.push({
      reportId: row.reportId,
      reportName: row.reportName,
      dataSourceId: row.dataSourceId,
      sourceName: sources[index]!.name,
      reason,
      ...(row.kind && { kind: row.kind }),
      ...(row.reportKind === "data" && { saved: true as const }),
      order: index,
    });
  }
  const reportOrder = [...new Set(listed.map((s) => s.reportId))];
  listed.sort((a, b) => reportOrder.indexOf(a.reportId) - reportOrder.indexOf(b.reportId) || a.order - b.order);
  return listed.map(({ order: _order, ...source }) => source);
}

/** A source unbound and bound again starts over at revision 1, so the revision alone doesn't tell. */
export const isSameBinding = (a: Binding | null, b: Binding): a is Binding => a?.id === b.id && a.revision === b.revision;

/**
 * Only as the caller read it: `false` when it has since been replaced. Its lock goes with it, so no running refresh
 * publishes, and its current snapshot moves onto the report in the same transaction so unlinking never loses data or
 * resurrects a larger replaced snapshot.
 */
export async function deleteBinding(db: Db, existing: Binding): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    if (!(await holdWorkspace(trx, existing.workspaceId))) return false;
    const current = await trx
      .selectFrom("sheet_bindings")
      .selectAll()
      .where("id", "=", existing.id)
      .where("revision", "=", existing.revision)
      .executeTakeFirst();
    if (!current) return false;
    const result = await trx.deleteFrom("sheet_bindings").where("id", "=", existing.id).where("revision", "=", existing.revision).executeTakeFirst();
    if (Number(result.numDeletedRows) === 0) return false;
    await preserveBindingSnapshots(trx, [bindingOf(current)]);
    return true;
  });
}

/** Same semantics as the browser's `applyBoundSources`. */
export function withBindingSnapshots(report: Report, bindings: readonly Binding[]): Report {
  const bySource = new Map<string, Binding>();
  for (const binding of bindings) {
    if (binding.snapshotHash && binding.lastCheckedAt) bySource.set(binding.dataSourceId, binding);
  }
  if (bySource.size === 0 || !report.dataSources.some((ds) => bySource.has(ds.id))) return report;
  return {
    ...report,
    dataSources: report.dataSources.map((ds) => {
      const binding = bySource.get(ds.id);
      if (!binding || !binding.snapshotHash || !binding.lastCheckedAt) return ds;
      const rowCount = binding.rowCount ?? ds.rowCount ?? 0;
      return {
        ...ds,
        rowCount,
        snapshot: { hash: binding.snapshotHash, rowCount, createdAt: binding.lastCheckedAt },
      };
    }),
  };
}

/** So deleting the binding keeps the last snapshot openable and safe from gc. */
export async function preserveBindingSnapshots(trx: Db, bindings: readonly Binding[]): Promise<void> {
  const byReport = new Map<string, Binding[]>();
  for (const binding of bindings) {
    if (!binding.snapshotHash || !binding.lastCheckedAt) continue;
    const list = byReport.get(binding.reportId) ?? [];
    list.push(binding);
    byReport.set(binding.reportId, list);
  }
  for (const [reportId, reportBindings] of byReport) {
    const row = await trx.selectFrom("reports").select(["workspace_id", "json"]).where("id", "=", reportId).executeTakeFirst();
    if (!row) continue;
    const parsed = parseReport(row.json);
    if (!parsed.ok) continue;
    const next = withBindingSnapshots(parsed.report, reportBindings);
    const nextJson = serializeReport(next);
    if (nextJson !== row.json) {
      await trx.updateTable("reports").set((eb) => ({ json: nextJson, rev: eb("rev", "+", 1) })).where("id", "=", reportId).execute();
    }
    await writeRefs(trx, row.workspace_id, reportId, { kind: "report", id: reportId }, nextJson);
  }
}

export async function deleteBindingsForCredential(trx: Db, credentialUserId: string, opts: { workspaceId?: string } = {}): Promise<number> {
  const workspaceIds =
    opts.workspaceId !== undefined
      ? [opts.workspaceId]
      : (
          await trx
            .selectFrom("sheet_bindings")
            .select("workspace_id")
            .distinct()
            .where("credential_user_id", "=", credentialUserId)
            .orderBy("workspace_id", "asc")
            .execute()
        ).map((row) => row.workspace_id);
  for (const workspaceId of workspaceIds) {
    await holdWorkspace(trx, workspaceId);
  }
  let deleted = 0;
  let del = trx.deleteFrom("sheet_bindings").where("credential_user_id", "=", credentialUserId);
  if (opts.workspaceId !== undefined) del = del.where("workspace_id", "=", opts.workspaceId);
  const removed = await del.returningAll().execute();
  if (removed.length > 0) {
    deleted += removed.length;
    await preserveBindingSnapshots(trx, removed.map(bindingOf));
  }
  let delBq = trx.deleteFrom("live_bindings").where("connector", "=", GOOGLE_CONNECTOR).where("credential_owner", "=", credentialUserId);
  if (opts.workspaceId !== undefined) {
    delBq = delBq.where("report_id", "in", trx.selectFrom("reports").select("id").where("workspace_id", "=", opts.workspaceId));
  }
  deleted += Number((await delBq.executeTakeFirst()).numDeletedRows);
  return deleted;
}

export async function deleteBindingsForReportUser(trx: Db, reportId: string, credentialUserId: string): Promise<number> {
  const report = await trx.selectFrom("reports").select("workspace_id").where("id", "=", reportId).executeTakeFirst();
  if (report) await holdWorkspace(trx, report.workspace_id);
  let deleted = 0;
  const removed = await trx
    .deleteFrom("sheet_bindings")
    .where("report_id", "=", reportId)
    .where("credential_user_id", "=", credentialUserId)
    .returningAll()
    .execute();
  if (removed.length > 0) {
    deleted += removed.length;
    await preserveBindingSnapshots(trx, removed.map(bindingOf));
  }
  const live = await trx.deleteFrom("live_bindings").where("report_id", "=", reportId).where("credential_owner", "=", credentialUserId).executeTakeFirst();
  return deleted + Number(live.numDeletedRows);
}

function normalizedRange(value: string | undefined): string {
  const raw = value?.trim() ?? "";
  if (!raw) return "";
  try {
    return normalizeA1Range(raw) ?? "";
  } catch {
    return raw.toUpperCase();
  }
}

function rangeMatchesBinding(rangeText: string | undefined, bindingRange: GridRange): boolean {
  const raw = rangeText?.trim() ?? "";
  let parsed: Omit<GridRange, "sheetId"> = {};
  if (raw) {
    try {
      parsed = parseA1Range(raw);
    } catch {
      return false;
    }
  }
  return (
    parsed.startRowIndex === bindingRange.startRowIndex &&
    parsed.endRowIndex === bindingRange.endRowIndex &&
    parsed.startColumnIndex === bindingRange.startColumnIndex &&
    parsed.endColumnIndex === bindingRange.endColumnIndex
  );
}

function sourceChangedBoundTarget(currentDs: DataSource | undefined, incomingDs: DataSource | undefined, binding: Binding): boolean {
  if (!incomingDs) return false;
  if (currentDs?.sheet) {
    const next = incomingDs.sheet;
    if (!next) return true;
    const prev = currentDs.sheet;
    return (
      next.id !== prev.id ||
      (next.gid ?? "") !== (prev.gid ?? "") ||
      normalizedRange(next.range) !== normalizedRange(prev.range) ||
      Boolean(next.private) !== Boolean(prev.private) ||
      Boolean(next.published) !== Boolean(prev.published)
    );
  }
  const next = incomingDs.sheet;
  if (!next || !next.private || next.published) return true;
  if (next.id !== binding.fileId) return true;
  if (next.gid !== undefined && Number(next.gid) !== binding.range.sheetId) return true;
  return !rangeMatchesBinding(next.range, binding.range);
}

/** A raw report PUT must not repoint a source bound to someone else's credential at another sheet, tab or range. */
export function foreignRebindAttempt(currentReport: Report | null, incomingReport: Report, foreignBindings: readonly Binding[]): boolean {
  if (foreignBindings.length === 0) return false;
  const currentById = new Map((currentReport?.dataSources ?? []).map((ds) => [ds.id, ds]));
  const incomingById = new Map(incomingReport.dataSources.map((ds) => [ds.id, ds]));
  return foreignBindings.some((binding) => sourceChangedBoundTarget(currentById.get(binding.dataSourceId), incomingById.get(binding.dataSourceId), binding));
}
