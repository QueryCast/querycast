import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import type { DataSource, Report } from "../../src/document/types";
import type { SavedSourceView } from "../../src/persistence/savedSources";
import { silentLogger } from "../log";
import { ORIGIN, startTestServer, type TestServer } from "../test/harness";
import { saveExistingSources } from "./saved";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

type Headers = Record<string, string>;
const JANUARY = "region,amount\nNorth,10\nSouth,20\n";
const FEBRUARY = "region,amount\nEast,30\nWest,40\nEast,50\n";

async function serve() {
  const server = await startTestServer({ settings: { auth: "accounts", allowedDomains: ["example.com"], workspaces: "shared" } });
  open.push(server);
  const page = (headers: Headers): Headers => ({ "content-type": "application/json", origin: ORIGIN, "x-requested-with": "QueryCast", ...headers });
  const send = async (method: string, path: string, body: unknown, headers: Headers) => {
    const response = await server.request(path, { method, headers: page(headers), ...(body !== undefined && { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const upload = async (reportId: string, csv: string, headers: Headers, query = "", sourceId = "orders") => {
    const response = await server.request(`/api/reports/${reportId}/sources/${sourceId}/upload?name=orders.csv${query}`, { method: "POST", body: csv, headers: page(headers) });
    return { status: response.status, last: JSON.parse((await response.text()).trim().split("\n").at(-1)!) };
  };
  const create = async (name: string, headers: Headers): Promise<{ id: string; report: Report }> => (await send("POST", "/api/reports", createEmptyReport(name), headers)).body;
  const reportWithFile = async (name: string, headers: Headers) => {
    const { id, report } = await create(name, headers);
    const { fields, snapshot } = (await upload(id, JANUARY, headers)).last;
    const orders: DataSource = { id: "orders", name: "Orders", kind: "csv", fileName: "orders.csv", rowCount: snapshot.rowCount, fields, snapshot };
    expect((await send("PUT", `/api/reports/${id}?baseRev=1`, { ...report, dataSources: [orders] }, headers)).status).toBe(200);
    return id;
  };
  const regions = async (reportId: string, headers: Headers) => (await send("POST", `/api/reports/${reportId}/sources/orders/sample`, { column: "region" }, headers)).body.values as string[] | undefined;
  const saved = async (headers: Headers): Promise<SavedSourceView[]> => (await send("GET", "/api/data-sources", undefined, headers)).body.dataSources;
  return { server, send, upload, create, reportWithFile, regions, saved };
}

describe("saved sources", () => {
  it("keeps one file for every report: a new one reaches them all, only members replace it, and deleting it leaves the reports", async () => {
    const { server, send, upload, create, reportWithFile, regions, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    const first = await reportWithFile("First", ada);
    const [orders] = await saved(grace);
    expect(orders).toMatchObject({ name: "Orders", rowCount: 2, access: "everyone", reports: [{ id: first, name: "First" }] });

    const second = await create("Second", grace);
    const added = await send("POST", `/api/reports/${second.id}/data-sources`, { id: orders!.id }, grace);
    expect((await send("PUT", `/api/reports/${second.id}?baseRev=1`, { ...second.report, dataSources: [added.body.source] }, grace)).status).toBe(200);

    const link = (await send("POST", `/api/reports/${second.id}/links`, { label: "Client", role: "edit" }, grace)).body;
    const outsider = await server.signIn("bea@client.test");
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...outsider, "x-querycast-share-token": link.token } })).status).toBe(200);
    expect((await upload(second.id, FEBRUARY, outsider, "&replaces=1")).status).toBe(403);
    expect((await send("GET", `/api/reports/${orders!.id}`, undefined, outsider)).status).toBe(404);
    expect((await send("GET", `/api/reports/${second.id}/data-sources`, undefined, outsider)).body).toEqual({ available: [], used: {} });

    expect((await upload(second.id, FEBRUARY, grace, "&replaces=1")).status).toBe(200);
    expect(await regions(first, ada)).toEqual(expect.arrayContaining(["East", "West"]));
    expect((await send("GET", `/api/reports/${first}`, undefined, ada)).body.report.dataSources[0].rowCount).toBe(3);

    expect((await send("DELETE", `/api/data-sources/${orders!.id}`, undefined, ada)).status).toBe(204);
    for (const id of [first, second.id]) {
      const { report } = (await send("GET", `/api/reports/${id}`, undefined, ada)).body as { report: Report };
      expect(report.dataSources).toMatchObject([{ id: "orders", name: "Orders" }]);
      expect(report.dataSources[0]!.snapshot).toBeUndefined();
      expect(await regions(id, ada)).toBeUndefined();
    }
  });

  it("gives a deleted source data again only once new data is stored, and never another source's", async () => {
    const { server, send, upload, reportWithFile, regions, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const id = await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    expect((await upload(orders!.id, FEBRUARY, ada, "", "other")).status).toBe(403);

    await send("DELETE", `/api/data-sources/${orders!.id}`, undefined, ada);
    expect((await upload(id, "not gzip", ada, "&gzip=1")).last.error).toBeTruthy();
    expect(await regions(id, ada)).toBeUndefined();
    expect((await upload(id, FEBRUARY, ada)).last.done).toBe(true);
    expect(await regions(id, ada)).toEqual(expect.arrayContaining(["East", "West"]));
  });

  it("leaves what a guest adds to a report in that report", async () => {
    const { server, send, upload, create, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const { id, report } = await create("Shared", ada);
    const link = (await send("POST", `/api/reports/${id}/links`, { label: "Client", role: "edit" }, ada)).body;
    const guest = await server.signIn("bea@client.test");
    await server.request("/api/share/join", { method: "POST", headers: { ...guest, "x-querycast-share-token": link.token } });
    const { fields, snapshot } = (await upload(id, JANUARY, guest)).last;
    const orders: DataSource = { id: "orders", name: "Theirs", kind: "csv", fileName: "orders.csv", fields, snapshot };
    expect((await send("PUT", `/api/reports/${id}?baseRev=1`, { ...report, dataSources: [orders] }, guest)).status).toBe(200);
    expect((await send("PUT", `/api/reports/${id}?baseRev=2`, { ...report, dataSources: [orders] }, ada)).status).toBe(200);
    expect(await saved(ada)).toEqual([]);
  });

  it("stays in its owner's reports when they stop sharing it, whoever added it again meanwhile, and its name is taken for everyone while shared", async () => {
    const { server, send, reportWithFile, regions, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    const id = await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    const db = server.database.db;
    const owner = (await db.selectFrom("users").select("id").where("email", "=", "ada@example.com").executeTakeFirstOrThrow()).id;
    await db.updateTable("reports").set({ owner }).where("id", "=", orders!.id).execute();
    expect(await saved(grace)).toEqual([]);

    const theirs = await reportWithFile("Second", grace);
    expect(await saved(grace)).toMatchObject([{ name: "Orders (2)" }]);

    const share = (shared: boolean) => send("PATCH", `/api/data-sources/${orders!.id}`, { shared }, ada);
    expect((await share(true)).status).toBe(204);
    expect((await send("POST", `/api/reports/${id}/data-sources`, { id: orders!.id }, grace)).status).toBe(200);
    expect((await send("POST", `/api/reports/${theirs}/data-sources`, { id: orders!.id }, grace)).status).toBe(409);
    expect((await share(false)).status).toBe(204);
    expect(await regions(id, ada)).toEqual(expect.arrayContaining(["North", "South"]));
  });

  it("moves across what reports made before held, once, and copies of a report share one", async () => {
    const { server, reportWithFile, regions, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const ids = [await reportWithFile("Original", ada), await reportWithFile("Copy", ada)];
    const db = server.database.db;
    const files = await db.selectFrom("report_files").selectAll().execute();
    await db.deleteFrom("saved_source_links").execute();
    await db.deleteFrom("reports").where("kind", "=", "data").execute();
    await db.deleteFrom("report_files").execute();
    await db.insertInto("report_files").values(ids.map((report_id) => ({ ...files[0]!, report_id }))).execute();

    for (let run = 0; run < 2; run++) await saveExistingSources(db, silentLogger, new AbortController().signal);
    expect(await saved(ada)).toMatchObject([{ name: "Orders", rowCount: 2, reports: expect.arrayContaining(ids.map((id) => expect.objectContaining({ id }))) }]);
    for (const id of ids) expect(await regions(id, ada)).toEqual(expect.arrayContaining(["North", "South"]));
  });
});
