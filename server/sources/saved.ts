/**
 * Saved sources: a workspace's data, each kept once in a document of its own and linked from the reports that use it.
 * Sources added in a report are saved with its first save. See docs/internals/03_data-sources.md.
 */
import { createEmptyReport } from "../../src/document/factory";
import { sameValue } from "../../src/document/history";
import { parseReport, serializeReport } from "../../src/document/serialize";
import { isLiveSource, type DataSource, type Report } from "../../src/document/types";
import { deleteReportRefs, heldBlobs, holdBlobs, referencesOf, writeRefs } from "../blobs/refs";
import { bindingOf, dataSourceIdsOf, isPublicSheet, PUBLIC_SHEET } from "../bindings/store";
import type { Db } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";
import { SERVER_CREDENTIAL_OWNER } from "../google/credentials";
import { uuidv7 } from "../ids";
import type { Logger } from "../log";
import { membershipRole } from "../users";
import { keeperOf } from "./links";

export class SavedSourceRefusal extends Error {
  constructor(readonly wording: string) {
    super(wording);
  }
}

const NAME_TAKEN = "Another data source already has this name.";

const sourceIn = (json: string): DataSource | undefined => {
  const parsed = parseReport(json);
  return parsed.ok ? parsed.report.dataSources[0] : undefined;
};

/** Who a save is by, as connections name their owners. `null` is the implicit user, or a save from before they were kept. */
const personOf = (by: string | null): string => by ?? SERVER_CREDENTIAL_OWNER;

/** What everyone may use, and what `person` alone may. */
const usableBy = (db: Db, workspaceId: string, person: string) =>
  db
    .selectFrom("reports")
    .where("workspace_id", "=", workspaceId)
    .where("kind", "=", "data")
    .where((eb) => eb.or([eb("owner", "is", null), eb("shared", "=", 1), eb("owner", "=", person)]));

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

async function namesTaken(trx: Db, workspaceId: string, person: string, except?: string): Promise<string[]> {
  const rows = await usableBy(trx, workspaceId, person).select(["id", "name"]).execute();
  return rows.filter((row) => row.id !== except).map((row) => row.name);
}

