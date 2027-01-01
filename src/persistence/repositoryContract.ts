// Shared contract for local and HTTP repositories. Assert only what callers observe through the two interfaces
// (no storage internals, SQL, call counts, or injected clocks).
import { beforeEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../document/factory";
import type { Report } from "../document/types";
import type { FileRepository, ReportRepository, ReportSummary } from "./repositories";

export type RepositoryHarness = {
  reports: ReportRepository;
  files: FileRepository;
};

export type HarnessFactory = () => RepositoryHarness | Promise<RepositoryHarness>;

/**
 * Timestamps have millisecond resolution: wait for the clock to pass `iso` before an operation that must sort after it.
 * Needs the real, advancing clock: under fake timers or a fixed `now` it never returns.
 */
const clockPast = (iso: string) => {
  const stamp = Date.parse(iso);
  while (Date.now() <= stamp);
};

const text = (name: string, content: string, type = "text/csv") => new File([content], name, { type });

function reportNamed(name: string): Report {
  return createEmptyReport(name);
}

export function describeRepositoryContract(implementation: string, makeHarness: HarnessFactory): void {
  describe(`${implementation}: ReportRepository contract`, () => {
    let reports: ReportRepository;
    let files: FileRepository;

    beforeEach(async () => {
      ({ reports, files } = await makeHarness());
    });

    const ids = (list: ReportSummary[]) => list.map((summary) => summary.id);

    it("starts with an empty library", async () => {
      expect(await reports.list()).toEqual([]);
    });

    it("creates a report at rev 1 that reads back unchanged", async () => {
      const report = reportNamed("Sales");
      const created = await reports.create(report);

      expect(created.rev).toBe(1);
      expect(created.name).toBe("Sales");
      expect(created.report).toEqual({ ...report, id: created.id });

      const loaded = await reports.get(created.id);
      expect(loaded).toEqual(created);
      expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false);
      expect(Number.isNaN(Date.parse(created.updatedAt))).toBe(false);
    });

    it("keeps the report's own id when it is free, and assigns a new one when it is taken", async () => {
      const report = reportNamed("First");
      const first = await reports.create(report);
      expect(first.id).toBe(report.id);

      const second = await reports.create(report);
      expect(second.id).not.toBe(first.id);
      expect(second.report.id).toBe(second.id);
      expect((await reports.get(first.id))?.report.id).toBe(first.id);
      expect(await reports.list()).toHaveLength(2);
    });

    it("returns null for a report that does not exist", async () => {
      expect(await reports.get("missing")).toBeNull();
    });

    it("lists reports with the most recently changed first", async () => {
      const a = await reports.create(reportNamed("A"));
      clockPast(a.updatedAt);
      const b = await reports.create(reportNamed("B"));
      clockPast(b.updatedAt);
      const c = await reports.create(reportNamed("C"));
      expect(ids(await reports.list())).toEqual([c.id, b.id, a.id]);

      clockPast(c.updatedAt);
      const saved = await reports.save(a.id, { ...a.report, name: "A edited" }, a.rev);
      expect(saved.ok).toBe(true);
      const list = await reports.list();
      expect(ids(list)).toEqual([a.id, c.id, b.id]);
      expect(list[0]).toMatchObject({ name: "A edited", rev: 2 });
    });

    it("saves against the current rev, bumping it", async () => {
      const created = await reports.create(reportNamed("Draft"));
      clockPast(created.updatedAt);
      const edited: Report = { ...created.report, name: "Edited" };

      const result = await reports.save(created.id, edited, created.rev);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.summary).toMatchObject({ id: created.id, name: "Edited", rev: 2 });
      expect(result.summary.updatedAt > created.updatedAt).toBe(true);
      expect(result.summary.createdAt).toBe(created.createdAt);

      const loaded = await reports.get(created.id);
      expect(loaded?.rev).toBe(2);
      expect(loaded?.report).toEqual(edited);
    });

    it("rejects a save based on a stale rev with a conflict carrying the current rev, and writes nothing", async () => {
      const created = await reports.create(reportNamed("Shared"));
      const mine: Report = { ...created.report, name: "Mine" };
      const theirs: Report = { ...created.report, name: "Theirs" };

      expect((await reports.save(created.id, theirs, created.rev)).ok).toBe(true);
      const stale = await reports.save(created.id, mine, created.rev);
      expect(stale).toEqual({ ok: false, reason: "conflict", currentRev: 2 });

      const loaded = await reports.get(created.id);
      expect(loaded?.rev).toBe(2);
      expect(loaded?.report.name).toBe("Theirs");
    });

    it("lets a caller overwrite after a conflict by saving against the rev the conflict reported", async () => {
      const created = await reports.create(reportNamed("Shared"));
      await reports.save(created.id, { ...created.report, name: "Theirs" }, created.rev);

      const conflict = await reports.save(created.id, { ...created.report, name: "Mine" }, created.rev);
      expect(conflict.ok).toBe(false);
      if (conflict.ok || conflict.reason !== "conflict") throw new Error("expected a conflict");

      const overwrite = await reports.save(created.id, { ...created.report, name: "Mine" }, conflict.currentRev);
      expect(overwrite.ok).toBe(true);
      expect((await reports.get(created.id))?.report.name).toBe("Mine");
    });

    it("lets only one of two saves from the same rev win", async () => {
      const created = await reports.create(reportNamed("Race"));
      const [a, b] = await Promise.all([
        reports.save(created.id, { ...created.report, name: "A" }, created.rev),
        reports.save(created.id, { ...created.report, name: "B" }, created.rev),
      ]);
      expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
      expect((await reports.get(created.id))?.rev).toBe(2);
    });

    it("says not-found when saving a report that does not exist", async () => {
      const result = await reports.save("missing", reportNamed("Ghost"), 1);
      expect(result).toEqual({ ok: false, reason: "not-found" });
      expect(await reports.list()).toEqual([]);
    });

    it("keeps the repository's id on the stored report whatever id the saved document carries", async () => {
      const created = await reports.create(reportNamed("Identity"));
      const result = await reports.save(created.id, { ...created.report, id: "something_else" }, created.rev);
      expect(result.ok).toBe(true);
      expect((await reports.get(created.id))?.report.id).toBe(created.id);
      expect(await reports.get("something_else")).toBeNull();
    });

    it("renames a report in the list and the document, bumping rev", async () => {
      const created = await reports.create(reportNamed("Old name"));
      clockPast(created.updatedAt);
      const renamed = await reports.rename(created.id, "New name");
      expect(renamed).toMatchObject({ id: created.id, name: "New name", rev: 2 });

      const loaded = await reports.get(created.id);
      expect(loaded?.report.name).toBe("New name");
      expect((await reports.list())[0]).toMatchObject({ id: created.id, name: "New name" });
      expect(renamed!.updatedAt > created.updatedAt).toBe(true);
    });

    it("makes an editor with the old rev conflict after a rename elsewhere", async () => {
      const created = await reports.create(reportNamed("Old name"));
      await reports.rename(created.id, "New name");
      const stale = await reports.save(created.id, { ...created.report, name: "Typing" }, created.rev);
      expect(stale).toEqual({ ok: false, reason: "conflict", currentRev: 2 });
    });

    it("returns null when renaming a report that does not exist", async () => {
      expect(await reports.rename("missing", "Whatever")).toBeNull();
    });

    it("duplicates a report as a new report named '<name> (copy)' at rev 1", async () => {
      const original = await reports.create(reportNamed("Quarterly"));
      clockPast(original.updatedAt);
      const copy = await reports.duplicate(original.id);

      expect(copy).not.toBeNull();
      expect(copy!.id).not.toBe(original.id);
      expect(copy).toMatchObject({ name: "Quarterly (copy)", rev: 1 });
      const loaded = await reports.get(copy!.id);
      expect(loaded?.report).toEqual({ ...original.report, id: copy!.id, name: "Quarterly (copy)" });
      expect(ids(await reports.list())).toEqual([copy!.id, original.id]);
    });

    it("keeps a duplicate independent of the original", async () => {
      const original = await reports.create(reportNamed("Original"));
      const copy = (await reports.duplicate(original.id))!;

      await reports.save(original.id, { ...original.report, name: "Original edited" }, original.rev);
      expect((await reports.get(copy.id))?.report.name).toBe("Original (copy)");
      expect((await reports.get(copy.id))?.rev).toBe(1);

      await reports.rename(copy.id, "Copy renamed");
      expect((await reports.get(original.id))?.report.name).toBe("Original edited");

      await reports.delete(original.id);
      expect(await reports.get(copy.id)).not.toBeNull();
    });

    it("copies a report's files into the duplicate, independently", async () => {
      const original = await reports.create({ ...reportNamed("With data"), dataSources: [{ id: "ds_1", name: "Sales", kind: "csv", fileName: "sales.csv", fields: [] }] });
      await files.put(original.id, "ds_1", text("sales.csv", "a,b\n1,2\n"));
      const copy = (await reports.duplicate(original.id))!;

      expect(await (await files.get(copy.id, "ds_1"))?.text()).toBe("a,b\n1,2\n");

      await files.put(original.id, "ds_1", text("sales.csv", "a,b\n9,9\n"));
      await files.delete(original.id, "ds_1");
      expect(await (await files.get(copy.id, "ds_1"))?.text()).toBe("a,b\n1,2\n");

      await files.put(copy.id, "ds_2", text("extra.csv", "x\n1\n"));
      expect(await files.list(original.id)).toEqual([]);
    });

    it("returns null when duplicating a report that does not exist", async () => {
      expect(await reports.duplicate("missing")).toBeNull();
    });

    it("deletes a report and its files, leaving other reports alone", async () => {
      const keep = await reports.create(reportNamed("Keep"));
      const drop = await reports.create(reportNamed("Drop"));
      await files.put(keep.id, "ds_1", text("keep.csv", "k\n"));
      await files.put(drop.id, "ds_1", text("drop.csv", "d\n"));

      await reports.delete(drop.id);

      expect(await reports.get(drop.id)).toBeNull();
      expect(ids(await reports.list())).toEqual([keep.id]);
      expect(await files.get(drop.id, "ds_1")).toBeNull();
      expect(await files.list(drop.id)).toEqual([]);
      expect(await (await files.get(keep.id, "ds_1"))?.text()).toBe("k\n");
    });

    it("treats deleting a report that does not exist as a no-op", async () => {
      const keep = await reports.create(reportNamed("Keep"));
      await expect(reports.delete("missing")).resolves.toBeUndefined();
      expect(ids(await reports.list())).toEqual([keep.id]);
    });
  });

  describe(`${implementation}: FileRepository contract`, () => {
    let files: FileRepository;
    let r1: string;
    let r2: string;
    let r3: string;

    beforeEach(async () => {
      const harness = await makeHarness();
      files = harness.files;
      const newReportId = async () => (await harness.reports.create(reportNamed("Files"))).id;
      [r1, r2, r3] = [await newReportId(), await newReportId(), await newReportId()];
    });

    it("returns null for a file that was never stored", async () => {
      expect(await files.get(r1, "ds_1")).toBeNull();
    });

    it("stores a file and reads back its bytes, name and type", async () => {
      const bytes = new Uint8Array([0, 1, 2, 254, 255]);
      await files.put(r1, "img_1", new File([bytes], "pixel.png", { type: "image/png" }));

      const read = await files.get(r1, "img_1");
      expect(read).not.toBeNull();
      expect(read!.name).toBe("pixel.png");
      expect(read!.type).toBe("image/png");
      expect([...new Uint8Array(await read!.arrayBuffer())]).toEqual([0, 1, 2, 254, 255]);
    });

    it("replaces a file stored under the same id", async () => {
      await files.put(r1, "ds_1", text("old.csv", "old\n"));
      await files.put(r1, "ds_1", text("new.csv", "new\n"));

      const read = await files.get(r1, "ds_1");
      expect(read?.name).toBe("new.csv");
      expect(await read?.text()).toBe("new\n");
      expect(await files.list(r1)).toEqual(["ds_1"]);
    });

    it("scopes files by report: the same file id under two reports is two files", async () => {
      await files.put(r1, "ds_1", text("one.csv", "one\n"));
      await files.put(r2, "ds_1", text("two.csv", "two\n"));

      expect(await (await files.get(r1, "ds_1"))?.text()).toBe("one\n");
      expect(await (await files.get(r2, "ds_1"))?.text()).toBe("two\n");

      await files.delete(r1, "ds_1");
      expect(await files.get(r1, "ds_1")).toBeNull();
      expect(await (await files.get(r2, "ds_1"))?.text()).toBe("two\n");
    });

    it("lists only the ids of the given report's files", async () => {
      await files.put(r1, "ds_1", text("a.csv", "a\n"));
      await files.put(r1, "ds_2", text("b.csv", "b\n"));
      await files.put(r2, "ds_3", text("c.csv", "c\n"));

      expect((await files.list(r1)).sort()).toEqual(["ds_1", "ds_2"]);
      expect(await files.list(r2)).toEqual(["ds_3"]);
      expect(await files.list(r3)).toEqual([]);
    });

    it("treats deleting a missing file as a no-op", async () => {
      await expect(files.delete(r1, "nope")).resolves.toBeUndefined();
    });
  });
}
