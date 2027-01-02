/**
 * The app runs under a stand-in policy and every report, file and blob route must answer as it says, so a route that
 * skips the authorisation function fails here.
 */

import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../src/document/factory";
import { serializeReport } from "../src/document/serialize";
import type { Access, Resource } from "./access";
import { createReportStore } from "./reports/store";
import { startTestServer, type TestServer, type TestServerOptions } from "./test/harness";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});
const start = async (options?: TestServerOptions) => {
  const server = await startTestServer(options);
  open.push(server);
  return server;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const jsonInit = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const FULL: Access = { role: "edit", manage: true };
const EDIT: Access = { role: "edit", manage: false };
const VIEW: Access = { role: "view", manage: false };
const NONE: Access = { role: "none", manage: false };

/** A server whose policy is whatever `policy.access` says, for every principal and resource. Starts out allowing everything. */
async function startWithPolicy() {
  const policy = { access: FULL, asked: [] as Resource[] };
  const server = await start({
    authorise: async (_principal, resource) => {
      policy.asked.push(resource);
      return policy.access;
    },
  });
  const created = await server.reports.create({ ...createEmptyReport(), name: "Sales" });
  // Two saves: the first writes a version, the second does not, so closing the editor would write one.
  for (const rev of [1, 2]) {
    const saved = await server.reports.save(created.id, created.report, rev);
    if (!saved.ok) throw new Error("save failed");
  }
  await server.files.put(created.id, "ds_1", new File(["a,b\n1,2\n"], "data.csv", { type: "text/csv" }));
  const file = (await (await server.request(`/api/reports/${created.id}/files/ds_1`)).json()) as { sha256: string };
  return { server, policy, report: created, fileSha: file.sha256 };
}

type Setup = Awaited<ReturnType<typeof startWithPolicy>>;

const firstVersionId = async (s: Setup) =>
  (await s.server.database.db.selectFrom("report_versions").select("id").where("report_id", "=", s.report.id).executeTakeFirstOrThrow()).id;

/** Made with full access; the policy under test then answers for it. */
const savedId = async (s: Setup) => {
  const access = s.policy.access;
  s.policy.access = FULL;
  const made = (await (await s.server.request("/api/data-sources", { method: "POST", headers: OWN_PAGE })).json()) as { id: string };
  s.policy.access = access;
  s.policy.asked.length = 0;
  return made.id;
};

/** Every report, file and blob route, with what it answers under each policy. `effect` checks (with full access) what stuck. */
type RouteCase = {
  call: (s: Setup) => Promise<Response>;
  none: number;
  view: number;
  /** Edit access without management. */
  edit: number;
};

const uploadBytes = new TextEncoder().encode("x,y\n3,4\n");

const OWN_PAGE = { origin: "http://querycast.test", "x-requested-with": "QueryCast" };

const ROUTES: Record<string, RouteCase> = {
  "GET /api/reports": { call: (s) => s.server.request("/api/reports"), none: 403, view: 200, edit: 200 },
  "POST /api/reports": {
    call: (s) => s.server.request("/api/reports", { method: "POST", body: serializeReport(createEmptyReport("New")) }),
    none: 403,
    view: 403,
    edit: 201,
  },
  "GET /api/reports/:id": { call: (s) => s.server.request(`/api/reports/${s.report.id}`), none: 404, view: 200, edit: 200 },
  "PUT /api/reports/:id": {
    // The setup saved twice: the report is at rev 3. The save keeps the name: renaming in a save needs management.
    call: (s) =>
      s.server.request(`/api/reports/${s.report.id}?baseRev=3`, {
        method: "PUT",
        body: serializeReport({ ...s.report.report, pages: s.report.report.pages.map((page) => ({ ...page, name: "Changed" })) }),
      }),
    none: 404,
    view: 403,
    edit: 200,
  },
  "GET /api/reports/:id/versions": { call: (s) => s.server.request(`/api/reports/${s.report.id}/versions`), none: 404, view: 403, edit: 200 },
  "GET /api/reports/:id/versions/:versionId": {
    call: async (s) => s.server.request(`/api/reports/${s.report.id}/versions/${await firstVersionId(s)}`),
    none: 404,
    view: 403,
    edit: 200,
  },
  "POST /api/reports/:id/versions/:versionId/restore": {
    call: async (s) => s.server.request(`/api/reports/${s.report.id}/versions/${await firstVersionId(s)}/restore?baseRev=3`, { method: "POST" }),
    none: 404,
    view: 403,
    edit: 200,
  },
  "POST /api/reports/:id/close": { call: (s) => s.server.request(`/api/reports/${s.report.id}/close`, { method: "POST" }), none: 204, view: 204, edit: 204 },
  "PATCH /api/reports/:id": { call: (s) => s.server.request(`/api/reports/${s.report.id}`, jsonInit("PATCH", { name: "Renamed" })), none: 404, view: 403, edit: 403 },
  "POST /api/reports/:id/duplicate": { call: (s) => s.server.request(`/api/reports/${s.report.id}/duplicate`, { method: "POST" }), none: 404, view: 403, edit: 403 },
  // Reading the report is enough; the copy goes into the caller's own workspace, which needs edit.
  "POST /api/reports/:id/copy": { call: (s) => s.server.request(`/api/reports/${s.report.id}/copy`, { method: "POST" }), none: 404, view: 403, edit: 201 },
  "DELETE /api/reports/:id": { call: (s) => s.server.request(`/api/reports/${s.report.id}`, { method: "DELETE" }), none: 204, view: 403, edit: 403 },
  "POST /api/reports/:reportId/live/query": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/live/query`, { method: "POST", body: "not a query", headers: OWN_PAGE }),
    none: 404,
    view: 400,
    edit: 400,
  },
  "POST /api/reports/:reportId/live/batch": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/live/batch`, { method: "POST", body: "not a batch", headers: OWN_PAGE }),
    none: 404,
    view: 400,
    edit: 400,
  },
  // "edit" is past the guard: this report has no such source.
  ...Object.fromEntries(
    ["profile", "cardinalities", "sample", "fields"].map((what) => [
      `POST /api/reports/:reportId/sources/:dataSourceId/${what}`,
      { call: (s: Setup) => s.server.request(`/api/reports/${s.report.id}/sources/none/${what}`, { method: "POST", body: "{}", headers: OWN_PAGE }), none: 404, view: 403, edit: 404 },
    ]),
  ),
  "POST /api/reports/:reportId/sources/:dataSourceId/upload": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/sources/new/upload?name=a.csv`, { method: "POST", body: "a\n1\n", headers: OWN_PAGE }),
    none: 404,
    view: 403,
    edit: 200,
  },
  "GET /api/reports/:id/bindings/status": { call: (s) => s.server.request(`/api/reports/${s.report.id}/bindings/status`), none: 404, view: 200, edit: 200 },
  "PUT /api/reports/:id/bindings/:dataSourceId": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/bindings/ds_1`, { method: "PUT", body: JSON.stringify({ public: true, fileId: "1AbcFile" }), headers: OWN_PAGE }),
    none: 404,
    view: 403,
    edit: 200,
  },
  // "edit" is past the guard, except to delete: this report has no such binding.
  ...Object.fromEntries(
    ([["PATCH", "", 404], ["DELETE", "", 204], ["POST", "/refresh", 404]] as const).map(([method, path, edit]) => [
      `${method} /api/reports/:id/bindings/:dataSourceId${path}`,
      {
        call: (s: Setup) => s.server.request(`/api/reports/${s.report.id}/bindings/none${path}`, { method, body: JSON.stringify({ freshnessSeconds: null }), headers: OWN_PAGE }),
        none: 404,
        view: 403,
        edit,
      },
    ]),
  ),
  "GET /api/reports/:reportId/live/jobs/:jobId": { call: (s) => s.server.request(`/api/reports/${s.report.id}/live/jobs/none`), none: 404, view: 404, edit: 404 },
  "DELETE /api/reports/:reportId/live/jobs/:jobId": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/live/jobs/none`, { method: "DELETE", headers: OWN_PAGE }),
    none: 404,
    view: 204,
    edit: 204,
  },
  "GET /api/reports/:id/files": { call: (s) => s.server.request(`/api/reports/${s.report.id}/files`), none: 200, view: 200, edit: 200 },
  "PUT /api/reports/:id/files/:fileId": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/files/ds_2`, jsonInit("PUT", { sha256: s.fileSha, name: "copy.csv", type: "text/csv" })),
    none: 404,
    view: 403,
    edit: 204,
  },
  "GET /api/reports/:id/files/:fileId": { call: (s) => s.server.request(`/api/reports/${s.report.id}/files/ds_1`), none: 404, view: 200, edit: 200 },
  "DELETE /api/reports/:id/files/:fileId": { call: (s) => s.server.request(`/api/reports/${s.report.id}/files/ds_1`, { method: "DELETE" }), none: 204, view: 403, edit: 204 },
  "GET /api/reports/:id/sync": { call: (s) => s.server.request(`/api/reports/${s.report.id}/sync`), none: 404, view: 403, edit: 200 },
  // "edit" is past the guard: there is no such change.
  "GET /api/reports/:id/ai-changes/:changeId": { call: (s) => s.server.request(`/api/reports/${s.report.id}/ai-changes/none`), none: 404, view: 403, edit: 404 },
  "DELETE /api/reports/:id/ai-changes/:changeId": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/ai-changes/none`, { method: "DELETE" }),
    none: 404,
    view: 403,
    edit: 204,
  },
  "GET /api/reports/:reportId/data-sources": { call: (s) => s.server.request(`/api/reports/${s.report.id}/data-sources`), none: 404, view: 403, edit: 200 },
  "POST /api/reports/:reportId/data-sources": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/data-sources`, { method: "POST", body: JSON.stringify({ ids: ["none"] }), headers: OWN_PAGE }),
    none: 404,
    view: 403,
    edit: 403,
  },
  "GET /api/data-sources": { call: (s) => s.server.request("/api/data-sources"), none: 403, view: 403, edit: 200 },
  "POST /api/data-sources": { call: (s) => s.server.request("/api/data-sources", { method: "POST", headers: OWN_PAGE }), none: 403, view: 403, edit: 201 },
  "PATCH /api/data-sources/:id": {
    call: async (s) => s.server.request(`/api/data-sources/${await savedId(s)}`, { method: "PATCH", body: JSON.stringify({ name: "Renamed" }), headers: OWN_PAGE }),
    none: 404,
    view: 404,
    edit: 204,
  },
  "DELETE /api/data-sources/:id": {
    call: async (s) => s.server.request(`/api/data-sources/${await savedId(s)}`, { method: "DELETE", headers: OWN_PAGE }),
    none: 404,
    view: 404,
    edit: 204,
  },
  "GET /api/reports/:id/links": { call: (s) => s.server.request(`/api/reports/${s.report.id}/links`), none: 404, view: 403, edit: 403 },
  "POST /api/reports/:id/links": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/links`, jsonInit("POST", { label: "Board", role: "view" })),
    none: 404,
    view: 403,
    edit: 403,
  },
  "POST /api/reports/:id/links/:linkId/reset": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/links/link_1/reset`, { method: "POST" }),
    none: 404,
    view: 403,
    edit: 403,
  },
  "PATCH /api/reports/:id/links/:linkId": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/links/link_1`, jsonInit("PATCH", { embed: false })),
    none: 404,
    view: 403,
    edit: 403,
  },
  "DELETE /api/reports/:id/links/:linkId": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/links/link_1`, { method: "DELETE" }),
    none: 204,
    view: 403,
    edit: 403,
  },
  "DELETE /api/reports/:id/grants/:userId": {
    call: (s) => s.server.request(`/api/reports/${s.report.id}/grants/user_1`, { method: "DELETE" }),
    none: 204,
    view: 403,
    edit: 403,
  },
  "POST /api/blobs/uploads": {
    call: (s) => s.server.request("/api/blobs/uploads", jsonInit("POST", { sha256: sha256(uploadBytes), size: uploadBytes.byteLength })),
    none: 403,
    view: 403,
    edit: 200,
  },
  "GET /api/blobs/:sha256": { call: (s) => s.server.request(`/api/blobs/${s.fileSha}`), none: 404, view: 200, edit: 200 },
};

