/** Public Google Sheets: the server reads them, with no credential and from Google alone, and a view link never learns which sheet it was. */
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import type { Report } from "../../src/document/types";
import type { SheetFetch } from "../google/publicSheet";
import { PUBLIC_SHEET, bindingFor, deleteBinding, saveBinding } from "./store";
import { startTestServer, type TestServer, type TestServerOptions } from "../test/harness";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

const FILE = "1PublicSheet_id-9";
const PUBLISHED = "2PACX-1vPublished";
const csv = (text: string) => new Response(text, { headers: { "content-type": "text/csv; charset=utf-8" } });
const redirect = (location: string) => new Response(null, { status: 307, headers: { location } });
const signIn = () => redirect("https://accounts.google.com/ServiceLogin?continue=x");
const DOWNLOAD = "https://doc-0s-sheets.googleusercontent.com/export/abc";

function fakeSheet(answer: (url: URL) => Response | Promise<Response>) {
  const asked: string[] = [];
  const sheetFetch: SheetFetch = async (url) => {
    asked.push(url);
    return answer(new URL(url));
  };
  return { asked, sheetFetch };
}

const send = (method: string, headers: Record<string, string>, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json", origin: "http://querycast.test", "x-requested-with": "QueryCast", ...headers },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});

function sheetReport(): Report {
  const report = createEmptyReport("Sales");
  report.dataSources.push({
    id: "ds",
    name: "Sales sheet",
    kind: "sheets",
    fileName: "Google Sheet",
    fields: [
      { id: "region", name: "region", sourceName: "region", type: "text", role: "dimension" },
      { id: "person", name: "person", sourceName: "person", type: "text", role: "dimension" },
      { id: "amount", name: "amount", sourceName: "amount", type: "number", role: "metric" },
    ],
    sheet: { id: FILE, published: false },
  });
  report.pages[0]!.widgets.push({
    id: "by_region",
    type: "bar",
    dataSourceId: "ds",
    layout: { x: 0, y: 0, w: 4, h: 4 },
    query: { dimensions: [{ fieldId: "region" }], metrics: [{ fieldId: "amount", agg: "sum" }], filters: [], sort: [] },
    style: {},
  } as Report["pages"][number]["widgets"][number]);
  return report;
}

const ROWS = "region,person,amount\nEMEA,Ada,10\nAPAC,Alan,20\n";

async function start(sheetFetch: SheetFetch, options: TestServerOptions = {}) {
  const server = await startTestServer({ settings: { auth: "accounts", ...options.settings }, ...options, sheetFetch });
  open.push(server);
  const { cookie } = await server.signIn("ada@example.com");
  const created = (await (await server.request("/api/reports", send("POST", { cookie }, sheetReport()))).json()) as { id: string };
  const path = `/api/reports/${created.id}`;
  const bind = async (target: Record<string, unknown> = { fileId: FILE }, headers: Record<string, string> = { cookie }, source = "ds") => {
    const res = await server.request(`${path}/bindings/${source}`, send("PUT", headers, { public: true, ...target }));
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  const query = async (headers: Record<string, string>) => {
    const res = await server.request(`${path}/live/query`, send("POST", headers, { kind: "widget", widgetId: "by_region", widget: sheetReport().pages[0]!.widgets[0], dataSourceId: "ds", sourceRevision: "", interaction: { filters: {}, drill: {} } }));
    return ((await res.json()) as Record<string, any>).results?.main.rows;
  };
  const report = async (headers: Record<string, string> = { cookie }) => (await (await server.request(path, { headers })).json()) as Record<string, any>;
  const viewer = async () => {
    const link = await server.request(`${path}/links`, send("POST", { cookie }, { label: "Board", role: "view" }));
    return { "x-querycast-share-token": ((await link.json()) as { token: string }).token };
  };
  return { server, path, cookie, bind, query, report, viewer };
}

describe("a public sheet", () => {
  it("is read once by the server, with no Google connection, for editors and view links alike", async () => {
    const google = fakeSheet((url) => (url.hostname === "docs.google.com" ? redirect(DOWNLOAD) : csv(ROWS)));
    const { bind, query, cookie, viewer } = await start(google.sheetFetch);
    const bound = await bind({ fileId: FILE, sheetId: 42, range: "b2:d" });
    expect(bound.body).toMatchObject({ snapshot: { rowCount: 2 }, refresh: { ok: true, outcome: "updated" } });
    expect(google.asked).toEqual([`https://docs.google.com/spreadsheets/d/${FILE}/export?format=csv&gid=42&range=B2%3AD`, DOWNLOAD]);
    const expected = [["APAC", 20], ["EMEA", 10]];
    expect(await query({ cookie })).toEqual(expected);
    expect(await query(await viewer())).toEqual(expected);
    expect(google.asked).toHaveLength(2);
  });

  it("published to the web is read from its published address", async () => {
    const google = fakeSheet(() => csv(ROWS));
    const { bind } = await start(google.sheetFetch);
    expect((await bind({ fileId: PUBLISHED })).body.refresh.ok).toBe(true);
    expect(google.asked).toEqual([`https://docs.google.com/spreadsheets/d/e/${PUBLISHED}/pub?output=csv`]);
  });

  it("whose owner turned off downloading still loads, without the grid's empty columns", async () => {
    const google = fakeSheet((url) => (url.pathname.endsWith("/gviz/tq") ? csv('"region","note","",""\n"EMEA","line 1\n""line"" 2,""","",""\n"APAC","","",""\n') : signIn()));
    const { bind, server, path, cookie } = await start(google.sheetFetch);
    expect((await bind()).body.snapshot.rowCount).toBe(2);
    const fields = (await (await server.request(`${path}/sources/ds/fields`, send("POST", { cookie }, {}))).json()) as { fields: { sourceName: string }[] };
    expect(fields.fields.map((f) => f.sourceName)).toEqual(["region", "note"]);
  });

  it("doesn't replace or remove a binding another editor made after this one was checked", async () => {
    const google = fakeSheet(() => csv(ROWS));
    const { bind, server, path } = await start(google.sheetFetch);
    await bind();
    const reportId = path.split("/").at(-1)!;
    const checked = (await bindingFor(server.database.db, reportId, "ds"))!;
    const target = { workspaceId: checked.workspaceId, reportId, dataSourceId: "ds", credentialUserId: PUBLIC_SHEET, fileId: "other", range: checked.range };
    const theirs = await saveBinding(server.database.db, target, checked, new Date());
    expect(theirs).toMatchObject({ fileId: "other" });
    for (const replacing of [checked, null]) {
      expect(await saveBinding(server.database.db, { ...target, fileId: "mine" }, replacing, new Date())).toBeNull();
    }
    expect(await deleteBinding(server.database.db, checked)).toBe(false);
    expect(await bindingFor(server.database.db, reportId, "ds")).toEqual(theirs);
  });

  it("gives the same data snapshot when nothing changed", async () => {
    const google = fakeSheet(() => csv(ROWS));
    const { bind, server, path, cookie } = await start(google.sheetFetch);
    await bind();
    server.advanceSeconds(120);
    const again = await server.request(`${path}/bindings/ds/refresh`, send("POST", { cookie }));
    expect(await again.json()).toMatchObject({ outcome: "unchanged" });
  });
});

describe("what the server will fetch", () => {
  it("is only Google's own pages: other ids, ranges and redirects are refused", async () => {
    const google = fakeSheet(() => redirect("http://169.254.169.254/latest/meta-data"));
    const { bind } = await start(google.sheetFetch);
    for (const target of [{ fileId: "../../evil" }, { fileId: "a/b" }, { fileId: FILE, sheetId: "1&x=y" }, { fileId: FILE, range: "A1&gid=2" }, {}]) {
      expect((await bind(target)).status, JSON.stringify(target)).toBe(400);
    }
    expect(google.asked).toEqual([]);
    for (const location of ["http://169.254.169.254/", "https://googleusercontent.com.evil.test/", "http://doc.googleusercontent.com/", "https://docs.google.com:8443/", "file:///etc/passwd"]) {
      const elsewhere = fakeSheet(() => redirect(location));
      const refused = await (await start(elsewhere.sheetFetch)).bind();
      expect(refused.body.refresh).toMatchObject({ ok: false, reason: "not_shared" });
      expect(elsewhere.asked.every((url) => url.startsWith(`https://docs.google.com/spreadsheets/d/${FILE}/`))).toBe(true);
    }
  });

  it("stops at the size limit", async () => {
    const google = fakeSheet(() => csv(`a\n${"x".repeat(2_000_000)}\n`));
    const { bind } = await start(google.sheetFetch, { settings: { auth: "accounts", maxRefreshMb: 1 } });
    expect((await bind()).body).toMatchObject({ snapshot: null, refresh: { ok: false, reason: "sheet_too_large" } });
  });

  it("is limited: two editors opening a report share one read, a view refreshes only when due, and one person can't flood Google", async () => {
    const held = Promise.withResolvers<void>();
    const google = fakeSheet(async () => {
      await held.promise;
      return csv(ROWS);
    });
    const { bind, server, viewer, path } = await start(google.sheetFetch);
    const grace = await server.signIn("grace@example.com");
    const both = [bind(), bind({ fileId: FILE }, { cookie: grace.cookie })];
    held.resolve();
    for (const { body } of await Promise.all(both)) expect(body.snapshot.rowCount).toBe(2);
    expect(google.asked).toHaveLength(1);

    const link = await viewer();
    for (let i = 0; i < 5; i++) await server.request(`${path}/bindings/status?view=1`, { headers: link });
    await server.waitForRefreshes();
    expect(google.asked).toHaveLength(1);
    server.advanceSeconds(3601);
    await Promise.all(Array.from({ length: 5 }, () => server.request(`${path}/bindings/status?view=1`, { headers: link })));
    await server.waitForRefreshes();
    expect(google.asked).toHaveLength(2);

    const statuses = [];
    for (let i = 0; i < 70; i++) statuses.push((await bind({ fileId: `${FILE}${i}` })).status);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(10);
    expect(google.asked.length).toBeLessThanOrEqual(62);
  });
});

describe("a sheet that stops being shared", () => {
  it("keeps its last data; editors learn why, a view link doesn't, and sharing it again fixes it", async () => {
    let shared = true;
    const google = fakeSheet(() => (shared ? csv(ROWS) : signIn()));
    const { bind, server, path, cookie, report, query, viewer } = await start(google.sheetFetch);
    await bind();
    shared = false;
    server.advanceSeconds(120);
    const refused = await server.request(`${path}/bindings/ds/refresh`, send("POST", { cookie }));
    expect([refused.status, await refused.json()]).toMatchObject([403, { reason: "not_shared" }]);
    expect((await report()).bindings.ds).toMatchObject({ public: true, failure: { kind: "temporary", reason: "not_shared" } });
    const link = await viewer();
    expect(await query(link)).toHaveLength(2);
    expect((await report(link)).bindings.ds.failure).toBeUndefined();
    shared = true;
    server.advanceSeconds(120);
    await server.request(`${path}/bindings/ds/refresh`, send("POST", { cookie }));
    expect((await report()).bindings.ds.failure).toBeUndefined();
  });
});

describe("a sheet in a workspace with a storage limit", () => {
  it("counts once across saves, unlinks, shared data and rejected refreshes, and keeps its last data when new data doesn't fit", async () => {
    let rows = ROWS;
    let storageBytes: number | null = null;
    let holdNext: { entered: () => void; wait: Promise<void>; release: () => void } | null = null;
    const google = fakeSheet(async () => {
      if (holdNext) {
        holdNext.entered();
        await holdNext.wait;
      }
      return csv(rows);
    });
    const limitsFor = async () => ({ maxReports: null, storageBytes, maxFileBytes: null });
    const { bind, server, path, cookie, report, query, viewer } = await start(google.sheetFetch, { extensions: { limitsFor } });
    const refresh = async (source = "ds") => {
      server.advanceSeconds(120);
      const res = await server.request(`${path}/bindings/${source}/refresh`, send("POST", { cookie }));
      return [res.status, await res.json()];
    };
    const used = async () => ((await (await server.request("/api/me", { headers: { cookie } })).json()) as { limits: { storageUsedBytes: number } }).limits.storageUsedBytes;
    const stored = async () => (await server.blobs.list()).length;
    await bind();
    const first = await used();
    expect(first).toBeGreaterThan(0);

    storageBytes = first;
    rows = `region,person,amount\n${Array.from({ length: 500 }, (_, i) => `R${i * 7919},P${i * 104729},${i}`).join("\n")}\n`;
    expect(await refresh()).toMatchObject([413, { reason: "storage_full" }]);
    expect([await used(), await stored()]).toEqual([first, 1]);
    expect((await report()).bindings.ds.failure).toMatchObject({ kind: "temporary", reason: "storage_full" });
    const link = await viewer();
    expect(await query(link)).toHaveLength(2);
    expect((await report(link)).bindings.ds.failure).toBeUndefined();

    // Same-size replacement goes in at the exact limit, even after saving the report or saving from a stale tab.
    const save = async (hash: string) => {
      const { report: document, rev } = (await report()) as { report: Report; rev: number };
      document.dataSources[0]!.snapshot = { hash, rowCount: 2, createdAt: new Date().toISOString() };
      return (await server.request(`${path}?baseRev=${rev}`, send("PUT", { cookie }, document))).status;
    };
    const before = (await report()).bindings.ds.snapshot.hash as string;
    expect(await save(before)).toBe(200);
    expect(await used()).toBe(first);
    rows = ROWS.replace("10", "11");
    expect(await refresh()).toMatchObject([200, {}]);
    expect(await used()).toBe(first);
    expect(await save(before)).toBe(200);
    expect(await used()).toBe(first);

    // Shrinking, and unlinking in one report, keeps the smaller current snapshot instead of resurrecting the larger old one.
    rows = "region\nEMEA\n";
    expect(await refresh()).toMatchObject([200, {}]);
    const smaller = await used();
    expect(smaller).toBeLessThan(first);
    storageBytes = smaller;
    expect((await server.request(`${path}/bindings/ds`, send("DELETE", { cookie }))).status).toBe(204);
    expect(await used()).toBe(smaller);

    // Re-linking and sharing identical data across two sheets counts once; diverging counts both and enforces the limit.
    expect((await bind()).body).toMatchObject({ refresh: { ok: true } });
    expect(await used()).toBe(smaller);
    const { report: doc, rev } = (await report()) as { report: Report; rev: number };
    const current = (await report()).bindings.ds.snapshot;
    doc.dataSources.push({ ...doc.dataSources[0]!, id: "ds2", name: "Second", snapshot: { ...doc.dataSources[0]!.snapshot!, hash: current.hash } });
    expect((await server.request(`${path}?baseRev=${rev}`, send("PUT", { cookie }, doc))).status).toBe(200);
    expect((await bind({ fileId: FILE }, { cookie }, "ds2")).body).toMatchObject({ refresh: { ok: true } });
    expect(await used()).toBe(smaller);
    rows = "region\nAPAC\n";
    expect(await refresh("ds2")).toMatchObject([413, { reason: "storage_full" }]);
    expect(await used()).toBe(smaller);

    // A refresh rejected mid-flight (binding deleted while fetching) leaves no uncounted blob or pending upload.
    storageBytes = 1_000_000;
    const blobsBefore = await stored();
    let release!: () => void;
    let entered!: () => void;
    const fetchEntered = new Promise<void>((r) => { entered = r; });
    holdNext = { entered, wait: new Promise<void>((r) => { release = r; }), release };
    rows = "region\nLATAM\n";
    const racing = refresh("ds2");
    await fetchEntered;
    await server.request(`${path}/bindings/ds2`, send("DELETE", { cookie }));
    holdNext.release();
    holdNext = null;
    expect(await racing).toMatchObject([409, { code: "binding_changed" }]);
    expect(await stored()).toBe(blobsBefore);
    expect(await server.database.db.selectFrom("pending_uploads").selectAll().execute()).toEqual([]);
  });
});

describe("a view link", () => {
  it("is never told which sheet the data comes from, and can't bind, refresh or download it", async () => {
    const google = fakeSheet(() => csv(ROWS));
    const { bind, server, path, viewer } = await start(google.sheetFetch);
    const { body } = await bind();
    const link = await viewer();
    for (const address of ["/api/share", path, `${path}/bindings/status`]) {
      const res = await server.request(address, { headers: link });
      expect(res.status, address).toBe(200);
      expect(await res.text(), address).not.toContain(FILE);
    }
    expect((await bind({ fileId: "1Another" }, link)).status).toBe(403);
    for (const [method, address] of [
      ["POST", `${path}/bindings/ds/refresh`],
      ["PATCH", `${path}/bindings/ds`],
      ["DELETE", `${path}/bindings/ds`],
      ["POST", `${path}/sources/ds/sample`],
      ["GET", `/api/blobs/${body.snapshot.hash}`],
      ["GET", `${path}/files/ds`],
    ] as const) {
      const res = await server.request(address, send(method, link, method === "GET" ? undefined : { freshnessSeconds: null, column: "person", fields: [] }));
      expect(res.status, `${method} ${address}`).toBeGreaterThanOrEqual(400);
      expect(await res.text()).not.toContain("Ada");
    }
    expect(google.asked).toHaveLength(1);
  });
});
