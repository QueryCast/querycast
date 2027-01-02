import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { serializeReport } from "../../src/document/serialize";
import type { DataSource, Report } from "../../src/document/types";
import { buildBundle, importBundle, readBundle } from "../../src/persistence/bundle";
import { createHttpFileRepository, createHttpReportRepository, SNAPSHOT_TYPE } from "../../src/persistence/httpRepositories";
import { collectGarbage, GC_GRACE_MS } from "../jobs/gc";
import { createFakeGoogle, type FakeGoogle } from "../test/fakeGoogle";
import { DEFAULT_WORKSPACE_ID } from "../db/schema";
import { ORIGIN, startTestServer, type TestServer, type TestServerOptions } from "../test/harness";
import { ensureMember, removeMember } from "../users";
import { brokenSourceCounts, brokenSourcesOf, countBindingsForCredential, deleteBindingsForCredential } from "./store";

const open: TestServer[] = [];
/** Servers restarted on an open database close with it, so their blob folders are cleaned up here. */
const blobDirs: string[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
  for (const dir of blobDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function serve(options: TestServerOptions = {}): Promise<TestServer> {
  const server = await startTestServer(options);
  open.push(server);
  return server;
}

const send = (method: string, body?: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method,
  headers: { "content-type": "application/json", origin: ORIGIN, "x-requested-with": "QueryCast", ...headers },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});

const FILE = "1SalesSheet_id";
const SALES_V1 = [
  ["region", "amount"],
  ["EMEA", "10"],
  ["APAC", "20"],
];
const SALES_V2 = [
  ["region", "amount"],
  ["EMEA", "10"],
  ["APAC", "20"],
  ["LATAM", "30"],
];

function sheetSource(id = "ds1", overrides: Partial<NonNullable<DataSource["sheet"]>> = {}): DataSource {
  return {
    id,
    name: "Sales",
    kind: "sheets",
    fileName: "Sales",
    fields: [
      { id: "f_region", name: "region", sourceName: "region", type: "text", role: "dimension" },
      { id: "f_amount", name: "amount", sourceName: "amount", type: "number", role: "metric" },
    ],
    sheet: { id: FILE, published: false, private: true, gid: "7", tabName: "Q1", ...overrides },
  };
}

function reportWithSheet(name = "Sales Report", ds: DataSource = sheetSource()): Report {
  return { ...createEmptyReport(name), dataSources: [ds] };
}

async function connectAccount(server: TestServer, google: FakeGoogle, sub: string, email: string, headers: Record<string, string> = {}) {
  const res = await server.request("/api/google/connect", send("POST", { code: google.issueCode({ sub, email }), flow: "popup" }, headers));
  expect(res.status).toBe(200);
}

async function createReport(server: TestServer, report: Report, headers: Record<string, string> = {}) {
  const res = await server.request("/api/reports", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: serializeReport(report),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; rev: number; report: Report };
}

async function bindSheet(
  server: TestServer,
  reportId: string,
  dsId = "ds1",
  body: Record<string, unknown> = { fileId: FILE, sheetId: 7 },
  headers: Record<string, string> = {},
) {
  return server.request(`/api/reports/${reportId}/bindings/${dsId}`, send("PUT", body, headers));
}

async function readStored(server: TestServer, reportId: string, headers: Record<string, string> = {}) {
  const res = await server.request(`/api/reports/${reportId}`, { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    id: string;
    rev: number;
    report: Report;
    bindings: Record<string, { snapshot: { hash: string; rowCount: number; asOf: string; download: { url: string } } | null; refreshing: boolean; canRebind?: boolean; owner?: string }>;
  };
}

async function downloadByHash(server: TestServer, hash: string, reportId: string, headers: Record<string, string> = {}): Promise<Uint8Array> {
  const signedRes = await server.request(`/api/blobs/${hash}?report=${reportId}`, { headers });
  expect(signedRes.status).toBe(200);
  const signed = (await signedRes.json()) as { url: string; method: string; headers: Record<string, string> };
  const blobRes = await server.fetch(`${ORIGIN}${signed.url}`, { method: signed.method, headers: signed.headers });
  expect(blobRes.status).toBe(200);
  return new Uint8Array(await blobRes.arrayBuffer());
}

describe("bindings never travel", () => {
  it("duplicate drops bindings, keeps the last published snapshot, and survives original deletion + gc", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connectAccount(server, google, "g-1", "team@example.com");
    google.setSheet(FILE, 7, SALES_V1);

    const original = await createReport(server, reportWithSheet("Original"));
    const bound = (await (await bindSheet(server, original.id)).json()) as { snapshot: { hash: string; rowCount: number; asOf: string } };
    expect(bound.snapshot.rowCount).toBe(2);

    google.setSheet(FILE, 7, SALES_V2);
    server.advanceSeconds(61);
    const refreshed = (await (await server.request(`/api/reports/${original.id}/bindings/ds1/refresh`, send("POST", {}))).json()) as {
      snapshot: { hash: string; rowCount: number; asOf: string };
    };
    expect(refreshed.snapshot.hash).not.toBe(bound.snapshot.hash);
    expect(refreshed.snapshot.rowCount).toBe(3);

    const dupRes = await server.request(`/api/reports/${original.id}/duplicate`, { method: "POST" });
    expect(dupRes.status).toBe(201);
    const copy = (await dupRes.json()) as { id: string };

    const copyView = await readStored(server, copy.id);
    expect(copyView.bindings).toEqual({});
    expect(copyView.report.dataSources[0]!.snapshot).toEqual({
      hash: refreshed.snapshot.hash,
      rowCount: 3,
      createdAt: refreshed.snapshot.asOf,
    });
    expect(copyView.report.dataSources[0]!.rowCount).toBe(3);
    const copyBindings = await server.database.db.selectFrom("sheet_bindings").selectAll().where("report_id", "=", copy.id).execute();
    expect(copyBindings).toHaveLength(0);

    expect((await server.request(`/api/reports/${original.id}`, { method: "DELETE" })).status).toBe(204);
    const later = Date.now() + GC_GRACE_MS + 86_400_000;
    await collectGarbage(server.database.db, server.blobs, later);
    const bytes = await downloadByHash(server, refreshed.snapshot.hash, copy.id);
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("PAR1");
  });

  it("Save a copy (copyFrom) drops bindings across workspaces and copies the last published snapshot", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["*"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");

    await connectAccount(server, google, "g-ada", "ada@gmail.com", ada);
    google.setSheet(FILE, 7, SALES_V1);
    const original = await createReport(server, reportWithSheet("Ada Report"), ada);
    await bindSheet(server, original.id, "ds1", { fileId: FILE, sheetId: 7 }, ada);

    google.setSheet(FILE, 7, SALES_V2);
    server.advanceSeconds(61);
    const refreshed = (await (await server.request(`/api/reports/${original.id}/bindings/ds1/refresh`, send("POST", {}, ada))).json()) as {
      snapshot: { hash: string; rowCount: number; asOf: string };
    };
    const originalBytes = await downloadByHash(server, refreshed.snapshot.hash, original.id, ada);

    const linkRes = await server.request(`/api/reports/${original.id}/links`, send("POST", { label: "Co-edit", role: "edit" }, ada));
    expect(linkRes.status).toBe(201);
    const { token } = (await linkRes.json()) as { token: string };
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...grace, "x-querycast-share-token": token } })).status).toBe(200);

    const copyRes = await server.request(`/api/reports/${original.id}/copy`, { method: "POST", headers: grace });
    expect(copyRes.status).toBe(201);
    const copy = (await copyRes.json()) as { id: string };

    const copyView = await readStored(server, copy.id, grace);
    expect(copyView.bindings).toEqual({});
    expect(copyView.report.dataSources[0]!.snapshot).toEqual({
      hash: refreshed.snapshot.hash,
      rowCount: 3,
      createdAt: refreshed.snapshot.asOf,
    });
    const copyBytes = await downloadByHash(server, refreshed.snapshot.hash, copy.id, grace);
    expect(copyBytes).toEqual(originalBytes);

    expect((await server.request("/api/google/connection", send("DELETE", undefined, ada))).status).toBe(204);
    expect((await server.request(`/api/reports/${original.id}`, { method: "DELETE", headers: ada })).status).toBe(204);
    expect(await downloadByHash(server, refreshed.snapshot.hash, copy.id, grace)).toEqual(originalBytes);
  });

  it("export with data and import carry no binding and the imported copy opens on the last snapshot", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connectAccount(server, google, "g-1", "team@example.com");
    google.setSheet(FILE, 7, SALES_V2);

    const original = await createReport(server, reportWithSheet("Quarterly"));
    const bound = (await (await bindSheet(server, original.id)).json()) as { snapshot: { hash: string; rowCount: number; asOf: string } };

    const reports = createHttpReportRepository({ baseUrl: ORIGIN, fetch: server.fetch });
    const files = createHttpFileRepository({ baseUrl: ORIGIN, fetch: server.fetch });
    const opened = (await reports.get(original.id))!;
    expect(opened.report.dataSources[0]!.snapshot?.hash).toBe(bound.snapshot.hash);

    const { bytes, missing } = await buildBundle(opened.report, {
      readSnapshot: (ds) => files.getByHash(ds.snapshot!.hash, `${ds.id}.parquet`, SNAPSHOT_TYPE, opened.id),
      readImage: (fileId) => files.get(opened.id, fileId),
    });
    expect(missing).toEqual([]);

    const parsed = await readBundle(bytes);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.report.dataSources[0]!.snapshot).toEqual({
      hash: bound.snapshot.hash,
      rowCount: 3,
      createdAt: bound.snapshot.asOf,
    });

    const imported = await importBundle({ report: parsed.report, files: parsed.files }, { reports, files });
    expect(imported.id).not.toBe(original.id);
    const importedView = await readStored(server, imported.id);
    expect(importedView.bindings).toEqual({});
    expect(importedView.report.dataSources[0]!.snapshot?.hash).toBe(bound.snapshot.hash);
    const importedBytes = await downloadByHash(server, bound.snapshot.hash, imported.id);
    expect(new TextDecoder().decode(importedBytes.subarray(0, 4))).toBe("PAR1");

    const plainImported = await createReport(server, opened.report);
    expect(plainImported.id).not.toBe(original.id);
    expect((await readStored(server, plainImported.id)).bindings).toEqual({});
  });
});

