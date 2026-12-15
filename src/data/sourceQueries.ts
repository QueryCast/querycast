/** What an editor sees of a local source besides charts, read on the server (`server/routes/sources.ts`). */
import { reportSession } from "../app/library";
import { useDocumentStore } from "../document/store";
import type { DataSource, Field } from "../document/types";
import { withSource } from "./sourceRequest";
import { canonicalJson } from "../query/liveProtocol";
import { useUiStore } from "../ui/store";
import type { SourceDraftRequest, SourceProfile } from "./sourceProfile";

const enc = encodeURIComponent;

export class SourceQueryError extends Error {
  override name = "SourceQueryError";
}

async function ask<T>(ds: DataSource, what: string, extra: Record<string, unknown> = {}): Promise<T> {
  const reportId = reportSession.activeId() ?? useDocumentStore.getState().report.id;
  const { fields, snapshot, versionId } = withSource(ds, useUiStore.getState(), {});
  const draft: SourceDraftRequest = { ...(fields && { fields }), ...(snapshot && { snapshot }), ...(versionId && { versionId }) };
  let res: Response;
  try {
    res = await fetch(`/api/reports/${enc(reportId)}/sources/${enc(ds.id)}/${what}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-requested-with": "QueryCast" },
      body: JSON.stringify({ ...draft, ...extra }),
    });
  } catch {
    throw new SourceQueryError("Couldn't reach the server. Check your connection and try again.");
  }
  const body = (await res.json().catch(() => null)) as (T & { error?: unknown }) | null;
  if (!res.ok || !body) throw new SourceQueryError(typeof body?.error === "string" ? body.error : `The server answered ${res.status}. Try again.`);
  return body;
}

/** Answers for the last drafts asked about, so reopening a source or undoing a change shows at once. */
const KEPT = 20;
const kept = new Map<string, Promise<unknown>>();

function once<T>(key: string, load: () => Promise<T>): Promise<T> {
  const existing = kept.get(key);
  if (existing) return existing as Promise<T>;
  const answer = load();
  kept.set(key, answer);
  if (kept.size > KEPT) kept.delete(kept.keys().next().value!);
  answer.catch(() => kept.get(key) === answer && kept.delete(key));
  return answer;
}

/** The same for two drafts that read the data the same way. */
export function sourceDraftKey(ds: DataSource): string {
  const { dataSourceId, sourceRevision, versionId } = withSource(ds, useUiStore.getState(), {});
  return canonicalJson([reportSession.activeId(), dataSourceId, sourceRevision, versionId]);
}

export const fetchSourceProfile = (ds: DataSource): Promise<SourceProfile> =>
  once(`profile:${sourceDraftKey(ds)}`, () => ask<SourceProfile>(ds, "profile"));

export const fetchCardinalities = (ds: DataSource, fieldIds: readonly string[]): Promise<Record<string, number>> =>
  once(`cardinalities:${sourceDraftKey(ds)}:${fieldIds.join()}`, () => ask<{ counts: Record<string, number> }>(ds, "cardinalities", { fieldIds }).then(({ counts }) => counts));

export const fetchColumnSample = (ds: DataSource, column: string): Promise<(string | null)[]> =>
  ask<{ values: (string | null)[] }>(ds, "sample", { column }).then(({ values }) => values);

export const fetchDetectedFields = (ds: DataSource): Promise<Field[]> => ask<{ fields: Field[] }>(ds, "fields").then(({ fields }) => fields);
