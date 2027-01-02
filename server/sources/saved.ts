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
import { keeperOf, keepersOf } from "./links";

export class SavedSourceRefusal extends Error {
  constructor(readonly wording: string) {
    super(wording);
  }
}

class NothingStored extends Error {}

const nameTaken = (name: string) => `Your workspace already has a data source called "${name}".`;

const sourceIn = (json: string): DataSource | undefined => {
  const parsed = parseReport(json);
  return parsed.ok ? parsed.report.dataSources[0] : undefined;
};

/** Who a save is by, as connections name their owners. `null` is the implicit user, or a save from before they were kept. */
const personOf = (by: string | null): string => by ?? SERVER_CREDENTIAL_OWNER;

const isMember = async (db: Db, workspaceId: string, person: string): Promise<boolean> => person === SERVER_CREDENTIAL_OWNER || Boolean(await membershipRole(db, person, workspaceId));

const allSaved = (db: Db, workspaceId: string) => db.selectFrom("reports").where("workspace_id", "=", workspaceId).where("kind", "=", "data");

/** What everyone may use, and what `person` alone may. */
const usableBy = (db: Db, workspaceId: string, person: string) => allSaved(db, workspaceId).where((eb) => eb.or([eb("owner", "is", null), eb("shared", "=", 1), eb("owner", "=", person)]));

/** Who sees a source: `null` is everyone. */
const audienceOf = ({ owner, shared }: { owner: string | null; shared?: number | undefined }): string | null => (Number(shared) === 1 ? null : owner);

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** One that everyone sees appears in every list, so its name has to be free in all of them. */
async function isNameTaken(trx: Db, { workspaceId, audience, except }: { workspaceId: string; audience: string | null; except?: string }): Promise<(name: string) => boolean> {
  const beside = audience === null ? allSaved(trx, workspaceId) : usableBy(trx, workspaceId, audience);
  const taken = (await beside.select(["id", "name"]).execute()).filter((row) => row.id !== except);
  return (name) => taken.some((row) => sameName(row.name, name));
}

