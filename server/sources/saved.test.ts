import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import type { DataSource, Report } from "../../src/document/types";
import type { SavedSourceView } from "../../src/persistence/savedSources";
import { DEFAULT_WORKSPACE_ID } from "../db/schema";
import { silentLogger } from "../log";
import { ORIGIN, startTestServer, type TestServer } from "../test/harness";
import { createLimits } from "../limits";
import { connectSource, dropEmptySaved, renameSaved, saveExistingSources } from "./saved";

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
  /** As if it read with their access, like a database or a private sheet. */
  const makePrivate = async (savedId: string, email: string) => {
    const owner = (await server.database.db.selectFrom("users").select("id").where("email", "=", email).executeTakeFirstOrThrow()).id;
    await server.database.db.updateTable("reports").set({ owner }).where("id", "=", savedId).execute();
  };
  return { server, send, upload, create, reportWithFile, regions, saved, makePrivate };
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
    const added = await send("POST", `/api/reports/${second.id}/data-sources`, { ids: [orders!.id] }, grace);
    expect((await send("PUT", `/api/reports/${second.id}?baseRev=1`, { ...second.report, dataSources: [added.body.sources[0].source] }, grace)).status).toBe(200);

    const link = (await send("POST", `/api/reports/${second.id}/links`, { label: "Client", role: "edit" }, grace)).body;
    const outsider = await server.signIn("bea@client.test");
    expect((await server.request("/api/share/join", { method: "POST", headers: { ...outsider, "x-querycast-share-token": link.token } })).status).toBe(200);
    expect((await upload(second.id, FEBRUARY, outsider, "&replaces=1")).status).toBe(403);
    expect((await send("GET", `/api/reports/${orders!.id}`, undefined, outsider)).status).toBe(404);
    expect((await send("GET", `/api/reports/${second.id}/data-sources`, undefined, outsider)).body).toEqual({ available: [], used: {} });

    expect((await upload(second.id, FEBRUARY, grace, "&replaces=1")).status).toBe(200);
    expect(await regions(first, ada)).toEqual(expect.arrayContaining(["East", "West"]));
    expect((await send("GET", `/api/reports/${first}`, undefined, ada)).body.report.dataSources[0].rowCount).toBe(3);

    // On its own page too, whether or not the editor goes on to save it.
    expect((await upload(orders!.id, JANUARY, ada, "&replaces=1")).last.done).toBe(true);
    expect((await send("GET", `/api/reports/${first}`, undefined, ada)).body.report.dataSources[0].rowCount).toBe(2);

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

  it("isn't replaced by someone removed from the workspace while their file was arriving", async () => {
    const { server, send, create, reportWithFile, regions, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    const db = server.database.db;
    const first = await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    const second = await create("Second", grace);
    await send("POST", `/api/reports/${second.id}/data-sources`, { ids: [orders!.id] }, grace);
    const { id: graceId } = await db.selectFrom("users").select("id").where("email", "=", "grace@example.com").executeTakeFirstOrThrow();
    const membership = await db.selectFrom("memberships").selectAll().where("user_id", "=", graceId).executeTakeFirstOrThrow();
    for (const to of [second.id, orders!.id]) {
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await db.deleteFrom("memberships").where("user_id", "=", graceId).execute();
          controller.enqueue(new TextEncoder().encode(FEBRUARY));
          controller.close();
        },
      }, { highWaterMark: 0 });
      const response = await server.request(`/api/reports/${to}/sources/orders/upload?name=orders.csv&replaces=1`, { method: "POST", body, headers: { origin: ORIGIN, "x-requested-with": "QueryCast", ...grace } });
      expect(response.status).toBe(200);
      expect(JSON.parse((await response.text()).trim().split("\n").at(-1)!).error).toBeTruthy();
      await db.insertInto("memberships").values(membership).execute();
    }
    expect(await regions(first, ada)).toEqual(expect.arrayContaining(["North", "South"]));
  });

  it("stays linked to a report when connecting it again comes to nothing", async () => {
    const { server, reportWithFile, saved, makePrivate } = await serve();
    const ada = await server.signIn("ada@example.com");
    const reportId = await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    const db = server.database.db;
    await makePrivate(orders!.id, "ada@example.com");
    await db.updateTable("saved_source_links").set({ linked_by: "someone-else" }).execute();
    const change = { workspaceId: DEFAULT_WORKSPACE_ID, reportId, dataSourceId: "orders", person: "someone-else", manage: true, fits: () => true };
    expect(await connectSource(db, change, async () => null)).toBeNull();
    expect(await db.selectFrom("saved_source_links").select("saved_id").execute()).toEqual([{ saved_id: orders!.id }]);
  });

  it("is cleared away when it stays empty, but not while its first data waits to be saved", async () => {
    const { server, send, upload } = await serve();
    const ada = await server.signIn("ada@example.com");
    const db = server.database.db;
    const { id } = (await send("POST", "/api/data-sources", undefined, ada)).body;
    const there = () => db.selectFrom("reports").select("id").where("id", "=", id).execute();
    server.advanceSeconds(8 * 86_400);
    const weekAgo = () => new Date(server.now().getTime() - 7 * 86_400_000);
    expect((await upload(id, JANUARY, ada)).last.done).toBe(true);
    await dropEmptySaved(db, weekAgo());
    expect(await there()).toHaveLength(1);
    server.advanceSeconds(8 * 86_400);
    await dropEmptySaved(db, weekAgo());
    expect(await there()).toEqual([]);
  });

  it("leaves what a guest adds to a report in that report, also once their link is gone", async () => {
    const { server, send, upload, create, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const { id, report } = await create("Shared", ada);
    const link = (await send("POST", `/api/reports/${id}/links`, { label: "Client", role: "edit" }, ada)).body;
    const guest = await server.signIn("bea@client.test");
    await server.request("/api/share/join", { method: "POST", headers: { ...guest, "x-querycast-share-token": link.token } });
    const { fields, snapshot } = (await upload(id, JANUARY, guest)).last;
    const orders: DataSource = { id: "orders", name: "Theirs", kind: "csv", fileName: "orders.csv", fields, snapshot };
    expect((await send("PUT", `/api/reports/${id}?baseRev=1`, { ...report, dataSources: [orders] }, guest)).status).toBe(200);
    expect((await send("DELETE", `/api/reports/${id}/links/${link.id}`, undefined, ada)).status).toBe(204);
    expect((await send("PUT", `/api/reports/${id}?baseRev=2`, { ...report, dataSources: [orders] }, ada)).status).toBe(200);
    expect(await saved(ada)).toEqual([]);
  });

  it("opens nothing to someone who only knows its fingerprint, and takes back a file they can show they have", async () => {
    const { server, send, create, reportWithFile, regions, saved, makePrivate } = await serve();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    const db = server.database.db;
    const { sha256 } = await db.selectFrom("report_files").select("sha256").where("report_id", "=", orders!.id).executeTakeFirstOrThrow();
    const source = (await send("GET", `/api/reports/${orders!.id}`, undefined, ada)).body.report.dataSources[0] as DataSource;
    await makePrivate(orders!.id, "ada@example.com");

    const fetchBytes = (headers: Headers) => send("GET", `/api/blobs/${sha256}`, undefined, headers);
    const theirs = await create("Second", grace);
    const register = (proof?: string) => send("PUT", `/api/reports/${theirs.id}/files/orders`, { sha256, name: "orders.csv", type: "text/csv", proof }, grace);
    expect((await fetchBytes(ada)).status).toBe(200);
    expect((await fetchBytes(grace)).status).toBe(404);
    expect(await register()).toMatchObject({ status: 409, body: { code: "prove" } });
    expect((await register(sha256)).status).toBe(409);
    const named = (await send("POST", "/api/reports", { ...createEmptyReport("Third"), dataSources: [source] }, grace)).body;
    expect(await regions(named.id, grace)).toBeUndefined();

    expect((await send("DELETE", `/api/data-sources/${orders!.id}`, undefined, ada)).status).toBe(204);
    expect((await fetchBytes(ada)).status).toBe(404);
    // gc forgets a file before its bytes are certain to be gone.
    const row = await db.selectFrom("blobs").selectAll().where("sha256", "=", sha256).executeTakeFirstOrThrow();
    await db.deleteFrom("blobs").where("sha256", "=", sha256).execute();
    expect((await fetchBytes(grace)).status).toBe(404);
    await db.insertInto("blobs").values(row).execute();
    const bytes = await new Response(await server.blobs.stream({ workspaceId: DEFAULT_WORKSPACE_ID, sha256 })).bytes();
    expect((await register(createHash("sha256").update(theirs.id).update(bytes).digest("hex"))).status).toBe(204);
  });

  it("copies with a report only what the report still has, and no copy keeps deleted data", async () => {
    const { server, send, upload, reportWithFile, regions, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const id = await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    const duplicate = async (): Promise<string> => (await send("POST", `/api/reports/${id}/duplicate`, undefined, ada)).body.id;
    const copy = await duplicate();
    expect(await regions(copy, ada)).toEqual(expect.arrayContaining(["North", "South"]));

    const { report, rev } = (await send("GET", `/api/reports/${id}`, undefined, ada)).body;
    expect((await send("PUT", `/api/reports/${id}?baseRev=${rev}`, { ...report, dataSources: [] }, ada)).status).toBe(200);
    expect(await regions(await duplicate(), ada)).toBeUndefined();
    expect(await createLimits(server.database.db, { maxSnapshotMb: 500 }).bytesToCopy(DEFAULT_WORKSPACE_ID, id, "elsewhere")).toBe(0);

    await send("DELETE", `/api/data-sources/${orders!.id}`, undefined, ada);
    expect((await upload(copy, FEBRUARY, ada)).last.done).toBe(true);
    expect(await regions(copy, ada)).toEqual(expect.arrayContaining(["East", "West"]));
  });

  it("gives a copy of a report made by someone it isn't shared with no data of it", async () => {
    const { server, send, reportWithFile, regions, saved, makePrivate } = await serve();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    const id = await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    await makePrivate(orders!.id, "ada@example.com");
    const { hash } = ((await send("GET", `/api/reports/${id}`, undefined, grace)).body.report as Report).dataSources[0]!.snapshot!;

    const copy = (await send("POST", `/api/reports/${id}/duplicate`, undefined, grace)).body.id as string;
    expect((await send("GET", `/api/reports/${copy}`, undefined, grace)).body.report.dataSources[0].snapshot).toBeUndefined();
    expect(await regions(copy, grace)).toBeUndefined();
    expect(await regions(id, grace)).toEqual(expect.arrayContaining(["North", "South"]));
    expect((await send("GET", `/api/blobs/${hash}`, undefined, grace)).status).toBe(404);
  });

  it("is what an export of a report reads again: the same one while it is there, and saved anew once it was deleted", async () => {
    const { server, send, reportWithFile, regions, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const id = await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    const exported = (await send("GET", `/api/reports/${id}`, undefined, ada)).body.report as Report;
    const { hash } = exported.dataSources[0]!.snapshot!;
    const bytes = await new Response(await server.blobs.stream({ workspaceId: DEFAULT_WORKSPACE_ID, sha256: hash })).bytes();
    const reimport = async (copyId: string) => {
      expect((await send("POST", "/api/reports", { ...exported, id: copyId }, ada)).status).toBe(201);
      const proof = createHash("sha256").update(copyId).update(bytes).digest("hex");
      const registered = await send("PUT", `/api/reports/${copyId}/files/orders`, { sha256: hash, name: "orders.parquet", type: "application/vnd.apache.parquet", proof }, ada);
      expect(registered.status).toBe(204);
    };
    await reimport("before");
    expect(await saved(ada)).toMatchObject([{ id: orders!.id, reports: expect.arrayContaining([expect.objectContaining({ id: "before" })]) }]);

    await send("DELETE", `/api/data-sources/${orders!.id}`, undefined, ada);
    expect(await regions("before", ada)).toBeUndefined();
    await reimport("after");
    expect(await regions("after", ada)).toEqual(expect.arrayContaining(["North", "South"]));
    expect(await saved(ada)).toMatchObject([{ name: "Orders", reports: [{ id: "after" }] }]);
  });

  it("is added to a report with the others asked for, or none is", async () => {
    const { server, send, create, reportWithFile, saved, makePrivate } = await serve();
    const ada = await server.signIn("ada@example.com");
    await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    await makePrivate(orders!.id, "ada@example.com");
    await reportWithFile("Second", ada);
    const sameSource = (await saved(ada)).find((source) => source.id !== orders!.id)!;
    const { id } = await create("Third", ada);
    for (const other of ["gone", sameSource.id]) {
      expect((await send("POST", `/api/reports/${id}/data-sources`, { ids: [orders!.id, other] }, ada)).status).toBe(409);
    }
    expect((await send("GET", `/api/reports/${id}/data-sources`, undefined, ada)).body.used).toEqual({});
  });

  it("stays in its owner's reports when they stop sharing it, whoever added it again meanwhile, and its name is taken for everyone while shared", async () => {
    const { server, send, reportWithFile, regions, saved, makePrivate } = await serve();
    const ada = await server.signIn("ada@example.com");
    const grace = await server.signIn("grace@example.com");
    const id = await reportWithFile("First", ada);
    const [orders] = await saved(ada);
    await makePrivate(orders!.id, "ada@example.com");
    expect(await saved(grace)).toEqual([]);

    const theirs = await reportWithFile("Second", grace);
    expect(await saved(grace)).toMatchObject([{ name: "Orders (2)" }]);

    const share = (shared: boolean) => send("PATCH", `/api/data-sources/${orders!.id}`, { shared }, ada);
    expect((await share(true)).status).toBe(204);
    expect((await send("POST", `/api/reports/${id}/data-sources`, { ids: [orders!.id] }, grace)).status).toBe(200);
    expect((await send("POST", `/api/reports/${theirs}/data-sources`, { ids: [orders!.id] }, grace)).status).toBe(409);
    expect((await share(false)).status).toBe(204);
    // Grace's rename passed its first check while it was still shared.
    const graceId = (await server.database.db.selectFrom("users").select("id").where("email", "=", "grace@example.com").executeTakeFirstOrThrow()).id;
    await expect(renameSaved(server.database.db, DEFAULT_WORKSPACE_ID, orders!.id, graceId, "Mine now", new Date())).rejects.toThrow("isn't shared with you");
    expect(await regions(id, ada)).toEqual(expect.arrayContaining(["North", "South"]));
  });

  it("moves across what reports made before held, once, with the data their versions show, and copies of a report share one", async () => {
    const { server, send, upload, reportWithFile, regions, saved } = await serve();
    const ada = await server.signIn("ada@example.com");
    const ids = [await reportWithFile("Original", ada), await reportWithFile("Copy", ada)];
    const db = server.database.db;
    const before = await db.selectFrom("reports").select("json").where("id", "=", ids[0]!).executeTakeFirstOrThrow();
    const january = (JSON.parse(before.json) as Report).dataSources[0]!.snapshot!.hash;
    const february = (await upload(ids[0]!, FEBRUARY, ada)).last.snapshot.hash as string;
    const file = await db.selectFrom("report_files").selectAll().where("sha256", "=", february).executeTakeFirstOrThrow();
    await db.deleteFrom("saved_source_links").execute();
    await db.deleteFrom("reports").where("kind", "=", "data").execute();
    for (const report_id of ids) {
      const { json } = await db.selectFrom("reports").select("json").where("id", "=", report_id).executeTakeFirstOrThrow();
      await db.updateTable("reports").set({ json: json.replaceAll(january, february) }).where("id", "=", report_id).execute();
      await db.insertInto("report_files").values({ ...file, report_id }).execute();
      await db.insertInto("report_versions").values({ id: `${report_id}-v1`, workspace_id: DEFAULT_WORKSPACE_ID, report_id, rev: 1, kind: "edit", created_at: "2026-01-01T00:00:00.000Z", json }).execute();
      await db.insertInto("blob_refs").values({ workspace_id: DEFAULT_WORKSPACE_ID, owner_kind: "version", owner_id: `${report_id}-v1`, sha256: january }).execute();
      await db.insertInto("report_blobs").values([january, february].map((sha256) => ({ workspace_id: DEFAULT_WORKSPACE_ID, report_id, sha256 }))).execute();
    }

    for (let run = 0; run < 2; run++) await saveExistingSources(db, silentLogger, new AbortController().signal);
    const [orders, ...others] = await saved(ada);
    expect(others).toEqual([]);
    expect(orders).toMatchObject({ name: "Orders", rowCount: 2, reports: expect.arrayContaining(ids.map((id) => expect.objectContaining({ id }))) });
    const versionRegions = async (id: string) => (await send("POST", `/api/reports/${id}/sources/orders/sample`, { column: "region", snapshot: january, versionId: `${id}-v1` }, ada)).body.values;
    for (const id of ids) {
      expect(await regions(id, ada)).toEqual(expect.arrayContaining(["East", "West"]));
      expect(await versionRegions(id)).toEqual(expect.arrayContaining(["North", "South"]));
    }

    await send("DELETE", `/api/data-sources/${orders!.id}`, undefined, ada);
    expect((await send("GET", `/api/blobs/${january}?report=${ids[0]}`, undefined, ada)).status).toBe(404);
    expect((await send("GET", `/api/blobs/${january}`, undefined, ada)).status).toBe(404);
  });
});
