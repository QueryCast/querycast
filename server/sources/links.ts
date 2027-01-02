/**
 * A saved source keeps one data source's data and connection, and reports link to it. Everything that looks up a report's
 * data asks here first where that source is kept. See docs/internals/03_data-sources.md.
 */
import type { Db } from "../db/schema";

const linksOf = (db: Db, reportId: string) =>
  db
    .selectFrom("saved_source_links as link")
    .leftJoin("reports as saved", "saved.id", "link.saved_id")
    .select(["link.data_source_id as dataSourceId", "link.saved_id as savedId", "link.linked_by as linkedBy", "saved.owner as owner", "saved.shared as shared", "saved.json as json"])
    .where("link.report_id", "=", reportId);

type Link = { savedId: string | null; linkedBy: string | null; owner: string | null; shared: number | null | undefined };

/** A source its owner stopped sharing goes on working only in the reports they brought it into. */
const keeperIn = ({ savedId, linkedBy, owner, shared }: Link): string | null => (savedId !== null && (owner === null || Number(shared) === 1 || linkedBy === owner) ? savedId : null);

/**
 * The id of the saved source that keeps this source, or the report's own when it isn't saved. `null`: the report may no
 * longer read it, because it was deleted or isn't shared any more.
 */
export async function keeperOf(db: Db, reportId: string, dataSourceId: string): Promise<string | null> {
  const link = await linksOf(db, reportId).clearSelect().select(["link.saved_id as savedId", "link.linked_by as linkedBy", "saved.owner as owner", "saved.shared as shared"]).where("link.data_source_id", "=", dataSourceId).executeTakeFirst();
  return link ? keeperIn(link) : reportId;
}

/** The same for each of the report's linked sources. One without an entry is kept by the report. */
export async function keepersOf(db: Db, reportId: string): Promise<Map<string, string | null>> {
  const links = await linksOf(db, reportId).clearSelect().select(["link.data_source_id as dataSourceId", "link.saved_id as savedId", "link.linked_by as linkedBy", "saved.owner as owner", "saved.shared as shared"]).execute();
  return new Map(links.map((link) => [link.dataSourceId, keeperIn(link)]));
}

/** The documents that may hold the report's rows and files: itself and the saved sources it may use. */
export async function readThrough(db: Db, reportId: string): Promise<string[]> {
  return [reportId, ...[...(await keepersOf(db, reportId)).values()].filter((id): id is string => id !== null)];
}

/** Of rows kept under `(report_id, data_source_id)`, those that answer for this report's sources. */
export function keptFor<T extends { report_id: string; data_source_id: string }>(reportId: string, keepers: ReadonlyMap<string, string | null>, rows: readonly T[]): T[] {
  return rows.filter((row) => (keepers.has(row.data_source_id) ? keepers.get(row.data_source_id) : reportId) === row.report_id);
}

/**
 * The report's JSON with what its saved sources hold now: another report may have replaced a file, or picked another tab,
 * since this one was saved. One it may no longer read has no data, so the editor asks for it again.
 */
export async function withSavedData(db: Db, reportId: string, json: string): Promise<string> {
  const links = await linksOf(db, reportId).execute();
  if (links.length === 0) return json;
  const report = JSON.parse(json) as { dataSources?: Record<string, unknown>[] };
  const byId = new Map(links.map((link) => [link.dataSourceId, link]));
  let changed = false;
  const dataSources = report.dataSources?.map((ds) => {
    const link = byId.get(String(ds.id));
    if (!link) return ds;
    const kept = keeperIn(link) === null ? undefined : (JSON.parse(link.json!) as typeof report).dataSources?.[0];
    const next = { ...ds, rowCount: kept?.rowCount, snapshot: kept?.snapshot, ...(kept && { fileName: kept.fileName, workbookSheet: kept.workbookSheet }), ...(kept?.sheet !== undefined && { sheet: kept.sheet }) };
    const data = (source: Record<string, unknown>) => JSON.stringify([source.rowCount, source.snapshot, source.fileName, source.workbookSheet, source.sheet]);
    changed ||= data(ds) !== data(next);
    return next;
  });
  return changed ? JSON.stringify({ ...report, dataSources }) : json;
}