/** What a caller with full access sees afterwards: the report, its name and files, and how many reports and versions exist. */
async function stateOf(s: Setup) {
  const access = s.policy.access;
  s.policy.access = FULL;
  try {
    const list = await s.server.reports.list();
    const versions = await s.server.database.db.selectFrom("report_versions").select("id").execute();
    return { reports: list.map((r) => r.name).sort(), files: (await s.server.files.list(s.report.id)).sort(), versions: versions.length };
  } finally {
    s.policy.access = access;
  }
}

describe("every report, file and blob route asks the authorisation function", () => {
  it("lists exactly the routes this suite covers (a new route must be added here)", async () => {
    const { server } = await startWithPolicy();
    const routes = server.routes
      .filter((r) => r.method !== "ALL" && (r.path === "/api/reports" || r.path.startsWith("/api/reports/") || r.path.startsWith("/api/data-sources") || r.path.startsWith("/api/blobs")))
      .map((r) => `${r.method} ${r.path}`);
    expect([...new Set(routes)].sort()).toEqual(Object.keys(ROUTES).sort());
  });

  for (const [name, route] of Object.entries(ROUTES)) {
    it(`${name}: no access answers ${route.none} and changes nothing`, async () => {
      const setup = await startWithPolicy();
      const before = await stateOf(setup);
      setup.policy.access = NONE;
      setup.policy.asked.length = 0;
      expect((await route.call(setup)).status).toBe(route.none);
      expect(setup.policy.asked.length).toBeGreaterThan(0);
      expect(await stateOf(setup)).toEqual(before);
    });

    it(`${name}: view access answers ${route.view}${route.view >= 400 ? " and changes nothing" : ""}`, async () => {
      const setup = await startWithPolicy();
      const before = await stateOf(setup);
      setup.policy.access = VIEW;
      expect((await route.call(setup)).status).toBe(route.view);
      // Reading changes nothing either; a viewer closing the editor writes no version.
      expect(await stateOf(setup)).toEqual(before);
    });

    it(`${name}: edit access without management answers ${route.edit}`, async () => {
      const setup = await startWithPolicy();
      const before = await stateOf(setup);
      setup.policy.access = EDIT;
      expect((await route.call(setup)).status).toBe(route.edit);
      if (route.edit !== 403) return;
      expect(await stateOf(setup)).toEqual(before);
    });
  }

  it("does not reveal a report the principal cannot access: the same answer as a report that does not exist", async () => {
    const setup = await startWithPolicy();
    setup.policy.access = NONE;
    const hidden = await setup.server.request(`/api/reports/${setup.report.id}`);
    const missing = await setup.server.request("/api/reports/does-not-exist");
    expect([hidden.status, await hidden.json()]).toEqual([missing.status, await missing.json()]);
  });
});

