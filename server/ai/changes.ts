/**
 * What AI tools changed: rows to undo, to recognise a retried request, and to hold a change until someone applies it. Each keeps the documents on both sides, so the browser can merge it into, or back out of, whatever came since.
 */
import { writeRefs } from "../blobs/refs";
import type { AiChangesTable, Db } from "../db/schema";
import { holdWorkspace } from "../db/workspaceLock";
import { uuidv7 } from "../ids";

const APPLIED_PER_REPORT = 20;

export type AiChange = {
  id: string;
  reportId: string;
  owner: string;
  tool: string;
  status: AiChangesTable["status"];
  summary: string;
  createdAt: string;
  revAfter: number | null;
};

/** Saved sources a proposal adds, by the source's id in the report. */
export type ProposedSources = Record<string, string>;

export type AiChangeDocuments = { change: AiChange; before: string | null; after: string; sources: ProposedSources };

const COLUMNS = ["id", "report_id", "owner", "tool", "status", "summary", "created_at", "rev_after"] as const;

const documentsOf = (row: AiChangesTable): AiChangeDocuments => ({
  change: changeOf(row),
  before: row.before_json,
  after: row.after_json,
  sources: row.sources === null ? {} : (JSON.parse(row.sources) as ProposedSources),
});

const changeOf = (row: Pick<AiChangesTable, (typeof COLUMNS)[number]>): AiChange => ({
  id: row.id,
  reportId: row.report_id,
  owner: row.owner,
  tool: row.tool,
  status: row.status,
  summary: row.summary,
  createdAt: row.created_at,
  revAfter: row.rev_after === null ? null : Number(row.rev_after),
});

async function forget(trx: Db, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await trx.deleteFrom("blob_refs").where("owner_kind", "=", "ai_change").where("owner_id", "in", ids).execute();
  await trx.deleteFrom("ai_changes").where("id", "in", ids).execute();
}

export type NewAiChange = {
  workspaceId: string;
  reportId: string;
  owner: string;
  tool: string;
  requestHash: string;
  summary: string;
  revBefore: number;
  before: string | null;
  after: string;
  at: Date;
} & ({ status: "applied"; revAfter: number } | { status: "proposed"; builtOn: string | null; sources: ProposedSources });

/** The proposal a new one was built on was replaced, applied or discarded meanwhile, so saving it would undo that. */
export class ProposalMoved extends Error {}

/** Inside the workspace lock, with the save it records. A proposal takes the place of the same person's earlier one. */
export async function recordChange(trx: Db, change: NewAiChange): Promise<string> {
  const { workspaceId, reportId, owner } = change;
  const id = uuidv7();
  const earlier = await trx
    .selectFrom("ai_changes")
    .select("id")
    .where("report_id", "=", reportId)
    .where("status", "=", change.status)
    .$if(change.status === "proposed", (query) => query.where("owner", "=", owner))
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();
  if (change.status === "proposed" && (earlier[0]?.id ?? null) !== change.builtOn) throw new ProposalMoved();
  await forget(trx, earlier.slice(change.status === "proposed" ? 0 : APPLIED_PER_REPORT - 1).map((row) => row.id));
  await trx
    .insertInto("ai_changes")
    .values({
      id,
      workspace_id: workspaceId,
      report_id: reportId,
      owner,
      tool: change.tool,
      request_hash: change.requestHash,
      status: change.status,
      summary: change.summary,
      rev_before: change.revBefore,
      rev_after: change.status === "applied" ? change.revAfter : null,
      before_json: change.before,
      after_json: change.after,
      sources: change.status === "proposed" ? JSON.stringify(change.sources) : null,
      created_at: change.at.toISOString(),
    })
    .execute();
  // The side the report doesn't have: what undo brings back, or what applying adds.
  const other = change.status === "applied" ? change.before : change.after;
  if (other !== null) await writeRefs(trx, workspaceId, reportId, { kind: "ai_change", id }, other);
  return id;
}

/** The newest change made by exactly this request, for the caller to check that nothing came after it. */
export async function changeOfRequest(db: Db, owner: string, requestHash: string): Promise<(AiChange & { revBefore: number }) | null> {
  const row = await db
    .selectFrom("ai_changes")
    .select([...COLUMNS, "rev_before"])
    .where("owner", "=", owner)
    .where("request_hash", "=", requestHash)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .executeTakeFirst();
  return row ? { ...changeOf(row), revBefore: Number(row.rev_before) } : null;
}

export async function proposalOf(db: Db, reportId: string, owner: string): Promise<AiChangeDocuments | null> {
  const row = await db
    .selectFrom("ai_changes")
    .selectAll()
    .where("report_id", "=", reportId)
    .where("owner", "=", owner)
    .where("status", "=", "proposed")
    .executeTakeFirst();
  return row ? documentsOf(row) : null;
}

/** An edit any editor may undo, newest first, and the proposals waiting for `owner` alone. */
export async function changesIn(db: Db, reportId: string, owner: string): Promise<AiChange[]> {
  const rows = await db
    .selectFrom("ai_changes")
    .select(COLUMNS)
    .where("report_id", "=", reportId)
    .where("before_json", "is not", null)
    .where((eb) => eb.or([eb("status", "=", "applied"), eb("owner", "=", owner)]))
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();
  return rows.map(changeOf);
}

export async function changeDocuments(db: Db, reportId: string, id: string, owner: string): Promise<AiChangeDocuments | null> {
  const row = await db.selectFrom("ai_changes").selectAll().where("report_id", "=", reportId).where("id", "=", id).executeTakeFirst();
  if (!row || (row.status === "proposed" && row.owner !== owner)) return null;
  return documentsOf(row);
}

/** Undone, applied by a person, or turned down: there is nothing left to do with it. */
export async function settleChange(db: Db, reportId: string, id: string, owner: string): Promise<void> {
  if (!(await changeDocuments(db, reportId, id, owner))) return;
  await db.transaction().execute(async (trx) => {
    const row = await trx.selectFrom("ai_changes").select("workspace_id").where("id", "=", id).executeTakeFirst();
    // The lock `recordChange` runs in, so a tool can't build on a proposal while it is being turned down.
    if (!row || !(await holdWorkspace(trx, row.workspace_id))) return;
    await forget(trx, [id]);
  });
}

export async function deleteChangesOf(trx: Db, owner: string, workspaceId?: string): Promise<void> {
  const rows = await trx
    .selectFrom("ai_changes")
    .select("id")
    .where("owner", "=", owner)
    .$if(workspaceId !== undefined, (query) => query.where("workspace_id", "=", workspaceId!))
    .execute();
  await forget(trx, rows.map((row) => row.id));
}

/** `before`: gc's grace, after which a removed source's binding is gone too, so undo could no longer bring it back. */
export async function pruneAiRecords(db: Db, before: Date): Promise<void> {
  const old = await db.selectFrom("ai_changes").select("id").where("created_at", "<", before.toISOString()).execute();
  for (let i = 0; i < old.length; i += 500) {
    const ids = old.slice(i, i + 500).map((row) => row.id);
    await db.transaction().execute((trx) => forget(trx, ids));
  }
  await db.deleteFrom("ai_tokens").where("expires_at", "<", before.toISOString()).execute();
}
