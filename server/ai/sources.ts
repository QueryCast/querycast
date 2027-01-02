/**
 * Data a tool brings from another of the person's reports. Only the person who connected a live source or a private Sheet
 * can reuse it, since its queries run on their account. The copy gets an id nobody can guess: its binding is stored before
 * the report names it, and an editor who could name it could query it.
 */
import { randomBytes } from "node:crypto";
import type { ReportEdit } from "../../src/document/reportEdits";
import { isLiveSource, type DataSource, type Field, type Parameter, type Report } from "../../src/document/types";
import { PARQUET_TYPE } from "../blobs/kind";
import { holdBlobs, heldBlobs } from "../blobs/refs";
import { bindingFor, isPublicSheet, saveBinding, type Binding } from "../bindings/store";
import type { Db } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";
import { snapshotHashOf } from "../duckdb/service";
import { getLiveBinding, upsertLiveBinding, type LiveBindingRow } from "../live/bindings";
import { WorkspaceGone } from "../reports/store";
import { AiRefusal } from "./refusal";

export type OpenedReport = { reportId: string; workspaceId: string; json: string; report: Report };

export type SourceCopy = {
  source: DataSource;
  origin: OpenedReport & { sourceId: string };
  data: { kind: "live"; binding: LiveBindingRow } | { kind: "stored"; hash: string; binding: Binding | null };
};

type AddSource = Extract<ReportEdit, { op: "add_source" }>;

/** Why `owner` can't use this source in another report, or how it is held. */
export async function reusable(db: Db, origin: OpenedReport, ds: DataSource, owner: string): Promise<SourceCopy["data"] | { refusal: string }> {
  if (isLiveSource(ds)) {
    const binding = await getLiveBinding(db, origin.reportId, ds.id);
    if (!binding) return { refusal: `"${ds.name}" isn't connected any more. It has to be connected again in its report first.` };
    if (binding.credentialOwner !== owner) return { refusal: `"${ds.name}" was connected by someone else, and only they can use it in another report.` };
    return { kind: "live", binding };
  }
  const binding = await bindingFor(db, origin.reportId, ds.id);
  if (binding ? !isPublicSheet(binding) && binding.credentialUserId !== owner : ds.sheet?.private) {
    return { refusal: `"${ds.name}" is a private Google Sheet, and only the person who connected it can use it in another report.` };
  }
  const hash = await snapshotHashOf(db, origin.reportId, ds.id, origin, {});
  return hash ? { kind: "stored", hash, binding } : { refusal: `"${ds.name}" has no stored data yet. Open its report once, then try again.` };
}

export async function copySource(db: Db, origin: OpenedReport, sourceId: string, target: { workspaceId: string; owner: string; parameterIds: ReadonlySet<string> }): Promise<SourceCopy> {
  const ds = origin.report.dataSources.find((candidate) => candidate.id === sourceId);
  if (!ds) {
    const known = origin.report.dataSources.map((candidate) => `${candidate.id} (${candidate.name})`).join(", ");
    throw new AiRefusal(`Report "${origin.report.name}" has no data source "${sourceId}". It has: ${known || "none"}.`);
  }
  const data = await reusable(db, origin, ds, target.owner);
  if ("refusal" in data) throw new AiRefusal(data.refusal);
  if (data.kind === "stored" && origin.workspaceId !== target.workspaceId) {
    throw new AiRefusal(`"${ds.name}" is stored in someone else's workspace. The person has to copy that report into their own workspace first.`);
  }
  const source = { ...withFreeParameters(structuredClone(ds), target.parameterIds), id: `ds_${randomBytes(16).toString("hex")}` };
  if (data.kind === "stored" && data.hash !== source.snapshot?.hash) {
    source.snapshot = { hash: data.hash, rowCount: data.binding?.rowCount ?? source.rowCount ?? 0, createdAt: data.binding?.lastCheckedAt ?? new Date().toISOString() };
  }
  return { source, origin: { ...origin, sourceId }, data };
}

/** Parameter ids are unique in a report, and formulas name them. */
function withFreeParameters(ds: DataSource, taken: ReadonlySet<string>): DataSource {
  const renamed = new Map((ds.parameters ?? []).filter((p) => taken.has(p.id)).map((p) => [p.id, `param_${randomBytes(5).toString("hex")}`]));
  if (renamed.size === 0) return ds;
  const formula = (text: string) => [...renamed].reduce((out, [from, to]) => out.replaceAll(`[@${from}]`, `[@${to}]`), text);
  return {
    ...ds,
    parameters: ds.parameters!.map((p): Parameter => ({ ...p, id: renamed.get(p.id) ?? p.id })),
    fields: ds.fields.map((f): Field => (f.formula === undefined ? f : { ...f, formula: formula(f.formula) })),
  };
}