describe("the authorisation function with no sign-in and with accounts", () => {
  const OTHER_WORKSPACE = "00000000-0000-7000-8000-0000000000ff";

  /** A report (with a file) stored in a workspace that is not the default one, as another tenant's would be. */
  async function seedOtherWorkspace(server: TestServer) {
    const db = server.database.db;
    await db.insertInto("workspaces").values({ id: OTHER_WORKSPACE, name: "Other", created_at: new Date().toISOString() }).execute();
    const bytes = new TextEncoder().encode("secret,data\n1,2\n");
    const key = { workspaceId: OTHER_WORKSPACE, sha256: sha256(bytes) };
    const upload = await server.blobs.signUpload(key, { size: bytes.byteLength });
    expect((await server.fetch(`http://querycast.test${upload.url}`, { method: upload.method, headers: upload.headers, body: bytes as BodyInit })).ok).toBe(true);
    const store = createReportStore(db, { blobs: server.blobs, workspaceId: OTHER_WORKSPACE });
    const report = await store.create({ ...createEmptyReport(), name: "Theirs" });
    expect(await store.putFile(report.id, "ds_1", { name: "secret.csv", type: "text/csv", sha256: key.sha256 })).toBe("ok");
    return { report, store, sha256: key.sha256 };
  }

  async function expectNoAccess(server: TestServer, other: Awaited<ReturnType<typeof seedOtherWorkspace>>, headers: Record<string, string> = {}) {
    const id = other.report.id;
    const req = (path: string, init: RequestInit = {}) => server.request(path, { ...init, headers: { ...headers, ...(init.headers as Record<string, string>) } });
    expect((await req(`/api/reports/${id}`)).status).toBe(404);
    expect((await req(`/api/reports/${id}?baseRev=1`, { method: "PUT", body: serializeReport(other.report.report) })).status).toBe(404);
    expect((await req(`/api/reports/${id}`, jsonInit("PATCH", { name: "Mine now" }))).status).toBe(404);
    expect((await req(`/api/reports/${id}/duplicate`, { method: "POST" })).status).toBe(404);
    expect((await req(`/api/reports/${id}`, { method: "DELETE" })).status).toBe(204);
    expect(await (await req(`/api/reports/${id}/files`)).json()).toEqual([]);
    expect((await req(`/api/reports/${id}/files/ds_1`)).status).toBe(404);
    expect((await req(`/api/reports/${id}/files/ds_1`, { method: "DELETE" })).status).toBe(204);
    expect((await req(`/api/blobs/${other.sha256}`)).status).toBe(404);
    const list = (await (await req("/api/reports")).json()) as { id: string }[];
    expect(list.map((r) => r.id)).not.toContain(id);
    // Nothing reached the other workspace.
    expect((await other.store.get(id))?.name).toBe("Theirs");
    expect(await other.store.listFiles(id)).toEqual(["ds_1"]);
  }

  it("none: the implicit user edits the default workspace and gets 404 for a report in another workspace", async () => {
    const server = await start();
    const other = await seedOtherWorkspace(server);
    const mine = await server.reports.create({ ...createEmptyReport(), name: "Mine" });
    expect((await server.request(`/api/reports/${mine.id}`)).status).toBe(200);
    expect((await server.request(`/api/reports/${mine.id}`, jsonInit("PATCH", { name: "Still mine" }))).status).toBe(200);
    await expectNoAccess(server, other);
  });

  it("accounts: a signed-in user edits the shared workspace and gets 404 for a report in another workspace", async () => {
    const server = await start({ settings: { auth: "accounts" } });
    const { cookie } = await server.signIn("ada@example.com");
    const other = await seedOtherWorkspace(server);
    const created = await server.request("/api/reports", { method: "POST", headers: { cookie }, body: serializeReport(createEmptyReport("Mine")) });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    expect((await server.request(`/api/reports/${id}`, { headers: { cookie } })).status).toBe(200);
    expect((await server.request(`/api/reports/${id}/duplicate`, { method: "POST", headers: { cookie } })).status).toBe(201);
    await expectNoAccess(server, other, { cookie });
  });
});
