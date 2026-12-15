// Helpers for the google Playwright project: real server with Google connect enabled and a fake Google behind it.
import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createEmptyReport } from "../src/document/factory";
import { serializeReport } from "../src/document/serialize";
import type { DataSource, Page as ReportPage, Report } from "../src/document/types";
import type { FakeFile } from "../src/test/fakeSheetsApi";
import { installFakeGoogleClient, routeSheetsApi } from "./fakeGoogle";
import { googleControlPort, googleServerPort } from "./ports";
import { oidcSession, signInWithIssuer } from "./server/accounts";

export const APP = `http://127.0.0.1:${googleServerPort}`;
const CONTROL = `http://127.0.0.1:${googleControlPort}`;

async function control<T = Record<string, unknown>>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${CONTROL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`e2e control ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

type HoldKind = "fetch" | "token" | "revoke";
const scopeOf = (scope: string | Person) => (typeof scope === "string" ? scope : scope.googleSub);

export const google = {
  setSheet: (fileId: string, sheetId: number, values: string[][]) => control("/google/sheet", { fileId, sheetId, values }),
  /** `null`: nobody but its owner can open it. Answers how often the server has read it. */
  setPublicSheet: async (fileId: string, csv: string | null) => (await control<{ reads: number }>("/google/public-sheet", { fileId, csv })).reads,
  deleteSheet: (fileId: string, sheetId: number) => control("/google/delete-sheet", { fileId, sheetId }),
  expire: (who: Person) => control("/google/expire", { sub: who.googleSub }),
  hold: (what: HoldKind, scope: string | Person) => control("/google/hold", { what, scope: scopeOf(scope) }),
  started: (what: HoldKind, scope: string | Person) => control("/google/started", { what, scope: scopeOf(scope) }),
  release: (what: HoldKind, scope: string | Person) => control("/google/release", { what, scope: scopeOf(scope) }),
  fetches: async (fileId: string) => (await control<{ fetches: number }>("/google/calls", { fileId })).fetches,
  ageBindings: (seconds: number, reportId?: string) => control("/bindings/age", { seconds, ...(reportId && { reportId }) }),
  code: async (account: GoogleAccount, scope?: string) =>
    (await control<{ code: string }>("/google/code", { email: account.email, sub: account.googleSub, ...(scope && { scope }) })).code,
};

export const bigquery = {
  table: (table: { ref: { projectId: string; datasetId: string; tableId: string }; schema: { name: string; type: string; mode?: string }[]; rows: unknown[][]; location?: string }) =>
    control("/bigquery/table", table),
  calls: (projectId: string) =>
    control<{ queries: { sql: string; billingProjectId: string; maxBytesBilled: number | null }[]; previews: number; tableGets: number }>("/bigquery/calls", { projectId }),
};

export const BIGQUERY_SCOPE = "openid email https://www.googleapis.com/auth/bigquery.readonly";

export async function connectBigQuery(api: APIRequestContext, account: GoogleAccount) {
  const res = await api.post("/api/google/connect", { data: { code: await google.code(account, BIGQUERY_SCOPE), flow: "popup", purpose: "bigquery" } });
  expect(res.status(), await res.text()).toBe(200);
}

export type Person = { email: string; googleSub: string };
export type GoogleAccount = { email: string; googleSub: string };

export function person(name: string): Person {
  const id = `${name}-${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  return { email: `${id}@example.com`, googleSub: `g-${id}` };
}

export async function apiAs(who: Person): Promise<APIRequestContext> {
  return oidcSession(APP, who.email);
}

export async function connectGoogle(api: APIRequestContext, account: GoogleAccount) {
  const res = await api.post("/api/google/connect", { data: { code: await google.code(account), flow: "popup" } });
  expect(res.status(), await res.text()).toBe(200);
}

export const SALES = [
  ["region", "revenue"],
  ["APAC", "10"],
  ["EMEA", "20"],
];

export function sheetSource(id: string, name: string, fileId: string, sheetId: number): DataSource {
  return {
    id,
    name,
    kind: "sheets",
    fileName: name,
    fields: [
      { id: `${id}_region`, name: "region", sourceName: "region", type: "text", role: "dimension" },
      { id: `${id}_revenue`, name: "revenue", sourceName: "revenue", type: "number", role: "metric" },
    ],
    sheet: { id: fileId, published: false, private: true, gid: String(sheetId), tabName: `Tab ${sheetId}` },
  };
}

export type SeedSource = { id: string; name?: string; sheetId: number; values?: string[][] };

export async function boundReport(
  api: APIRequestContext,
  opts: { name: string; fileId: string; sources: SeedSource[]; pages?: (empty: ReportPage[]) => ReportPage[] },
) {
  for (const source of opts.sources) await google.setSheet(opts.fileId, source.sheetId, source.values ?? SALES);
  const dataSources = opts.sources.map((s) => sheetSource(s.id, s.name ?? `Sales ${s.sheetId}`, opts.fileId, s.sheetId));
  const empty = createEmptyReport(opts.name);
  const report: Report = { ...empty, dataSources, ...(opts.pages && { pages: opts.pages(empty.pages) }) };
  const created = await api.post("/api/reports", { headers: { "content-type": "application/json" }, data: serializeReport(report) });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };
  for (const source of opts.sources) {
    const bound = await api.put(`/api/reports/${encodeURIComponent(id)}/bindings/${source.id}`, { data: { fileId: opts.fileId, sheetId: source.sheetId } });
    expect(bound.status()).toBe(200);
    expect(((await bound.json()) as { refresh: { ok: boolean } }).refresh.ok).toBe(true);
  }
  return { id, report: { ...report, id }, sources: dataSources };
}

