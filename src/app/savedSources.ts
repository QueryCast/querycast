import { create } from "zustand";
import type { DataSource } from "../document/types";
import { readBoundSources, type BoundSource } from "../persistence/boundSources";
import type { SavedSourcesInReport, SavedSourceView } from "../persistence/savedSources";
import { googleConnectionDeps, reportSession } from "./library";
import { callServer, serverFailure } from "./liveBindings";

const enc = encodeURIComponent;
const ALL = "/api/data-sources";
const inReport = (reportId: string) => `/api/reports/${enc(reportId)}/data-sources`;

/** Rejects with the server's own words. */
async function ask<T>(method: string, path: string, body?: unknown): Promise<T> {
  const answer = await callServer(googleConnectionDeps(), method, path, body);
  if (!answer || answer.status >= 300) {
    const failure = serverFailure(answer);
    throw new Error(failure.error);
  }
  return answer.json as T;
}

export const listSavedSources = async (): Promise<SavedSourceView[]> => (await ask<{ dataSources: SavedSourceView[] }>("GET", ALL)).dataSources;
export const createSavedSource = async (): Promise<string> => (await ask<{ id: string }>("POST", ALL, {})).id;
export const renameSavedSource = (id: string, name: string): Promise<void> => ask("PATCH", `${ALL}/${enc(id)}`, { name });
export const shareSavedSource = (id: string, shared: boolean): Promise<void> => ask("PATCH", `${ALL}/${enc(id)}`, { shared });
export const deleteSavedSource = (id: string): Promise<void> => ask("DELETE", `${ALL}/${enc(id)}`);

export const savedSourcePath = (id: string): string => `/data/${enc(id)}`;

/** What the open report can add, and which of its sources are saved. Asked for when something is about to show it. */
export const useSavedInReport = create<SavedSourcesInReport & { reportId: string | null }>()(() => ({ reportId: null, available: [], used: {} }));

export async function loadSavedInReport(): Promise<void> {
  const reportId = reportSession.activeId();
  if (!reportId) return;
  const found = await ask<SavedSourcesInReport>("GET", inReport(reportId));
  if (reportSession.activeId() === reportId) useSavedInReport.setState({ reportId, ...found });
}

/** All of them or none. */
export async function linkSavedSources(reportId: string, ids: readonly string[]): Promise<{ source: DataSource; binding?: BoundSource }[]> {
  const { sources } = await ask<{ sources: { source: DataSource; binding?: unknown }[] }>("POST", inReport(reportId), { ids });
  return sources.map(({ source, binding }) => {
    const bound = binding === undefined ? undefined : readBoundSources({ [source.id]: binding })[source.id];
    return { source, ...(bound && { binding: bound }) };
  });
}