/** "Orders", or "Orders (2)" when that is taken. */
async function freeName(trx: Db, workspaceId: string, person: string, wanted: string, except?: string): Promise<string> {
  const taken = await namesTaken(trx, workspaceId, person, except);
  const base = wanted.trim() || "Untitled data";
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} (${n})`;
    if (!taken.some((other) => sameName(other, name))) return name;
  }
}

const named = (report: Report, name: string): Report => ({ ...report, name, dataSources: report.dataSources.map((ds) => ({ ...ds, name })) });

/**
 * Moves the data and connection of each source that has any into a saved source, run in the transaction that saves the
 * report. A connection of someone who isn't in the workspace stays in the report they were given.
 */
export async function saveSources(trx: Db, to: { workspaceId: string; reportId: string; by: string | null; at: string }, report: Report): Promise<void> {
  const { workspaceId, reportId, by, at } = to;
  const linked = await trx.selectFrom("saved_source_links").select("data_source_id").where("report_id", "=", reportId).execute();
  const fresh = report.dataSources.filter((ds) => !linked.some((link) => link.data_source_id === ds.id));
  if (fresh.length === 0) return;
  const ids = fresh.map((ds) => ds.id);
  const live = await trx.selectFrom("live_bindings").selectAll().where("report_id", "=", reportId).where("data_source_id", "in", ids).execute();
  const sheets = await trx.selectFrom("sheet_bindings").selectAll().where("report_id", "=", reportId).where("data_source_id", "in", ids).execute();
  const files = await trx
    .selectFrom("report_files")
    .innerJoin("blobs", (join) => join.onRef("blobs.workspace_id", "=", "report_files.workspace_id").onRef("blobs.sha256", "=", "report_files.sha256"))
    .selectAll("report_files")
    .where("report_files.report_id", "=", reportId)
    .where("report_files.file_id", "in", ids)
    .where("blobs.kind", "=", "snapshot")
    .execute();
  const members = new Map<string, boolean>();
  const isMember = async (userId: string) => {
    if (!members.has(userId)) members.set(userId, userId === SERVER_CREDENTIAL_OWNER || Boolean(await membershipRole(trx, userId, workspaceId)));
    return members.get(userId)!;
  };
  let moved = false;
  for (const ds of fresh) {
    const table = isLiveSource(ds) ? live.find((row) => row.data_source_id === ds.id) : undefined;
    const sheet = ds.sheet && sheets.find((row) => row.data_source_id === ds.id);
    const file = isLiveSource(ds) ? undefined : files.find((row) => row.file_id === ds.id);
    // A private sheet is uploaded before it is connected, and until then nobody is known to own it.
    if (!table && !sheet && (!file || ds.sheet?.private)) continue;
    const owner = table?.credential_owner ?? (sheet && !isPublicSheet(bindingOf(sheet)) ? sheet.credential_user_id : null);
    if (owner !== null && !(await isMember(owner))) continue;

    const same = file && !sheet ? await copyOf(trx, workspaceId, ds.id, file.sha256) : undefined;
    const savedId = same ?? uuidv7();
    if (!same) {
      const name = await freeName(trx, workspaceId, owner ?? personOf(by), ds.name);
      const document: Report = { ...createEmptyReport(name), id: savedId, dataSources: [{ ...ds, name }] };
      const json = serializeReport(document);
      await trx
        .insertInto("reports")
        .values({ id: savedId, workspace_id: workspaceId, name, owner, rev: 1, updated_by: by, created_at: at, updated_at: at, json, kind: "data", shared: 0 })
        .execute();
      const given = [...(await heldBlobs(trx, workspaceId, reportId, ds.snapshot ? [ds.snapshot.hash] : [])), ...(sheet?.snapshot_hash ? [sheet.snapshot_hash] : []), ...(file ? [file.sha256] : [])];
      await holdBlobs(trx, workspaceId, savedId, given);
      if (file) await trx.insertInto("report_files").values({ ...file, size: Number(file.size), report_id: savedId }).execute();
      if (sheet) await trx.updateTable("sheet_bindings").set({ report_id: savedId }).where("id", "=", sheet.id).execute();
      // Inserted rather than moved: a query may be caching a result under the old row, and that goes with it.
      if (table) await trx.insertInto("live_bindings").values({ ...table, report_id: savedId }).execute();
      await writeRefs(trx, workspaceId, savedId, { kind: "report", id: savedId }, json);
    }
    if (table) await trx.deleteFrom("live_bindings").where("report_id", "=", reportId).where("data_source_id", "=", ds.id).execute();
    if (file) await trx.deleteFrom("report_files").where("report_id", "=", reportId).where("file_id", "=", ds.id).execute();
    await trx
      .insertInto("saved_source_links")
      .values({ report_id: reportId, data_source_id: ds.id, saved_id: savedId, linked_by: owner ?? personOf(by), created_at: at, updated_at: at })
      .execute();
    moved = true;
  }
  if (moved) await writeRefs(trx, workspaceId, reportId, { kind: "report", id: reportId }, serializeReport(report));
}

/** Reports duplicated before sources were saved have the same source with the same file, which is one saved source. */
async function copyOf(trx: Db, workspaceId: string, dataSourceId: string, sha256: string): Promise<string | undefined> {
  const row = await trx
    .selectFrom("report_files")
    .innerJoin("reports", "reports.id", "report_files.report_id")
    .select("reports.id")
    .where("reports.workspace_id", "=", workspaceId)
    .where("reports.kind", "=", "data")
    .where("reports.owner", "is", null)
    .where("report_files.file_id", "=", dataSourceId)
    .where("report_files.sha256", "=", sha256)
    .executeTakeFirst();
  return row?.id;
}

/**
 * While one report alone uses a saved source and neither was changed without the other, the two stay alike, so the name,
 * field types and formulas someone sets up in the report are what the next report starts from.
 */
export async function keepAlike(trx: Db, { workspaceId, reportId, by, at }: { workspaceId: string; reportId: string; by: string | null; at: string }, previous: Report, next: Report): Promise<void> {
  const settings = ["description", "fields", "parameters"] as const;
  for (const ds of next.dataSources) {
    const before = previous.dataSources.find((source) => source.id === ds.id);
    if (!before || (before.name === ds.name && settings.every((key) => sameValue(before[key], ds[key])))) continue;
    const link = await trx.selectFrom("saved_source_links").select("saved_id").where("report_id", "=", reportId).where("data_source_id", "=", ds.id).executeTakeFirst();
    if (!link?.saved_id || (await usedElsewhere(trx, link.saved_id, reportId))) continue;
    const saved = await trx.selectFrom("reports").select(["name", "owner"]).where("id", "=", link.saved_id).executeTakeFirstOrThrow();
    const follows = before.name !== ds.name && sameName(saved.name.replace(/ \(\d+\)$/, ""), before.name.trim().replace(/ \(\d+\)$/, ""));
    const name = follows ? await freeName(trx, workspaceId, personOf(saved.owner ?? by), ds.name, link.saved_id) : saved.name;
    await changeSaved(trx, link.saved_id, at, (kept) => {
      const changed: DataSource = { ...kept, name };
      for (const key of settings) if (sameValue(kept[key], before[key])) Object.assign(changed, { [key]: ds[key] });
      return changed;
    });
  }
}

export async function usedElsewhere(db: Db, savedId: string, reportId: string): Promise<boolean> {
  const other = await db.selectFrom("saved_source_links").select("report_id").where("saved_id", "=", savedId).where("report_id", "!=", reportId).executeTakeFirst();
  return Boolean(other);
}

/**
 * A saved source's document holds its one source, under its name, and nothing else. It is everyone's unless it runs on
 * someone's account; while it is being made that isn't known, so it is its maker's.
 */
export async function settleSaved(trx: Db, { workspaceId, id, by }: { workspaceId: string; id: string; by: string | null }, previous: { json: string; name: string }, next: Report): Promise<Report> {
  const before = parseReport(previous.json);
  const had = before.ok ? before.report.dataSources[0] : undefined;
  const [ds, ...others] = next.dataSources;
  if (others.length > 0 || (had && ds?.id !== had.id)) throw new SavedSourceRefusal("A saved data source can't be swapped for another. Add the other one on the Data page.");
  if (!ds) return before.ok ? before.report : next;
  const connected =
    isLiveSource(ds) || ds.sheet?.private || (await trx.selectFrom("sheet_bindings").select("id").where("report_id", "=", id).where("credential_user_id", "!=", PUBLIC_SHEET).executeTakeFirst());
  if (!connected) await trx.updateTable("reports").set({ owner: null }).where("id", "=", id).execute();
  const name = had ? previous.name : await freeName(trx, workspaceId, personOf(by), ds.name, id);
  return named({ ...next, pages: before.ok ? before.report.pages : next.pages }, name);
}

/** Run holding the workspace. An open editor takes the change in, as it does anyone else's save. */
async function changeSaved(trx: Db, savedId: string, at: string, change: (ds: DataSource) => DataSource): Promise<void> {
  const row = await trx.selectFrom("reports").select(["workspace_id", "json"]).where("id", "=", savedId).where("kind", "=", "data").executeTakeFirst();
  const parsed = row && parseReport(row.json);
  if (!parsed?.ok || !parsed.report.dataSources[0]) return;
  const ds = change(parsed.report.dataSources[0]);
  const json = serializeReport(named({ ...parsed.report, dataSources: [ds] }, ds.name));
  if (json === row!.json) return;
  await trx.updateTable("reports").set((eb) => ({ name: ds.name, json, updated_at: at, rev: eb("rev", "+", 1) })).where("id", "=", savedId).execute();
  await writeRefs(trx, row!.workspace_id, savedId, { kind: "report", id: savedId }, json);
}

/** New data, or another tab, that arrived through a report: the saved source and every other report show it too. */
export async function takeData(db: Db, savedId: string, workspaceId: string, at: Date, data: Partial<Pick<DataSource, "snapshot" | "rowCount" | "sheet" | "fileName">>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    if (await holdWorkspace(trx, workspaceId)) await changeSaved(trx, savedId, at.toISOString(), (ds) => ({ ...ds, ...data }));
  });
}

/**
 * Which document a change to a source's data belongs to. Someone given one report may not change data that other reports
 * use. A source that lost its saved source is the report's own again.
 */
export async function keeperToChange(db: Db, { reportId, dataSourceId, manage }: { reportId: string; dataSourceId: string; manage: boolean }): Promise<string> {
  const keeper = await keeperOf(db, reportId, dataSourceId);
  if (keeper === null) {
    await db.deleteFrom("saved_source_links").where("report_id", "=", reportId).where("data_source_id", "=", dataSourceId).execute();
    return reportId;
  }
  if (keeper !== reportId && !manage && (await usedElsewhere(db, keeper, reportId))) {
    throw new SavedSourceRefusal("Other reports use this data too, so only the workspace's own members can change it.");
  }
  return keeper;
}

/** A source connected on another person's account is that person's from then on, in every report that uses it. */
export async function setOwner(db: Db, savedId: string, owner: string | null): Promise<void> {
  const changed = await db
    .updateTable("reports")
    .set({ owner })
    .where("id", "=", savedId)
    .where("kind", "=", "data")
    .where((eb) => (owner === null ? eb("owner", "is not", null) : eb.or([eb("owner", "is", null), eb("owner", "!=", owner)])))
    .executeTakeFirst();
  if (Number(changed.numUpdatedRows) > 0 && owner !== null) await db.updateTable("saved_source_links").set({ linked_by: owner }).where("saved_id", "=", savedId).execute();
}

/** `null` when the person can't use it. */
async function usable(db: Db, workspaceId: string, savedId: string, person: string) {
  const row = await usableBy(db, workspaceId, person).selectAll().where("id", "=", savedId).executeTakeFirst();
  const source = row && sourceIn(row.json);
  return row && source ? { row, source } : null;
}

/** Returns the source as the report should hold it. Linked before the report names it, as an upload is. */
export async function linkSaved(trx: Db, to: { workspaceId: string; reportId: string; by: string | null; at: string }, savedId: string): Promise<DataSource> {
  const found = await usable(trx, to.workspaceId, savedId, personOf(to.by));
  if (!found) throw new SavedSourceRefusal("This data source isn't there any more, or isn't shared with you.");
  const { source } = found;
  const taken = await trx.selectFrom("saved_source_links").select("saved_id").where("report_id", "=", to.reportId).where("data_source_id", "=", source.id).executeTakeFirst();
  if (taken?.saved_id && taken.saved_id !== savedId) throw new SavedSourceRefusal(`This report already uses an older copy of "${source.name}". Remove that one first.`);
  const link = { saved_id: savedId, linked_by: personOf(to.by), updated_at: to.at };
  await trx
    .insertInto("saved_source_links")
    .values({ report_id: to.reportId, data_source_id: source.id, ...link, created_at: to.at })
    .onConflict((oc) => oc.columns(["report_id", "data_source_id"]).doUpdateSet(link))
    .execute();
  return source;
}

export type SavedSource = {
  id: string;
  name: string;
  source: DataSource;
  /** `null`: everyone's. */
  owner: string | null;
  shared: boolean;
  updatedAt: string;
  reports: { id: string; name: string }[];
};

/** Everything the person can use, by name. */
export async function savedSourcesOf(db: Db, workspaceId: string, person: string): Promise<SavedSource[]> {
  const rows = await usableBy(db, workspaceId, person).selectAll().execute();
  const links = await db
    .selectFrom("saved_source_links as link")
    .innerJoin("reports as saved", "saved.id", "link.saved_id")
    .innerJoin("reports as report", "report.id", "link.report_id")
    .select(["link.saved_id as savedId", "link.data_source_id as dataSourceId", "report.id as id", "report.name as name", "report.json as json"])
    .where("saved.workspace_id", "=", workspaceId)
    .orderBy("report.updated_at", "desc")
    .execute();
  // One removed from a report stays linked for a while, so undo brings it back with its data.
  const using = links.filter((link) => dataSourceIdsOf(link.json).has(link.dataSourceId));
  return rows
    .flatMap((row) => {
      const source = sourceIn(row.json);
      if (!source) return [];
      const reports = using.filter((link) => link.savedId === row.id).map(({ id, name }) => ({ id, name }));
      return [{ id: row.id, name: row.name, source, owner: row.owner, shared: Number(row.shared) === 1, updatedAt: row.updated_at, reports }];
    })
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

export async function renameSaved(db: Db, workspaceId: string, savedId: string, person: string, name: string, at: Date): Promise<void> {
  const wanted = name.trim();
  if (!wanted) throw new SavedSourceRefusal("Give the data source a name.");
  await db.transaction().execute(async (trx) => {
    await holdWorkspace(trx, workspaceId);
    if ((await namesTaken(trx, workspaceId, person, savedId)).some((other) => sameName(other, wanted))) throw new SavedSourceRefusal(NAME_TAKEN);
    await changeSaved(trx, savedId, at.toISOString(), (ds) => ({ ...ds, name: wanted }));
  });
}

/** Its owner decides, and may take it back: reports other people brought it into then lose it. */
export async function shareSaved(db: Db, workspaceId: string, savedId: string, owner: string, shared: boolean): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await holdWorkspace(trx, workspaceId);
    const row = await trx.selectFrom("reports").select("name").where("id", "=", savedId).where("kind", "=", "data").where("owner", "=", owner).executeTakeFirst();
    if (!row) return false;
    if (shared && (await usableBy(trx, workspaceId, "").select(["id", "name"]).execute()).filter((other) => other.id !== savedId).map((other) => other.name).some((other) => sameName(other, row.name))) {
      throw new SavedSourceRefusal(`The workspace already has a data source called "${row.name}". Rename this one first.`);
    }
    await trx.updateTable("reports").set({ shared: shared ? 1 : 0 }).where("id", "=", savedId).execute();
    return true;
  });
}

/** Reports that use it keep everything but its data. Theirs alone to delete, when it has an owner. */
export async function deleteSaved(db: Db, workspaceId: string, savedId: string, person: string): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await holdWorkspace(trx, workspaceId);
    const row = await trx.selectFrom("reports").select("owner").where("workspace_id", "=", workspaceId).where("id", "=", savedId).where("kind", "=", "data").executeTakeFirst();
    if (!row) return true;
    if (row.owner !== null && row.owner !== person) return false;
    await remove(trx, workspaceId, savedId);
    return true;
  });
}

async function remove(trx: Db, workspaceId: string, savedId: string): Promise<void> {
  await deleteReportRefs(trx, workspaceId, savedId);
  await trx.deleteFrom("reports").where("id", "=", savedId).execute();
}

/** Someone is leaving: what only they could use goes, and what reports still use becomes the workspace's. */
export async function releaseSaved(trx: Db, owner: string, opts: { workspaceId?: string } = {}): Promise<void> {
  const rows = await trx
    .selectFrom("reports")
    .select(["id", "workspace_id", "shared"])
    .where("owner", "=", owner)
    .where("kind", "=", "data")
    .$if(opts.workspaceId !== undefined, (query) => query.where("workspace_id", "=", opts.workspaceId!))
    .execute();
  for (const row of rows) {
    if (Number(row.shared) === 1 || (await usedElsewhere(trx, row.id, row.id))) await trx.updateTable("reports").set({ owner: null }).where("id", "=", row.id).execute();
    else await remove(trx, row.workspace_id, row.id);
  }
}

/** A saved source whose first data never arrived, such as an "Add data" someone cancelled. */
export async function dropEmptySaved(db: Db, before: Date): Promise<void> {
  const rows = await db.selectFrom("reports").select(["id", "workspace_id", "json"]).where("kind", "=", "data").where("updated_at", "<", before.toISOString()).execute();
  for (const row of rows) {
    if (referencesOf(row.json).fileIds.length === 0) await db.transaction().execute((trx) => remove(trx, row.workspace_id, row.id));
  }
}

/** Reports made before sources were saved: each one's sources move across, in the background after an upgrade. */
export async function saveExistingSources(db: Db, log: Logger, signal: AbortSignal): Promise<void> {
  const waiting = (table: "sheet_bindings" | "live_bindings") =>
    db
      .selectFrom(table)
      .innerJoin("reports", "reports.id", `${table}.report_id`)
      .select("reports.id")
      .distinct()
      .where("reports.kind", "=", "report");
  const files = db
    .selectFrom("report_files")
    .innerJoin("reports", "reports.id", "report_files.report_id")
    .innerJoin("blobs", (join) => join.onRef("blobs.workspace_id", "=", "report_files.workspace_id").onRef("blobs.sha256", "=", "report_files.sha256"))
    .select("reports.id")
    .distinct()
    .where("reports.kind", "=", "report")
    .where("blobs.kind", "=", "snapshot");
  const ids = new Set((await Promise.all([waiting("sheet_bindings").execute(), waiting("live_bindings").execute(), files.execute()])).flat().map((row) => row.id));
  for (const id of ids) {
    if (signal.aborted) return;
    await db
      .transaction()
      .execute(async (trx) => {
        const found = await trx.selectFrom("reports").select("workspace_id").where("id", "=", id).executeTakeFirst();
        if (!found || !(await holdWorkspace(trx, found.workspace_id))) return;
        const row = await trx.selectFrom("reports").select(["json", "updated_by"]).where("id", "=", id).executeTakeFirst();
        const parsed = row && parseReport(row.json);
        if (parsed?.ok) await saveSources(trx, { workspaceId: found.workspace_id, reportId: id, by: row!.updated_by ?? null, at: new Date().toISOString() }, parsed.report);
      })
      .catch((error: unknown) => log.warn(`Saving the data sources of report ${id}: ${String(error)}`));
  }
}