/** `parameterIds`: the ones the report already used for something else, and what they are called in it. */
export type RealIds = { id: string; parameterIds: ReadonlyMap<string, string> };

export const realIdsOf = (from: DataSource, added: DataSource): RealIds => ({
  id: added.id,
  parameterIds: new Map((from.parameters ?? []).map((parameter, i) => [parameter.id, added.parameters![i]!.id])),
});

/**
 * The id a tool gives a new source is only a name for it within the request, so the real one takes its place wherever the
 * later changes say which source they mean. So do its parameters' ids.
 */
export function withRealSourceIds(edits: readonly ReportEdit[], realIds: ReadonlyMap<string, RealIds>): ReportEdit[] {
  const walk = (value: unknown, key?: string, parameterIds?: RealIds["parameterIds"]): unknown => {
    if (typeof value === "string") {
      if (key === "dataSourceId" || key === "sourceId") return realIds.get(value)?.id ?? value;
      if (key === "parameterId") return parameterIds?.get(value) ?? value;
      return key === "formula" ? value.replace(/\[@([^\]]+)\]/g, (all, id: string) => (parameterIds?.has(id) ? `[@${parameterIds.get(id)}]` : all)) : value;
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, undefined, parameterIds));
    if (typeof value !== "object" || value === null) return value;
    const { dataSourceId, sourceId } = value as { dataSourceId?: unknown; sourceId?: unknown };
    const within = realIds.get(String(dataSourceId ?? sourceId))?.parameterIds ?? parameterIds;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, walk(item, key === "parameter" && name === "id" ? "parameterId" : name, within)]));
  };
  return edits.map((edit) => (edit.op === "add_source" ? edit : (walk(edit) as ReportEdit)));
}

export const isAddSource = (edit: ReportEdit): edit is AddSource => edit.op === "add_source";

/** Gives the report its hold on each copy's data. Done before the report names it; gc clears what never gets named. */
export async function attachSources(db: Db, copies: readonly SourceCopy[], to: { workspaceId: string; reportId: string; by: string | null }, now: Date): Promise<void> {
  const stored = copies.filter((copy) => copy.data.kind === "stored");
  if (stored.length > 0) {
    await db.transaction().execute(async (trx) => {
      if (!(await holdWorkspace(trx, to.workspaceId))) throw new WorkspaceGone();
      for (const copy of stored) await attachStored(trx, copy, to, now);
    });
  }
  for (const { source, data } of copies) {
    if (data.kind !== "live") continue;
    const { connector, connectionId, credentialOwner, target, freshnessSeconds } = data.binding;
    await upsertLiveBinding(
      db,
      { reportId: to.reportId, dataSourceId: source.id, connector, connectionId, credentialOwner, target: target as Record<string, unknown>, freshnessSeconds },
      now,
    );
  }
}

async function attachStored(trx: Db, { source, origin, data }: SourceCopy, to: { workspaceId: string; reportId: string; by: string | null }, now: Date): Promise<void> {
  if (data.kind !== "stored") return;
  const { hash, binding } = data;
  const blob = await trx.selectFrom("blobs").select("size").where("workspace_id", "=", to.workspaceId).where("sha256", "=", hash).executeTakeFirst();
  const held = binding ? (await bindingFor(trx, origin.reportId, origin.sourceId))?.snapshotHash === hash : false;
  const file = await trx
    .selectFrom("report_files")
    .select("sha256")
    .where("workspace_id", "=", to.workspaceId)
    .where("report_id", "=", origin.reportId)
    .where("file_id", "=", origin.sourceId)
    .executeTakeFirst();
  if (!blob || !(held || file?.sha256 === hash || (await heldBlobs(trx, to.workspaceId, origin.reportId, [hash])).length > 0)) {
    throw new AiRefusal(`"${source.name}" just got new data. Try again.`);
  }
  await holdBlobs(trx, to.workspaceId, to.reportId, [hash]);
  if (binding) {
    const copied = await saveBinding(trx, { workspaceId: to.workspaceId, reportId: to.reportId, dataSourceId: source.id, credentialUserId: binding.credentialUserId, fileId: binding.fileId, range: binding.range }, null, now);
    await trx
      .updateTable("sheet_bindings")
      .set({ snapshot_hash: hash, row_count: binding.rowCount, last_checked_at: binding.lastCheckedAt, freshness_seconds: binding.freshnessSeconds })
      .where("id", "=", copied!.id)
      .execute();
    return;
  }
  await trx
    .insertInto("report_files")
    .values({
      workspace_id: to.workspaceId,
      report_id: to.reportId,
      file_id: source.id,
      name: `${source.id}.parquet`,
      type: PARQUET_TYPE,
      size: Number(blob.size),
      sha256: hash,
      created_at: now.toISOString(),
      created_by: to.by,
    })
    .execute();
}
