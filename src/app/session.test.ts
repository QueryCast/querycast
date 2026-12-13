import { describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { Report } from "../document/types";
import { createMemoryStore } from "../persistence/kvStore";
import { createLocalFileRepository, type FileRecord } from "../persistence/localFiles";
import { createLocalReportRepository, type StoredReportRecord } from "../persistence/localReports";
import { createReportSession } from "./session";

function setup() {
  const files = createLocalFileRepository(createMemoryStore<FileRecord>());
  const reports = createLocalReportRepository({ store: createMemoryStore<StoredReportRecord>(), files });
  return { files, reports, session: createReportSession({ reports, files }) };
}

const csv = (body: string) => new File([body], "data.csv", { type: "text/csv" });

describe("report session", () => {
  it("keeps a brand-new report out of the library until it is first saved", async () => {
    const { reports, session } = setup();
    expect(await reports.list()).toEqual([]);

    const report = createEmptyReport("Fresh");
    expect(await session.save(report)).toEqual({ ok: true });
    expect((await reports.list()).map((r) => r.name)).toEqual(["Fresh"]);
    expect(session.activeId()).toBe(report.id);
  });

  it("saves the same report again and again without conflicting with itself", async () => {
    const { reports, session } = setup();
    const report = createEmptyReport("v0");
    await session.save(report);
    for (const name of ["v1", "v2", "v3"]) {
      expect(await session.save({ ...report, name })).toEqual({ ok: true });
    }
    const stored = await reports.get(report.id);
    expect(stored).toMatchObject({ name: "v3", rev: 4 });
  });

  it("serialises saves that overlap", async () => {
    const { reports, session } = setup();
    const report = createEmptyReport("v0");
    const results = await Promise.all([
      session.save({ ...report, name: "a" }),
      session.save({ ...report, name: "b" }),
      session.save({ ...report, name: "c" }),
    ]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await reports.list()).toHaveLength(1);
    expect((await reports.get(report.id))?.name).toBe("c");
  });

  it("tells the user, and does not write, when the report changed elsewhere", async () => {
    const { reports, session } = setup();
    const opened = await reports.create(createEmptyReport("Shared"));
    session.activate(opened);

    await reports.save(opened.id, { ...opened.report, name: "Other tab" }, opened.rev);

    const result = await session.save({ ...opened.report, name: "This tab" });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ ok: false, reason: "conflict", currentRev: 2 });
    expect((await reports.get(opened.id))?.name).toBe("Other tab");
  });

  it("continues from the restored revision after a restore, and shows a conflict when the restore was stale", async () => {
    const files = createLocalFileRepository(createMemoryStore<FileRecord>());
    const local = createLocalReportRepository({ store: createMemoryStore<StoredReportRecord>(), files });
    const opened = await local.create(createEmptyReport("Opened"));
    const reports = { ...local, restoreVersion: (id: string, _versionId: string, baseRev: number) => local.save(id, { ...opened.report, name: "Restored" }, baseRev) };
    const session = createReportSession({ reports, files });
    session.activate(opened);
    await session.save({ ...opened.report, name: "Edited" });

    const restored = await session.restore("v1");
    expect(restored).toMatchObject({ ok: true, stored: { name: "Restored", rev: 3 } });
    expect(await session.save({ ...opened.report, name: "After" })).toEqual({ ok: true });

    await local.save(opened.id, { ...opened.report, name: "Other tab" }, 4);
    expect((await session.restore("v1")).ok).toBe(false);
    expect(session.conflict()).toEqual({ currentRev: 5 });
  });

  it("continues from the opened report's rev", async () => {
    const { reports, session } = setup();
    const opened = await reports.create(createEmptyReport("Opened"));
    await reports.save(opened.id, { ...opened.report, name: "Edited" }, 1);
    session.activate((await reports.get(opened.id))!);

    expect(await session.save({ ...opened.report, name: "Edited again" })).toEqual({ ok: true });
    expect((await reports.get(opened.id))?.rev).toBe(3);
  });

  it("says so when the open report was deleted elsewhere", async () => {
    const { reports, session } = setup();
    const opened = await reports.create(createEmptyReport("Doomed"));
    session.activate(opened);
    await reports.delete(opened.id);

    const result = await session.save({ ...opened.report, name: "Typing" });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected save failure");
    expect(result.error).toMatch(/no longer exists|deleted/i);
    expect(await reports.list()).toEqual([]);
  });

  it("caches a file under the report, saving a new report first so the file has a home", async () => {
    const { reports, files, session } = setup();
    const report: Report = createEmptyReport("With data");

    await session.cacheFile(report, "ds_1", csv("a\n1\n"));

    expect((await reports.list()).map((r) => r.id)).toEqual([report.id]);
    expect(await (await files.get(report.id, "ds_1"))?.text()).toBe("a\n1\n");
    expect(await (await session.readFile(report, "ds_1"))?.text()).toBe("a\n1\n");
    expect(await session.save({ ...report, name: "With data v2" })).toEqual({ ok: true });
  });

  it("drops cached files the report no longer references, while keeping data sources and image decorations", async () => {
    const { files, session } = setup();
    const report = createEmptyReport("Prune");
    report.dataSources = [{ id: "ds_keep", name: "k", kind: "csv", fileName: "k.csv", fields: [] }];
    report.pages[0]!.widgets.push({
      id: "w_img",
      kind: "image",
      layout: { x: 0, y: 0, w: 4, h: 3 },
      image: { fileId: "img_keep", fit: "fit", alt: "Logo" },
    });
    const png = new File([new Uint8Array([137, 80, 78, 71])], "logo.png", { type: "image/png" });
    await session.cacheFile(report, "ds_keep", csv("k\n"));
    await session.cacheFile(report, "ds_gone", csv("g\n"));
    await session.cacheFile(report, "img_keep", png);
    await session.cacheFile(report, "img_gone", png);

    await session.pruneFiles(() => report);
    expect((await files.list(report.id)).sort()).toEqual(["ds_keep", "img_keep"]);
  });

  it("does not let a file read from one report leak into another after switching", async () => {
    const { reports, files, session } = setup();
    const a = await reports.create(createEmptyReport("A"));
    const b = await reports.create(createEmptyReport("B"));
    await files.put(a.id, "ds_1", csv("from a\n"));

    session.activate(b);
    expect(await session.readFile(b.report, "ds_1")).toBeNull();
    session.activate(a);
    expect(await (await session.readFile(a.report, "ds_1"))?.text()).toBe("from a\n");
  });

  it("does not file a queued file under the report opened after it was requested", async () => {
    const { reports, files, session } = setup();
    const a = await reports.create(createEmptyReport("A"));
    const b = await reports.create(createEmptyReport("B"));
    session.activate(a);

    const slowSave = session.save({ ...a.report, name: "A edited" });
    const cached = session.cacheFile(a.report, "ds_1", csv("for a\n")); // waits behind the save
    session.activate(b);
    await Promise.all([slowSave, cached]);

    expect(await files.list(b.id)).toEqual([]);
  });
});