describe("rebind guard", () => {
  it("refuses a grantee's PUT changing sheet, tab, range or credentials while allowing other edits, and reports owner in GET", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["*"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");

    await connectAccount(server, google, "g-ada", "ada@gmail.com", ada);
    await connectAccount(server, google, "g-grace", "grace@gmail.com", grace);
    google.setSheet(FILE, 7, SALES_V1);
    google.setSheet("1OtherSheet", 7, SALES_V1);

    const created = await createReport(server, reportWithSheet("Ada Report", sheetSource("ds1", { gid: "7", range: "A1:B3" })), ada);
    expect((await bindSheet(server, created.id, "ds1", { fileId: FILE, sheetId: 7, range: "A1:B3" }, ada)).status).toBe(200);

    const editLink = (await (await server.request(`/api/reports/${created.id}/links`, send("POST", { label: "Edit", role: "edit" }, ada))).json()) as { token: string };
    const viewLink = (await (await server.request(`/api/reports/${created.id}/links`, send("POST", { label: "View", role: "view" }, ada))).json()) as { token: string };
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...grace, "x-querycast-share-token": editLink.token } })).status).toBe(200);

    const graceView = await readStored(server, created.id, grace);
    expect(graceView.bindings.ds1).toMatchObject({ canRebind: false, owner: "ada@example.com" });
    const adaView = await readStored(server, created.id, ada);
    expect(adaView.bindings.ds1!.canRebind).toBeUndefined();
    expect(adaView.bindings.ds1!.owner).toBeUndefined();
    const anonShare = (await (await server.request("/api/share", { headers: { "x-querycast-share-token": viewLink.token } })).json()) as {
      bindings: Record<string, { owner?: string; canRebind?: boolean }>;
    };
    expect(anonShare.bindings.ds1!.owner).toBeUndefined();
    expect(anonShare.bindings.ds1!.canRebind).toBeUndefined();

    const fetchesBefore = google.fetches.length;
    const putBinding = await bindSheet(server, created.id, "ds1", { fileId: "1OtherSheet", sheetId: 7 }, grace);
    expect(putBinding.status).toBe(403);
    expect(await putBinding.json()).toMatchObject({ code: "rebind_forbidden" });
    const delBinding = await server.request(`/api/reports/${created.id}/bindings/ds1`, send("DELETE", undefined, grace));
    expect(delBinding.status).toBe(403);
    expect(google.fetches.length).toBe(fetchesBefore);

    const base = graceView.report;
    const putReport = (next: Report, rev = graceView.rev, headers = grace) =>
      server.request(`/api/reports/${created.id}?baseRev=${rev}`, {
        method: "PUT",
        headers: { "content-type": "application/json", ...headers },
        body: serializeReport(next),
      });

    const mutateSheet = (patch: Partial<NonNullable<DataSource["sheet"]>>): Report => ({
      ...base,
      dataSources: base.dataSources.map((ds) => (ds.id === "ds1" ? { ...ds, sheet: { ...ds.sheet!, ...patch } } : ds)),
    });

    for (const attempt of [
      mutateSheet({ id: "1OtherSheet" }),
      mutateSheet({ gid: "9" }),
      mutateSheet({ range: "A1:B2" }),
      mutateSheet({ range: undefined }),
      { ...base, dataSources: base.dataSources.map((ds) => (ds.id === "ds1" ? { ...ds, kind: "csv" as const, sheet: undefined } : ds)) },
    ]) {
      const res = await putReport(attempt);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ ok: false, reason: "error" });
    }

    const validEdit: Report = {
      ...base,
      pages: base.pages.map((p) => ({ ...p, name: "Executive Summary" })),
      dataSources: base.dataSources.map((ds) => (ds.id === "ds1" ? { ...ds, name: "Renamed Sales" } : ds)),
    };
    const saved = await putReport(validEdit);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ ok: true, summary: { rev: graceView.rev + 1 } });

    google.setSheet(FILE, 9, SALES_V2);
    expect((await bindSheet(server, created.id, "ds1", { fileId: FILE, sheetId: 9 }, ada)).status).toBe(200);
  });

  it("also blocks a co-editor in a shared workspace from rebinding someone else's source", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "shared", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");

    await connectAccount(server, google, "g-ada", "ada@gmail.com", ada);
    await connectAccount(server, google, "g-grace", "grace@gmail.com", grace);
    google.setSheet(FILE, 7, SALES_V1);

    const created = await createReport(server, reportWithSheet("Team Report"), ada);
    expect((await bindSheet(server, created.id, "ds1", { fileId: FILE, sheetId: 7 }, ada)).status).toBe(200);

    const graceView = await readStored(server, created.id, grace);
    expect(graceView.bindings.ds1).toMatchObject({ canRebind: false, owner: "ada@example.com" });

    expect((await bindSheet(server, created.id, "ds1", { fileId: FILE, sheetId: 8 }, grace)).status).toBe(403);
    const rawPut = await server.request(`/api/reports/${created.id}?baseRev=${graceView.rev}`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...grace },
      body: serializeReport({
        ...graceView.report,
        dataSources: graceView.report.dataSources.map((ds) => (ds.id === "ds1" ? { ...ds, sheet: { ...ds.sheet!, gid: "8" } } : ds)),
      }),
    });
    expect(rawPut.status).toBe(403);

    const okPut = await server.request(`/api/reports/${created.id}?baseRev=${graceView.rev}`, {
      method: "PUT",
      headers: { "content-type": "application/json", ...grace },
      body: serializeReport({ ...graceView.report, pages: graceView.report.pages.map((p) => ({ ...p, name: "Updated" })) }),
    });
    expect(okPut.status).toBe(200);
  });

  it("with no sign-in the shared connection lets anyone rebind", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });

    await connectAccount(server, google, "g-team", "team@example.com");
    google.setSheet(FILE, 7, SALES_V1);
    google.setSheet(FILE, 8, SALES_V2);

    const created = await createReport(server, reportWithSheet("Shared"));
    expect((await bindSheet(server, created.id, "ds1", { fileId: FILE, sheetId: 7 })).status).toBe(200);

    const viewB = await readStored(server, created.id);
    expect(viewB.bindings.ds1!.canRebind).toBeUndefined();
    expect((await bindSheet(server, created.id, "ds1", { fileId: FILE, sheetId: 8 })).status).toBe(200);
    const putB = await server.request(`/api/reports/${created.id}?baseRev=${viewB.rev}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: serializeReport({
        ...viewB.report,
        dataSources: viewB.report.dataSources.map((ds) => (ds.id === "ds1" ? { ...ds, sheet: { ...ds.sheet!, gid: "8" } } : ds)),
      }),
    });
    expect(putB.status).toBe(200);
  });
});

describe("Disconnect Google and member removal", () => {
  it("disconnect revokes at Google, deletes credential and all its bindings, keeps snapshots (including across GC and share links), and leaves other users alone", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "shared", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");

    await connectAccount(server, google, "g-ada", "ada@gmail.com", ada);
    await connectAccount(server, google, "g-grace", "grace@gmail.com", grace);
    google.setSheet(FILE, 7, SALES_V1);
    google.setSheet(FILE, 8, SALES_V2);

    const r1 = await createReport(server, reportWithSheet("R1"), ada);
    const r2 = await createReport(server, reportWithSheet("R2"), ada);
    const rGrace = await createReport(server, reportWithSheet("Grace Report"), grace);

    const b1 = (await (await bindSheet(server, r1.id, "ds1", { fileId: FILE, sheetId: 7 }, ada)).json()) as { snapshot: { hash: string; rowCount: number; asOf: string } };
    const b2 = (await (await bindSheet(server, r2.id, "ds1", { fileId: FILE, sheetId: 8 }, ada)).json()) as { snapshot: { hash: string; rowCount: number; asOf: string } };
    expect((await bindSheet(server, rGrace.id, "ds1", { fileId: FILE, sheetId: 7 }, grace)).status).toBe(200);
    // Opened while linked: what is read after disconnecting must not be what this read left cached.
    await readStored(server, r1.id, ada);

    expect((await server.request("/api/google/connection", { method: "DELETE", headers: ada })).status).toBe(403);
    expect((await server.request("/api/google/connection", send("DELETE", undefined, { ...ada, origin: "https://evil.example" }))).status).toBe(403);

    const disc = await server.request("/api/google/connection", send("DELETE", undefined, ada));
    expect(disc.status).toBe(204);

    expect(google.revoked).toEqual([google.refreshTokenFor("g-ada")]);
    expect(await (await server.request("/api/google/connection", { headers: ada })).json()).toEqual({ connected: false, shared: false });
    expect((await readStored(server, r1.id, ada)).bindings).toEqual({});
    expect((await readStored(server, r2.id, ada)).bindings).toEqual({});

    expect((await server.request(`/api/reports/${r1.id}/bindings/ds1/refresh`, send("POST", {}, ada))).status).toBe(404);

    const r1After = await readStored(server, r1.id, ada);
    expect(r1After.report.dataSources[0]!.snapshot).toEqual({ hash: b1.snapshot.hash, rowCount: 2, createdAt: b1.snapshot.asOf });
    const r2After = await readStored(server, r2.id, ada);
    expect(r2After.report.dataSources[0]!.snapshot).toEqual({ hash: b2.snapshot.hash, rowCount: 3, createdAt: b2.snapshot.asOf });

    const later = Date.now() + GC_GRACE_MS + 86_400_000;
    expect(await collectGarbage(server.database.db, server.blobs, later)).toBe(0);
    expect((await downloadByHash(server, b1.snapshot.hash, r1.id, ada)).byteLength).toBeGreaterThan(0);
    expect((await downloadByHash(server, b2.snapshot.hash, r2.id, ada)).byteLength).toBeGreaterThan(0);

    expect(await (await server.request("/api/google/connection", { headers: grace })).json()).toMatchObject({ connected: true, email: "grace@gmail.com" });
    expect((await readStored(server, rGrace.id, grace)).bindings.ds1).toBeTruthy();
  });

  it("a failed Google revoke still disconnects, deletes credential and bindings, keeps snapshots, and logs without tokens", async () => {
    const logLines: string[] = [];
    const google = createFakeGoogle();
    const server = await serve({ google, logLines });
    await connectAccount(server, google, "g-1", "team@example.com");
    google.setSheet(FILE, 7, SALES_V1);

    const created = await createReport(server, reportWithSheet("Sales"));
    const bound = (await (await bindSheet(server, created.id)).json()) as { snapshot: { hash: string; rowCount: number; asOf: string } };

    google.failNext("unavailable");
    const disc = await server.request("/api/google/connection", send("DELETE"));
    expect(disc.status).toBe(204);

    expect(await (await server.request("/api/google/connection")).json()).toEqual({ connected: false, shared: true });
    const after = await readStored(server, created.id);
    expect(after.bindings).toEqual({});
    expect(after.report.dataSources[0]!.snapshot).toEqual({ hash: bound.snapshot.hash, rowCount: 2, createdAt: bound.snapshot.asOf });
    expect((await downloadByHash(server, bound.snapshot.hash, created.id)).byteLength).toBeGreaterThan(0);

    expect(logLines.some((line) => line.includes("Google revoke failed"))).toBe(true);
    const joined = logLines.join("\n");
    for (const token of google.allRefreshTokens()) expect(joined).not.toContain(token);
  });

  it("disconnecting Google concurrently with renaming a report keeps both the new name and the latest snapshot", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connectAccount(server, google, "g-1", "team@example.com");
    google.setSheet(FILE, 7, SALES_V1);

    const created = await createReport(server, reportWithSheet("Sales"));
    const first = (await (await bindSheet(server, created.id)).json()) as { snapshot: { hash: string; rowCount: number; asOf: string } };
    const saved = await server.request(`/api/reports/${created.id}?baseRev=${created.rev}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: serializeReport({
        ...created.report,
        id: created.id,
        dataSources: created.report.dataSources.map((ds) => ({
          ...ds,
          rowCount: first.snapshot.rowCount,
          snapshot: { hash: first.snapshot.hash, rowCount: first.snapshot.rowCount, createdAt: first.snapshot.asOf },
        })),
      }),
    });
    expect(saved.status).toBe(200);
    google.setSheet(FILE, 7, SALES_V2);
    server.advanceSeconds(61);
    const refreshed = (await (await server.request(`/api/reports/${created.id}/bindings/ds1/refresh`, send("POST", {}))).json()) as {
      snapshot: { hash: string; rowCount: number; asOf: string };
    };
    expect(refreshed.snapshot.hash).not.toBe(first.snapshot.hash);

    const [discRes, renameRes] = await Promise.all([
      server.request("/api/google/connection", send("DELETE")),
      server.request(`/api/reports/${created.id}`, send("PATCH", { name: "Renamed" })),
    ]);
    expect(discRes.status).toBe(204);
    expect(renameRes.status).toBe(200);

    const after = await readStored(server, created.id);
    expect(after.bindings).toEqual({});
    expect(after.report.name).toBe("Renamed");
    expect(after.report.dataSources[0]!.snapshot).toMatchObject({ hash: refreshed.snapshot.hash, rowCount: 3 });
  });

  it.skipIf(!process.env.TEST_DATABASE_URL?.trim())(
    "bulk unlink holds the workspace lock on Postgres so a concurrent rename cannot overwrite the preserved snapshot",
    async () => {
      const google = createFakeGoogle();
      const server = await serve({ google });
      await connectAccount(server, google, "g-1", "team@example.com");
      google.setSheet(FILE, 7, SALES_V1);

      const created = await createReport(server, reportWithSheet("Sales"));
      const first = (await (await bindSheet(server, created.id)).json()) as { snapshot: { hash: string; rowCount: number; asOf: string } };
      const saved = await server.request(`/api/reports/${created.id}?baseRev=${created.rev}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: serializeReport({
          ...created.report,
          id: created.id,
          dataSources: created.report.dataSources.map((ds) => ({
            ...ds,
            rowCount: first.snapshot.rowCount,
            snapshot: { hash: first.snapshot.hash, rowCount: first.snapshot.rowCount, createdAt: first.snapshot.asOf },
          })),
        }),
      });
      expect(saved.status).toBe(200);
      google.setSheet(FILE, 7, SALES_V2);
      server.advanceSeconds(61);
      const refreshed = (await (await server.request(`/api/reports/${created.id}/bindings/ds1/refresh`, send("POST", {}))).json()) as {
        snapshot: { hash: string; rowCount: number; asOf: string };
      };
      expect(refreshed.snapshot.hash).not.toBe(first.snapshot.hash);

      const db = server.database.db;
      const bindingRow = await db.selectFrom("sheet_bindings").select(["workspace_id", "credential_user_id"]).executeTakeFirstOrThrow();
      let preserved!: () => void;
      const onPreserved = new Promise<void>((resolve) => {
        preserved = resolve;
      });
      let commitUnlink!: () => void;
      const releaseUnlink = new Promise<void>((resolve) => {
        commitUnlink = resolve;
      });

      let removedCount = 0;
      const unlinkTx = db.transaction().execute(async (trx) => {
        removedCount = await deleteBindingsForCredential(trx, bindingRow.credential_user_id);
        preserved();
        await releaseUnlink;
      });

      let lockError: unknown = null;
      let renameStatus = 0;
      try {
        await onPreserved;
        await sql`select id from workspaces where id = ${bindingRow.workspace_id} for no key update nowait`
          .execute(db)
          .catch((error) => {
            lockError = error;
          });
        const renamePromise = server.request(`/api/reports/${created.id}`, send("PATCH", { name: "Renamed" }));
        commitUnlink();
        const [, renameRes] = await Promise.all([unlinkTx, renamePromise]);
        renameStatus = renameRes.status;
      } finally {
        commitUnlink();
        await unlinkTx.catch(() => {});
      }

      expect(removedCount).toBe(1);
      expect(lockError).toBeTruthy();
      expect(renameStatus).toBe(200);

      const after = await readStored(server, created.id);
      expect(after.bindings).toEqual({});
      expect(after.report.name).toBe("Renamed");
      expect(after.report.dataSources[0]!.snapshot).toMatchObject({ hash: refreshed.snapshot.hash, rowCount: 3 });
    },
  );

  it("removing a workspace member deletes only that workspace's bindings (preserving snapshots) with no Google revoke", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["*"] } });
    const ada = await server.signIn("ada@example.com");
    await connectAccount(server, google, "g-ada", "ada@gmail.com", ada);
    google.setSheet(FILE, 7, SALES_V1);

    const personalReport = await createReport(server, reportWithSheet("Personal"), ada);
    expect((await bindSheet(server, personalReport.id, "ds1", { fileId: FILE, sheetId: 7 }, ada)).status).toBe(200);

    const db = server.database.db;
    const adaUser = await db.selectFrom("users").select("id").where("email", "=", "ada@example.com").executeTakeFirstOrThrow();
    const teamWs = "00000000-0000-7000-8000-0000000000aa";
    await db.insertInto("workspaces").values({ id: teamWs, name: "Team", created_at: new Date().toISOString() }).execute();
    await ensureMember(db, adaUser.id, teamWs, "editor");

    const teamReportId = "00000000-0000-7000-8000-0000000000bb";
    const teamDoc = { ...reportWithSheet("Team Report"), id: teamReportId };
    await db
      .insertInto("reports")
      .values({
        id: teamReportId,
        workspace_id: teamWs,
        name: teamDoc.name,
        owner: null,
        rev: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        json: serializeReport(teamDoc),
      })
      .execute();
    const teamBound = (await (await bindSheet(server, teamReportId, "ds1", { fileId: FILE, sheetId: 7 }, ada)).json()) as {
      snapshot: { hash: string; rowCount: number; asOf: string };
    };
    expect(teamBound.snapshot.rowCount).toBe(2);

    await removeMember(db, teamWs, adaUser.id);

    expect(google.revoked).toEqual([]);
    expect(await (await server.request("/api/google/connection", { headers: ada })).json()).toMatchObject({ connected: true, status: "active" });

    expect(await db.selectFrom("sheet_bindings").selectAll().where("workspace_id", "=", teamWs).execute()).toHaveLength(0);
    const teamRow = await db.selectFrom("reports").select("json").where("id", "=", teamReportId).executeTakeFirstOrThrow();
    expect(JSON.parse(teamRow.json).dataSources[0].snapshot).toEqual({
      hash: teamBound.snapshot.hash,
      rowCount: 2,
      createdAt: teamBound.snapshot.asOf,
    });
    expect((await readStored(server, personalReport.id, ada)).bindings.ds1).toBeTruthy();
  });

  it("deleting an account revokes at Google and drops bindings on reports in other workspaces while keeping their snapshots", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["*"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");

    await connectAccount(server, google, "g-grace", "grace@gmail.com", grace);
    google.setSheet(FILE, 7, SALES_V1);

    const adaReport = await createReport(server, reportWithSheet("Ada Report"), ada);
    const link = (await (await server.request(`/api/reports/${adaReport.id}/links`, send("POST", { label: "Edit", role: "edit" }, ada))).json()) as { token: string };
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...grace, "x-querycast-share-token": link.token } })).status).toBe(200);
    const graceBound = (await (await bindSheet(server, adaReport.id, "ds1", { fileId: FILE, sheetId: 7 }, grace)).json()) as {
      snapshot: { hash: string; rowCount: number; asOf: string };
    };

    expect((await server.request("/api/me", { method: "DELETE", headers: grace })).status).toBe(204);
    expect(google.revoked).toEqual([google.refreshTokenFor("g-grace")]);
    const adaAfter = await readStored(server, adaReport.id, ada);
    expect(adaAfter.bindings).toEqual({});
    expect(adaAfter.report.dataSources[0]!.snapshot).toEqual({
      hash: graceBound.snapshot.hash,
      rowCount: 2,
      createdAt: graceBound.snapshot.asOf,
    });
  });

  it("removing an edit-link grantee deletes only their bindings on that report (preserving snapshots) with no Google revoke", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "personal", allowedDomains: ["*"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");

    await connectAccount(server, google, "g-grace", "grace@gmail.com", grace);
    google.setSheet(FILE, 7, SALES_V1);

    const graceOwn = await createReport(server, reportWithSheet("Grace Own"), grace);
    expect((await bindSheet(server, graceOwn.id, "ds1", { fileId: FILE, sheetId: 7 }, grace)).status).toBe(200);

    const adaReport = await createReport(server, reportWithSheet("Ada Report"), ada);
    const link = (await (await server.request(`/api/reports/${adaReport.id}/links`, send("POST", { label: "Edit", role: "edit" }, ada))).json()) as { token: string };
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...grace, "x-querycast-share-token": link.token } })).status).toBe(200);
    const sharedBound = (await (await bindSheet(server, adaReport.id, "ds1", { fileId: FILE, sheetId: 7 }, grace)).json()) as {
      snapshot: { hash: string; rowCount: number; asOf: string };
    };

    const graceUser = await server.database.db.selectFrom("users").select("id").where("email", "=", "grace@example.com").executeTakeFirstOrThrow();
    expect((await server.request(`/api/reports/${adaReport.id}/grants/${graceUser.id}`, { method: "DELETE", headers: ada })).status).toBe(204);

    expect(google.revoked).toEqual([]);
    expect((await readStored(server, graceOwn.id, grace)).bindings.ds1).toBeTruthy();
    const adaAfter = await readStored(server, adaReport.id, ada);
    expect(adaAfter.bindings).toEqual({});
    expect(adaAfter.report.dataSources[0]!.snapshot).toEqual({
      hash: sharedBound.snapshot.hash,
      rowCount: 2,
      createdAt: sharedBound.snapshot.asOf,
    });
  });

  it("disconnect answers 404 when Google connect is off", async () => {
    const server = await serve({ google: createFakeGoogle(), credentialsKey: null });
    expect((await server.request("/api/google/connection", send("DELETE"))).status).toBe(404);
  });
});

describe("a removed bound source", () => {
  it("a co-editor's save that removes another person's bound source stops its refreshes, and its binding and snapshot go after gc's grace", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "shared", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    await connectAccount(server, google, "g-ada", "ada@gmail.com", ada);
    google.setSheet(FILE, 7, SALES_V1);
    const created = await createReport(server, { ...createEmptyReport("Sales"), dataSources: [sheetSource("ds1"), sheetSource("ds2")] }, ada);
    const bound = (await (await bindSheet(server, created.id, "ds1", { fileId: FILE, sheetId: 7 }, ada)).json()) as { snapshot: { hash: string } };

    const current = await readStored(server, created.id, grace);
    const without = { ...current.report, dataSources: current.report.dataSources.filter((ds) => ds.id !== "ds1") };
    const saved = await server.request(`/api/reports/${created.id}?baseRev=${current.rev}`, { method: "PUT", headers: { "content-type": "application/json", ...grace }, body: serializeReport(without) });
    expect(saved.status).toBe(200);

    const fetches = google.fetches.length;
    server.advanceSeconds(2 * 86_400);
    expect((await readStored(server, created.id, ada)).bindings).toEqual({});
    expect(await (await server.request(`/api/reports/${created.id}/bindings/status?view=1`, { headers: grace })).json()).toEqual({ bindings: {} });
    expect(google.fetches.length).toBe(fetches);
    await collectGarbage(server.database.db, server.blobs, Date.now() + 2 * 86_400_000 + GC_GRACE_MS + 86_400_000);
    expect(await server.database.db.selectFrom("sheet_bindings").selectAll().execute()).toEqual([]);
    const { workspace_id: workspaceId } = await server.database.db.selectFrom("reports").select("workspace_id").where("id", "=", created.id).executeTakeFirstOrThrow();
    expect(await server.blobs.head({ workspaceId, sha256: bound.snapshot.hash })).toBeNull();
  });

  it("a co-editor's save that lands between a new source's bind and its own save keeps the binding", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google, settings: { auth: "accounts", workspaces: "shared", allowedDomains: ["example.com"] } });
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    await connectAccount(server, google, "g-ada", "ada@gmail.com", ada);
    google.setSheet(FILE, 7, SALES_V1);
    const created = await createReport(server, { ...createEmptyReport("Sales"), dataSources: [sheetSource("ds2")] }, ada);
    // Ada's browser binds the source she just added before its report save reaches the server.
    expect((await bindSheet(server, created.id, "ds1", { fileId: FILE, sheetId: 7 }, ada)).status).toBe(200);

    const current = await readStored(server, created.id, grace);
    const renamed = { ...current.report, name: "Sales (Grace)" };
    const put = (report: typeof renamed, rev: number, who: Record<string, string>) =>
      server.request(`/api/reports/${created.id}?baseRev=${rev}`, { method: "PUT", headers: { "content-type": "application/json", ...who }, body: serializeReport(report) });
    expect((await put(renamed, current.rev, grace)).status).toBe(200);
    expect(await server.database.db.selectFrom("sheet_bindings").select("data_source_id").execute()).toEqual([{ data_source_id: "ds1" }]);

    const latest = await readStored(server, created.id, ada);
    const withDs1 = { ...latest.report, dataSources: [...latest.report.dataSources, sheetSource("ds1")] };
    expect((await put(withDs1, latest.rev, ada)).status).toBe(200);
    expect(Object.keys((await readStored(server, created.id, ada)).bindings ?? {})).toEqual(["ds1"]);
  });

  it("undoing a removal finds the source still connected, unless someone new could edit the report in between", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connectAccount(server, google, "g-1", "team@example.com");
    google.setSheet(FILE, 7, SALES_V1);
    const created = await createReport(server, { ...createEmptyReport("Sales"), dataSources: [sheetSource("ds1"), sheetSource("ds2")] });
    expect((await bindSheet(server, created.id, "ds1", { fileId: FILE, sheetId: 7 })).status).toBe(200);
    server.advanceSeconds(1);
    const { report, rev } = await readStored(server, created.id);
    const without = { ...report, dataSources: report.dataSources.filter((ds) => ds.id !== "ds1") };
    expect((await server.reports.save(created.id, without, rev)).ok).toBe(true);
    expect((await server.reports.save(created.id, report, rev + 1)).ok).toBe(true);
    expect(Object.keys((await readStored(server, created.id)).bindings)).toEqual(["ds1"]);

    server.advanceSeconds(1);
    expect((await server.reports.save(created.id, without, rev + 2)).ok).toBe(true);
    // Just added, and already refreshed once, but not in a save yet: that one isn't removed.
    expect((await bindSheet(server, created.id, "ds3", { fileId: FILE, sheetId: 7 })).status).toBe(200);
    const { db } = server.database;
    await db.updateTable("sheet_bindings").set({ updated_at: new Date(server.now().getTime() + 1000).toISOString() }).where("data_source_id", "=", "ds3").execute();
    const at = server.now().toISOString();
    await sql`insert into users (id, name, email, email_verified, created_at, updated_at) values ('grace', 'Grace', 'grace@example.com', false, ${at}, ${at})`.execute(db);
    await ensureMember(db, "grace", DEFAULT_WORKSPACE_ID, "editor");
    const both = { ...report, dataSources: [...report.dataSources, sheetSource("ds3")] };
    expect((await server.reports.save(created.id, both, rev + 3)).ok).toBe(true);
    expect(Object.keys((await readStored(server, created.id)).bindings)).toEqual(["ds3"]);
  });

  it("restoring a version without a bound source keeps its binding, so restoring back finds the source bound", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connectAccount(server, google, "g-1", "team@example.com");
    google.setSheet(FILE, 7, SALES_V1);
    const created = await createReport(server, createEmptyReport("Sales"));
    const plain = await server.reports.save(created.id, created.report, created.rev);
    expect((await bindSheet(server, created.id, "ds1")).status).toBe(200);
    const stored = await readStored(server, created.id);
    expect((await server.reports.save(created.id, { ...stored.report, dataSources: [sheetSource()] }, stored.rev)).ok).toBe(true);
    const withoutSheet = (await server.reports.listVersions!(created.id)).versions.find((v) => plain.ok && v.rev === plain.summary.rev)!;

    expect((await server.reports.restoreVersion!(created.id, withoutSheet.id, stored.rev + 1)).ok).toBe(true);
    expect((await readStored(server, created.id)).bindings).toEqual({});
    const { currentRev, versions } = await server.reports.listVersions!(created.id);
    const withSheet = versions.find((v) => v.rev === stored.rev + 1)!;
    expect((await server.reports.restoreVersion!(created.id, withSheet.id, currentRev)).ok).toBe(true);
    expect(Object.keys((await readStored(server, created.id)).bindings)).toEqual(["ds1"]);
  });

  it("a source bound and then undone before any save counts nowhere, and gc drops its binding and snapshot", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connectAccount(server, google, "g-1", "team@example.com");
    google.setSheet(FILE, 7, SALES_V1);
    const created = await createReport(server, { ...createEmptyReport("Sales"), dataSources: [sheetSource("ds2")] });
    // Bound in the browser; the add is then undone, so no save ever holds ds1.
    const bound = (await (await bindSheet(server, created.id, "ds1")).json()) as { snapshot: { hash: string } };
    const db = server.database.db;
    const { credential_user_id: owner, workspace_id: workspaceId } = await db.selectFrom("sheet_bindings").select(["credential_user_id", "workspace_id"]).executeTakeFirstOrThrow();
    await db.updateTable("sheet_bindings").set({ status: "broken", broken_reason: "not_found" }).execute();

    expect(await countBindingsForCredential(db, owner)).toBe(0);
    expect(await brokenSourceCounts(db, owner)).toEqual(new Map());
    expect(await brokenSourcesOf(db, owner)).toEqual([]);

    await collectGarbage(db, server.blobs, Date.now() + GC_GRACE_MS / 2);
    expect(await db.selectFrom("sheet_bindings").selectAll().execute()).toHaveLength(1);
    await collectGarbage(db, server.blobs, Date.now() + GC_GRACE_MS + 86_400_000);
    expect(await db.selectFrom("sheet_bindings").selectAll().execute()).toEqual([]);
    expect(await server.blobs.head({ workspaceId, sha256: bound.snapshot.hash })).toBeNull();
  });

  it("a binding whose source is not in the report is ignored by the view, the status check and refresh on view", async () => {
    const google = createFakeGoogle();
    const server = await serve({ google });
    await connectAccount(server, google, "g-1", "team@example.com");
    google.setSheet(FILE, 7, SALES_V1);
    const created = await createReport(server, { ...createEmptyReport("Sales"), dataSources: [sheetSource("ds1"), sheetSource("ds2")] });
    expect((await bindSheet(server, created.id, "ds1")).status).toBe(200);
    // As a report saved before the server dropped orphans would be: the source is gone from the JSON, its binding stays.
    const without = { ...created.report, id: created.id, dataSources: created.report.dataSources.filter((ds) => ds.id !== "ds1") };
    await server.database.db.updateTable("reports").set({ json: serializeReport(without) }).where("id", "=", created.id).execute();

    const fetches = google.fetches.length;
    server.advanceSeconds(2 * 86_400);
    expect((await readStored(server, created.id)).bindings).toEqual({});
    expect(await (await server.request(`/api/reports/${created.id}/bindings/status?view=1`)).json()).toEqual({ bindings: {} });
    expect(google.fetches.length).toBe(fetches);
  });
});

describe("a member removed from the allow-list", () => {
  async function adaRemoved() {
    const google = createFakeGoogle();
    const settings = { auth: "accounts" as const, workspaces: "shared" as const, allowedEmails: ["ada@example.com", "grace@example.com"] };
    const before = await serve({ google, settings });
    const ada = await before.signIn("ada@example.com");
    const grace = await before.signIn("grace@example.com");
    await connectAccount(before, google, "g-ada", "ada@gmail.com", ada);
    google.setSheet(FILE, 7, SALES_V1);
    const created = await createReport(before, reportWithSheet("Sales"), ada);
    const bound = (await (await bindSheet(before, created.id, "ds1", { fileId: FILE, sheetId: 7 }, ada)).json()) as { snapshot: { hash: string } };
    expect((await readStored(before, created.id, grace)).report.id).toBe(created.id);

    // Her membership row is still there after the restart.
    const blobDir = mkdtempSync(join(tmpdir(), "querycast-blobs-"));
    blobDirs.push(blobDir);
    const server = await startTestServer({ google, database: before.database, blobDir, settings: { ...settings, allowedEmails: ["grace@example.com"] } });
    google.setSheet(FILE, 7, SALES_V2);
    return { google, server, ada, grace, reportId: created.id, bound };
  }

  it("her credential no longer refreshes anything: no Google call, nothing published", async () => {
    const { google, server, grace, reportId, bound } = await adaRemoved();
    const fetches = google.fetches.length;
    const refreshes = google.refreshedWith.length;
    server.advanceSeconds(2 * 86_400);
    const view = await readStored(server, reportId, grace);
    expect(view.bindings.ds1!.snapshot!.hash).toBe(bound.snapshot.hash);
    const refreshNow = await server.request(`/api/reports/${reportId}/bindings/ds1/refresh`, send("POST", {}, grace));
    expect(refreshNow.status).toBe(409);
    expect(await refreshNow.json()).toMatchObject({ code: "not_editor" });
    expect(google.fetches.length).toBe(fetches);
    expect(google.refreshedWith.length).toBe(refreshes);
    expect((await readStored(server, reportId, grace)).bindings.ds1!.snapshot!.hash).toBe(bound.snapshot.hash);
  });

  it("her next sign-in is refused and removes her membership and her bindings there, keeping their snapshots", async () => {
    const { server, ada, grace, reportId, bound } = await adaRemoved();
    expect((await server.request("/api/reports", { headers: ada })).status).toBe(403);
    const db = server.database.db;
    expect(await db.selectFrom("memberships").innerJoin("users", "users.id", "memberships.user_id").select("users.email").execute()).toEqual([{ email: "grace@example.com" }]);
    expect(await db.selectFrom("sheet_bindings").selectAll().execute()).toEqual([]);
    expect((await readStored(server, reportId, grace)).report.dataSources[0]!.snapshot).toMatchObject({ hash: bound.snapshot.hash });
  });
});