/** "Orders", or "Orders (2)" when that is taken. */
async function freeName(trx: Db, list: Parameters<typeof isNameTaken>[1], wanted: string): Promise<string> {
  const taken = await isNameTaken(trx, list);
  const base = wanted.trim() || "Untitled data";
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} (${n})`;
    if (!taken(name)) return name;
  }
}

const NOT_SWAPPED = "A saved data source can't be swapped for another. Add the other one on the Data page.";

const NOT_THEIRS = "This data source isn't there any more, or isn't shared with you.";

const named = (report: Report, name: string): Report => ({ ...report, name, dataSources: report.dataSources.map((ds) => ({ ...ds, name })) });

/**
 * Moves the data and connection of each source that has any into a saved source, run in the transaction that saves the
 * report. What someone outside the workspace added to the report stays in it.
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
  const belongs = async (person: string) => {
    if (!members.has(person)) members.set(person, await isMember(trx, workspaceId, person));
    return members.get(person)!;
  };
  let moved = false;
  let history: Map<string, string[]> | undefined;
  for (const ds of fresh) {
    const table = isLiveSource(ds) ? live.find((row) => row.data_source_id === ds.id) : undefined;
    const sheet = ds.sheet && sheets.find((row) => row.data_source_id === ds.id);
    const file = isLiveSource(ds) ? undefined : files.find((row) => row.file_id === ds.id);
    // A private sheet is uploaded before it is connected, and until then nobody is known to own it.
    if (!table && !sheet && (!file || ds.sheet?.private)) continue;
    const owner = table?.credential_owner ?? (sheet && !isPublicSheet(bindingOf(sheet)) ? sheet.credential_user_id : null);
    const addedBy = owner ?? (sheet ? sheet.bound_by : file?.created_by);
    if (addedBy && !(await belongs(addedBy))) continue;

    const same = file && !sheet ? await copyOf(trx, workspaceId, ds.id, file.sha256) : undefined;
    const savedId = same ?? uuidv7();
    history ??= await heldByVersions(trx, workspaceId, reportId);
    const given = [
      ...(await heldBlobs(trx, workspaceId, reportId, ds.snapshot ? [ds.snapshot.hash] : [])),
      ...(sheet?.snapshot_hash ? [sheet.snapshot_hash] : []),
      ...(file ? [file.sha256] : []),
      ...(history.get(ds.id) ?? []),
    ];
    if (!same) {
      const name = await freeName(trx, { workspaceId, audience: owner }, ds.name);
      const document: Report = { ...createEmptyReport(name), id: savedId, dataSources: [{ ...ds, name }] };
      const json = serializeReport(document);
      await trx
        .insertInto("reports")
        .values({ id: savedId, workspace_id: workspaceId, name, owner, rev: 1, updated_by: by, created_at: at, updated_at: at, json, kind: "data", shared: 0 })
        .execute();
      if (file) await trx.insertInto("report_files").values({ ...file, size: Number(file.size), report_id: savedId }).execute();
      if (sheet) await trx.updateTable("sheet_bindings").set({ report_id: savedId }).where("id", "=", sheet.id).execute();
      // Inserted rather than moved: a query may be caching a result under the old row, and that goes with it.
      if (table) await trx.insertInto("live_bindings").values({ ...table, report_id: savedId }).execute();
      await writeRefs(trx, workspaceId, savedId, { kind: "report", id: savedId }, json);
    }
    await holdBlobs(trx, workspaceId, savedId, given);
    // The report reads it through the saved source only, so once that is deleted nothing it names brings the data back.
    if (given.length > 0) await trx.deleteFrom("report_blobs").where("report_id", "=", reportId).where("sha256", "in", given).execute();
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

/** By source, the data its report's versions show, which reports from before sources were saved hold themselves. */
async function heldByVersions(trx: Db, workspaceId: string, reportId: string): Promise<Map<string, string[]>> {
  const versions = await trx.selectFrom("report_versions").select("json").where("workspace_id", "=", workspaceId).where("report_id", "=", reportId).execute();
  const snapshots = versions.flatMap(({ json }) => referencesOf(json).snapshots);
  const held = new Set(await heldBlobs(trx, workspaceId, reportId, [...new Set(snapshots.map(({ hash }) => hash))]));
  const bySource = new Map<string, string[]>();
  for (const { sourceId, hash } of snapshots) if (held.has(hash)) bySource.set(sourceId, [...(bySource.get(sourceId) ?? []), hash]);
  return bySource;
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
    const savedId = await keeperOf(trx, reportId, ds.id);
    if (savedId === null || savedId === reportId || (await reportsUsing(trx, [savedId])).some(({ id }) => id !== reportId)) continue;
    const saved = await trx.selectFrom("reports").select(["name", "owner", "shared"]).where("id", "=", savedId).executeTakeFirstOrThrow();
    const audience = audienceOf(saved);
    if (audience !== null && audience !== personOf(by)) continue;
    if (by !== null && !(await membershipRole(trx, by, workspaceId))) continue;
    const follows = before.name !== ds.name && sameName(saved.name.replace(/ \(\d+\)$/, ""), before.name.trim().replace(/ \(\d+\)$/, ""));
    const name = follows ? await freeName(trx, { workspaceId, audience, except: savedId }, ds.name) : saved.name;
    await changeSaved(trx, savedId, at, (kept) => {
      const changed: DataSource = { ...kept, name };
      for (const key of settings) if (sameValue(kept[key], before[key])) Object.assign(changed, { [key]: ds[key] });
      return changed;
    });
  }
}

/** Counts reports that removed it too: undo, or restoring a version, brings it back there. */
async function usedElsewhere(db: Db, savedId: string, reportId: string): Promise<boolean> {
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
  if (others.length > 0 || (had && (ds?.id !== had.id || isLiveSource(ds) !== isLiveSource(had)))) throw new SavedSourceRefusal(NOT_SWAPPED);
  if (!ds) return before.ok ? before.report : next;
  const connected =
    isLiveSource(ds) || ds.sheet?.private || (await trx.selectFrom("sheet_bindings").select("id").where("report_id", "=", id).where("credential_user_id", "!=", PUBLIC_SHEET).executeTakeFirst());
  const row = await trx.selectFrom("reports").select(["owner", "shared"]).where("id", "=", id).executeTakeFirstOrThrow();
  // Only its owner may give up what ran on their account.
  const everyones = !connected && (row.owner === null || row.owner === personOf(by));
  if (everyones) await trx.updateTable("reports").set({ owner: null, shared: 0 }).where("id", "=", id).execute();
  const name = await freeName(trx, { workspaceId, audience: everyones ? null : audienceOf(row), except: id }, had ? previous.name : ds.name);
  return named({ ...next, pages: before.ok ? before.report.pages : next.pages }, name);
}

/** Run holding the workspace. An open editor takes the change in, as it does anyone else's save. */
export async function changeSaved(trx: Db, savedId: string, at: string, change: (ds: DataSource) => DataSource): Promise<void> {
  const row = await trx.selectFrom("reports").select(["workspace_id", "json"]).where("id", "=", savedId).where("kind", "=", "data").executeTakeFirst();
  const parsed = row && parseReport(row.json);
  if (!parsed?.ok || !parsed.report.dataSources[0]) return;
  const ds = change(parsed.report.dataSources[0]);
  const json = serializeReport(named({ ...parsed.report, dataSources: [ds] }, ds.name));
  if (json === row!.json) return;
  await trx.updateTable("reports").set((eb) => ({ name: ds.name, json, updated_at: at, rev: eb("rev", "+", 1) })).where("id", "=", savedId).execute();
  await writeRefs(trx, row!.workspace_id, savedId, { kind: "report", id: savedId }, json);
}

export type SourceChange = {
  workspaceId: string;
  reportId: string;
  dataSourceId: string;
  /** Who is making it, as connections name their owners. */
  person: string;
  /** May change data that other reports use too, which someone given one report may not. */
  manage: boolean;
  /** Whether the new data or connection is for this kind of source. */
  fits: (source: DataSource) => boolean;
};

/** Which document a change to a source's data belongs to. Membership is read here, as it may have ended since `manage` was. */
export async function keeperToChange(db: Db, { workspaceId, reportId, dataSourceId, person, manage, fits }: SourceChange): Promise<string> {
  const member = await isMember(db, workspaceId, person);
  const keeper = (await keeperOf(db, reportId, dataSourceId)) ?? reportId;
  if (keeper !== reportId && !(manage && member) && (await usedElsewhere(db, keeper, reportId))) {
    throw new SavedSourceRefusal("Other reports use this data too, so only the workspace's own members can change it.");
  }
  const row = await db.selectFrom("reports").select(["json", "owner", "shared"]).where("id", "=", keeper).where("kind", "=", "data").executeTakeFirst();
  if (row && keeper === reportId && (!member || ![null, person].includes(audienceOf(row)))) throw new SavedSourceRefusal(NOT_THEIRS);
  const source = row && sourceIn(row.json);
  if (source && (source.id !== dataSourceId || !fits(source))) throw new SavedSourceRefusal(NOT_SWAPPED);
  return keeper;
}

/** The same for new data or a new connection, in the transaction that stores it: a source the report lost becomes its own again. */
export async function settleKeeper(trx: Db, change: SourceChange): Promise<string> {
  if ((await keeperOf(trx, change.reportId, change.dataSourceId)) === null) {
    await trx.deleteFrom("saved_source_links").where("report_id", "=", change.reportId).where("data_source_id", "=", change.dataSourceId).execute();
  }
  return keeperToChange(trx, change);
}

/**
 * Checks and writes with the workspace held. Reading a file or a table takes long enough for the source to be shared,
 * deleted or changed meanwhile, so whatever was checked before that is asked again here. `null`: the workspace is gone.
 */
export function changeSource<T>(db: Db, change: SourceChange, write: (trx: Db, keeper: string) => Promise<T>, keeperOfChange: (trx: Db, change: SourceChange) => Promise<string> = keeperToChange): Promise<T | null> {
  return db.transaction().execute(async (trx) => ((await holdWorkspace(trx, change.workspaceId)) ? write(trx, await keeperOfChange(trx, change)) : null));
}

/** When `store` finds it has nothing to connect, the report keeps the link it had. */
export async function connectSource<T>(db: Db, change: SourceChange, store: (trx: Db, keeper: string) => Promise<T | null>): Promise<T | null> {
  const stored = async (trx: Db, keeper: string) => (await store(trx, keeper)) ?? Promise.reject(new NothingStored());
  return changeSource(db, change, stored, settleKeeper).catch((error: unknown) => {
    if (error instanceof NothingStored) return null;
    throw error;
  });
}

/** A source connected on another person's account is that person's from then on, in every report that uses it. */
export async function setOwner(trx: Db, savedId: string, owner: string): Promise<void> {
  const changed = await trx
    .updateTable("reports")
    .set({ owner })
    .where("id", "=", savedId)
    .where("kind", "=", "data")
    .where((eb) => eb.or([eb("owner", "is", null), eb("owner", "!=", owner)]))
    .executeTakeFirst();
  if (Number(changed.numUpdatedRows) > 0) await trx.updateTable("saved_source_links").set({ linked_by: owner }).where("saved_id", "=", savedId).execute();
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
  if (!found) throw new SavedSourceRefusal(NOT_THEIRS);
  const { row, source } = found;
  const taken = await trx
    .selectFrom("saved_source_links as link")
    .innerJoin("reports as report", "report.id", "link.report_id")
    .select(["link.saved_id as savedId", "link.linked_by as linkedBy", "report.json as json"])
    .where("link.report_id", "=", to.reportId)
    .where("link.data_source_id", "=", source.id)
    .executeTakeFirst();
  if (taken?.savedId && taken.savedId !== savedId && dataSourceIdsOf(taken.json).has(source.id)) {
    throw new SavedSourceRefusal(`This report already uses an older copy of "${source.name}". Remove that one first.`);
  }
  const person = personOf(to.by);
  // Someone else adding it again must not take it from its owner's report when it stops being shared.
  const linkedBy = taken?.savedId === savedId && person !== row.owner ? taken.linkedBy : person;
  const link = { saved_id: savedId, linked_by: linkedBy, created_at: to.at, updated_at: to.at, removed_at: null };
  await trx
    .insertInto("saved_source_links")
    .values({ report_id: to.reportId, data_source_id: source.id, ...link })
    .onConflict((oc) => oc.columns(["report_id", "data_source_id"]).doUpdateSet(link))
    .execute();
  return source;
}

/** All of them or none. */
export async function linkAll(trx: Db, to: { workspaceId: string; reportId: string; by: string | null; at: string }, savedIds: readonly string[]): Promise<DataSource[]> {
  const linked = new Map<string, DataSource>();
  for (const savedId of new Set(savedIds)) {
    const source = await linkSaved(trx, to, savedId);
    const other = linked.get(source.id);
    if (other) throw new SavedSourceRefusal(`"${other.name}" and "${source.name}" are copies of the same data source, so a report can use only one of them.`);
    linked.set(source.id, source);
  }
  return [...linked.values()];
}

/**
 * For a copy of a report: what the copy's maker may use goes on working. The rest has no data, as when it is deleted,
 * until they connect their own.
 */
export async function copyLinks(trx: Db, from: string, to: { workspaceId: string; reportId: string; by: string | null; at: string }, sourceIds: readonly string[]): Promise<void> {
  for (const [dataSourceId, savedId] of await keepersOf(trx, from)) {
    if (!sourceIds.includes(dataSourceId)) continue;
    if (savedId !== null && (await usable(trx, to.workspaceId, savedId, personOf(to.by)))) await linkSaved(trx, to, savedId);
    else await trx.insertInto("saved_source_links").values({ report_id: to.reportId, data_source_id: dataSourceId, saved_id: null, linked_by: null, created_at: to.at, updated_at: to.at }).execute();
  }
}

/** For a report made from an export: what it names that is still saved, with the same data, it reads from there. */
export async function linkSame(trx: Db, to: { workspaceId: string; reportId: string; by: string | null; at: string }, report: Report): Promise<void> {
  const person = personOf(to.by);
  const linked = await keepersOf(trx, to.reportId);
  for (const { id, snapshot } of report.dataSources) {
    if (!snapshot || linked.has(id)) continue;
    const holding = await usableBy(trx, to.workspaceId, person)
      .select((eb) => ["id", "json", eb.selectFrom("sheet_bindings").select("snapshot_hash").whereRef("sheet_bindings.report_id", "=", "reports.id").as("current")])
      .where("id", "in", trx.selectFrom("report_blobs").select("report_id").where("workspace_id", "=", to.workspaceId).where("sha256", "=", snapshot.hash))
      .execute();
    const same = holding.find(({ json, current }) => {
      const source = sourceIn(json);
      return source?.id === id && (current ?? source.snapshot?.hash) === snapshot.hash;
    });
    if (same) await linkSaved(trx, to, same.id);
  }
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

/** One removed from a report stays linked for a while, so undo brings it back with its data. That isn't a use. */
async function reportsUsing(db: Db, savedIds: readonly string[]): Promise<{ savedId: string; id: string; name: string }[]> {
  if (savedIds.length === 0) return [];
  const links = await db
    .selectFrom("saved_source_links as link")
    .innerJoin("reports as report", "report.id", "link.report_id")
    .select(["link.saved_id as savedId", "link.data_source_id as dataSourceId", "report.id as id", "report.name as name", "report.json as json"])
    .where("link.saved_id", "in", savedIds)
    .orderBy("report.updated_at", "desc")
    .execute();
  return links.filter((link) => dataSourceIdsOf(link.json).has(link.dataSourceId)).map(({ savedId, id, name }) => ({ savedId: savedId!, id, name }));
}

/** Everything the person can use, by name. */
export async function savedSourcesOf(db: Db, workspaceId: string, person: string): Promise<SavedSource[]> {
  const rows = await usableBy(db, workspaceId, person).selectAll().execute();
  const using = await reportsUsing(db, rows.map((row) => row.id));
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
    const row = await trx.selectFrom("reports").select(["owner", "shared"]).where("id", "=", savedId).where("kind", "=", "data").executeTakeFirst();
    if (!row || ![null, person].includes(audienceOf(row))) throw new SavedSourceRefusal(NOT_THEIRS);
    if ((await isNameTaken(trx, { workspaceId, audience: audienceOf(row), except: savedId }))(wanted)) throw new SavedSourceRefusal(nameTaken(wanted));
    await changeSaved(trx, savedId, at.toISOString(), (ds) => ({ ...ds, name: wanted }));
  });
}

/** Its owner decides, and may take it back: reports other people brought it into then lose it. */
export async function shareSaved(db: Db, workspaceId: string, savedId: string, owner: string, shared: boolean): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    await holdWorkspace(trx, workspaceId);
    const row = await trx.selectFrom("reports").select("name").where("id", "=", savedId).where("kind", "=", "data").where("owner", "=", owner).executeTakeFirst();
    if (!row) return false;
    if (shared && (await isNameTaken(trx, { workspaceId, audience: null, except: savedId }))(row.name)) throw new SavedSourceRefusal(`${nameTaken(row.name)} Rename this one first.`);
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

/**
 * Someone is leaving, with their workspaces held: what only they could use goes, and what reports still show becomes the
 * workspace's. A report that lost it when it stopped being shared doesn't get it back that way.
 */
export async function releaseSaved(trx: Db, owner: string, at: string, opts: { workspaceId?: string } = {}): Promise<void> {
  const rows = await trx
    .selectFrom("reports")
    .select(["id", "name", "workspace_id", "shared"])
    .where("owner", "=", owner)
    .where("kind", "=", "data")
    .$if(opts.workspaceId !== undefined, (query) => query.where("workspace_id", "=", opts.workspaceId!))
    .execute();
  for (const row of rows) {
    if (Number(row.shared) !== 1) {
      const lost = trx.updateTable("saved_source_links").set({ saved_id: null }).where("saved_id", "=", row.id);
      await lost.where((eb) => eb.or([eb("linked_by", "is", null), eb("linked_by", "!=", owner)])).execute();
      if ((await reportsUsing(trx, [row.id])).length === 0) {
        await remove(trx, row.workspace_id, row.id);
        continue;
      }
    }
    await trx.updateTable("reports").set({ owner: null, shared: 0 }).where("id", "=", row.id).execute();
    const name = await freeName(trx, { workspaceId: row.workspace_id, audience: null, except: row.id }, row.name);
    if (name !== row.name) await changeSaved(trx, row.id, at, (ds) => ({ ...ds, name }));
  }
}

/** A saved source whose first data never arrived, such as an "Add data" someone cancelled. */
export async function dropEmptySaved(db: Db, before: Date): Promise<void> {
  const empty = (query: { json: string }) => referencesOf(query.json).fileIds.length === 0;
  const cutoff = before.toISOString();
  // Data is stored before the save that names it, so what arrived lately may still be named.
  const old = (from: Db) =>
    from
      .selectFrom("reports")
      .select(["id", "workspace_id", "json"])
      .where("kind", "=", "data")
      .where("updated_at", "<", cutoff)
      .where("id", "not in", from.selectFrom("report_files").select("report_id").where("created_at", ">=", cutoff))
      .where("id", "not in", from.selectFrom("sheet_bindings").select("report_id").where("updated_at", ">=", cutoff))
      .where("id", "not in", from.selectFrom("live_bindings").select("report_id").where("updated_at", ">=", cutoff));
  for (const { id, workspace_id } of (await old(db).execute()).filter(empty)) {
    await db.transaction().execute(async (trx) => {
      await holdWorkspace(trx, workspace_id);
      const still = await old(trx).where("id", "=", id).executeTakeFirst();
      if (still && empty(still)) await remove(trx, workspace_id, id);
    });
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