export async function refreshNow(api: APIRequestContext, reportId: string, dsId: string) {
  await google.ageBindings(61, reportId);
  const res = await api.post(`/api/reports/${encodeURIComponent(reportId)}/bindings/${dsId}/refresh`, { data: {} });
  return { status: res.status(), body: (await res.json()) as Record<string, unknown> };
}

export async function viewLink(api: APIRequestContext, reportId: string): Promise<string> {
  const res = await api.post(`/api/reports/${encodeURIComponent(reportId)}/links`, { data: { label: "Viewers", role: "view" } });
  expect(res.status()).toBe(201);
  return `/s/${((await res.json()) as { token: string }).token}`;
}

export async function signIn(page: Page, who: Person, path = "/") {
  await page.goto(path);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await signInWithIssuer(page, who.email);
  await expect(page.getByRole("heading", { name: "Sign in" })).toHaveCount(0);
}

export async function installGoogleBrowser(page: Page, account: GoogleAccount, opts: { picked?: { id: string; name: string }; files?: Record<string, FakeFile> } = {}) {
  const state = { account, signInWindows: 0, scopes: [] as string[] };
  await page.exposeFunction("__e2eGoogleCode", async (scope?: string) => {
    state.signInWindows++;
    state.scopes.push(scope ?? "");
    return google.code(state.account, scope);
  });
  await page.route(/^https:\/\/(accounts|apis)\.google\.com\//, (route) => route.abort("blockedbyclient"));
  if (opts.picked) await installFakeGoogleClient(page, opts.picked);
  await page.addInitScript(() => {
    type CodeConfig = { scope?: string; callback: (response: { code?: string }) => void };
    const w = window as unknown as { google?: { accounts?: { oauth2?: Record<string, unknown> } }; __e2eGoogleCode: (scope?: string) => Promise<string> };
    w.google ??= {};
    w.google.accounts ??= {};
    w.google.accounts.oauth2 ??= {};
    w.google.accounts.oauth2.initCodeClient = (cfg: CodeConfig) => ({ requestCode: () => void w.__e2eGoogleCode(cfg.scope).then((code) => cfg.callback({ code })) });
    type TokenConfig = { scope: string; callback: (r: { access_token: string; expires_in: number; scope: string }) => void };
    let tokens = 0;
    w.google.accounts.oauth2.initTokenClient ??= (cfg: TokenConfig) => ({
      requestAccessToken: () => cfg.callback({ access_token: `tok-e2e-page-${++tokens}`, expires_in: 3600, scope: cfg.scope }),
    });
  });
  const sheets = opts.files ? await routeSheetsApi(page, opts.files) : null;
  return Object.assign(state, { sheets });
}

export async function freshPage(browser: Browser) {
  const context = await browser.newContext({ baseURL: APP });
  return { page: await context.newPage(), close: () => context.close() };
}
