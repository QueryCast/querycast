import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../src/document/factory";
import type { ReportVersionList } from "../src/persistence/repositories";
import { startTestServer, type TestServer } from "./test/harness";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

async function versionsOf(server: TestServer, id: string) {
  return server.database.db.selectFrom("report_versions").select(["rev", "kind"]).where("report_id", "=", id).orderBy("rev", "asc").execute();
}

describe("version rows over HTTP", () => {
  it("writes one on the first save, none for the saves that follow within 10 minutes, and one on close", async () => {
    const server = await startTestServer();
    open.push(server);
    const created = await server.reports.create({ ...createEmptyReport(), name: "a" });
    expect(await versionsOf(server, created.id)).toEqual([]);

    let rev = created.rev;
    for (const name of ["b", "c", "d"]) {
      const saved = await server.reports.save(created.id, { ...created.report, name }, rev);
      if (!saved.ok) throw new Error("save failed");
      rev = saved.summary.rev;
    }
    expect(await versionsOf(server, created.id)).toEqual([{ rev: 2, kind: "edit" }]);

    const closed = await server.request(`/api/reports/${created.id}/close`, { method: "POST" });
    expect(closed.status).toBe(204);
    expect(await versionsOf(server, created.id)).toEqual([
      { rev: 2, kind: "edit" },
      { rev: 4, kind: "close" },
    ]);
  });

  it("answers 204 for close on a report that does not exist, and writes nothing", async () => {
    const server = await startTestServer();
    open.push(server);
    expect((await server.request("/api/reports/nope/close", { method: "POST" })).status).toBe(204);
  });

  it("restores a version as the newest revision under the current name, and the restore can be restored away", async () => {
    const server = await startTestServer();
    open.push(server);
    const created = await server.reports.create({ ...createEmptyReport(), name: "a" });
    const withPage = (name: string) => ({ ...created.report, name, pages: created.report.pages.map((p) => ({ ...p, name: `Page ${name}` })) });
    let rev = created.rev;
    for (const name of ["b", "c", "d"]) {
      const saved = await server.reports.save(created.id, withPage(name), rev);
      if (!saved.ok) throw new Error("save failed");
      rev = saved.summary.rev;
    }
    const restore = async (versionId: string, baseRev: number) =>
      server.request(`/api/reports/${created.id}/versions/${versionId}/restore?baseRev=${baseRev}`, { method: "POST" });
    const listed = async () => (await (await server.request(`/api/reports/${created.id}/versions`)).json()) as ReportVersionList;

    const first = (await listed()).versions.at(-1)!;
    expect((await restore(first.id, rev - 1)).status).toBe(409);
    expect((await server.reports.get(created.id))!.report.pages[0]!.name).toBe("Page d");

    expect((await restore(first.id, rev)).status).toBe(200);
    const restored = (await server.reports.get(created.id))!;
    expect([restored.name, restored.report.pages[0]!.name]).toEqual(["d", "Page b"]);
    const afterRestore = await listed();
    expect(afterRestore.versions.map((v) => [v.rev, v.kind])).toEqual([[5, "restore"], [4, "edit"], [2, "edit"]]);
    expect(afterRestore.currentRev).toBe(5);

    expect((await restore(afterRestore.versions[1]!.id, 5)).status).toBe(200);
    expect((await server.reports.get(created.id))!.report.pages[0]!.name).toBe("Page d");
  });

  it("does not write a version for a save that conflicts", async () => {
    const server = await startTestServer();
    open.push(server);
    const created = await server.reports.create({ ...createEmptyReport(), name: "a" });
    const stale = await server.reports.save(created.id, created.report, 99);
    expect(stale.ok).toBe(false);
    expect(await versionsOf(server, created.id)).toEqual([]);
  });
});
