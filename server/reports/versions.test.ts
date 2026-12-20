import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import { openDatabase, type Database } from "../db";
import { createReportStore } from "./store";
import { sql } from "kysely";
import { createVersionStore, isVersionDue, KEEP_EVERY_VERSION_MS, pruneVersions, VERSION_INTERVAL_MS, versionsToPrune } from "./versions";

describe("isVersionDue (the throttle)", () => {
  const t = (iso: string) => new Date(iso).getTime();
  it("is due when the report has no version yet", () => {
    expect(isVersionDue(null, t("2026-01-01T00:00:00Z"))).toBe(true);
  });
  it("is not due inside the interval, and due exactly at its end", () => {
    const last = t("2026-01-01T00:00:00Z");
    expect(isVersionDue(last, last + 1)).toBe(false);
    expect(isVersionDue(last, last + VERSION_INTERVAL_MS - 1)).toBe(false);
    expect(isVersionDue(last, last + VERSION_INTERVAL_MS)).toBe(true);
  });
  it("is one version per 10 minutes by default", () => {
    expect(VERSION_INTERVAL_MS).toBe(10 * 60 * 1000);
  });
  it("is due when the clock went backwards (never wait on a future timestamp)", () => {
    expect(isVersionDue(t("2026-01-01T01:00:00Z"), t("2026-01-01T00:00:00Z"))).toBe(true);
  });
});

const open: Database[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((d) => d.close()));
});

async function setup() {
  const database = await openDatabase({ kind: "sqlite", path: ":memory:" });
  open.push(database);
  let at = new Date("2026-01-01T00:00:00Z").getTime();
  const clock = {
    now: () => new Date(at),
    advance: (ms: number) => {
      at += ms;
    },
  };
  const reports = createReportStore(database.db, { now: clock.now, blobs: { head: async () => null, touch: async () => {}, copy: async () => false, delete: async () => {} } });
  const versions = createVersionStore(database.db, { now: clock.now });
  const created = await reports.create({ ...createEmptyReport(), name: "v" });
  const edit = async (name: string) => {
    const current = (await reports.get(created.id))!;
    const result = await reports.save(created.id, { ...current.report, name }, current.rev);
    if (!result.ok) throw new Error("save failed");
    return versions.recordEdit(created.id);
  };
  return { database, reports, versions, clock, id: created.id, edit };
}

describe("version rows", () => {
  it("writes the first edit's version, then at most one per 10 minutes of editing", async () => {
    const { versions, clock, id, edit } = await setup();
    expect(await edit("a")).toBe(true);
    for (let i = 0; i < 5; i++) {
      clock.advance(60_000);
      expect(await edit(`b${i}`)).toBe(false);
    }
    expect(await versions.list(id)).toHaveLength(1);
    clock.advance(VERSION_INTERVAL_MS);
    expect(await edit("c")).toBe(true);
    const rows = await versions.list(id);
    expect(rows.map((r) => r.kind)).toEqual(["edit", "edit"]);
    expect(rows.map((r) => r.rev)).toEqual([2, 8]);
  });

  it("stores the document as saved", async () => {
    const { versions, id, edit } = await setup();
    await edit("Quarterly");
    const [row] = await versions.list(id);
    expect(JSON.parse(row!.json).name).toBe("Quarterly");
  });

  it("writes one more when the editor closes, ignoring the throttle", async () => {
    const { versions, clock, id, edit } = await setup();
    await edit("a");
    clock.advance(1000);
    await edit("b"); // throttled
    clock.advance(1000);
    expect(await versions.recordClose(id)).toBe(true);
    const rows = await versions.list(id);
    expect(rows.map((r) => r.kind)).toEqual(["edit", "close"]);
    expect(JSON.parse(rows[1]!.json).name).toBe("b");
  });

  it("writes nothing on close when the latest revision already has a version", async () => {
    const { versions, id, edit } = await setup();
    await edit("a");
    expect(await versions.recordClose(id)).toBe(false);
    expect(await versions.recordClose(id)).toBe(false);
    expect(await versions.list(id)).toHaveLength(1);
  });

  it("writes nothing on close for a report that was never edited, or does not exist", async () => {
    const { versions, id } = await setup();
    expect(await versions.recordClose(id)).toBe(false);
    expect(await versions.recordClose("nope")).toBe(false);
  });

  it("goes with the report when it is deleted", async () => {
    const { database, reports, versions, id, edit } = await setup();
    await edit("a");
    await reports.delete(id);
    expect(await database.db.selectFrom("report_versions").selectAll().execute()).toEqual([]);
    expect(await versions.list(id)).toEqual([]);
  });

  it("names who saved each version, newest first, and nobody for the implicit user", async () => {
    const { database, reports, versions, clock, id, edit } = await setup();
    const at = clock.now().toISOString();
    await sql`insert into users (id, name, email, email_verified, created_at, updated_at) values ('u1', 'Ada', 'ada@example.com', 0, ${at}, ${at})`.execute(database.db);
    await edit("a");
    clock.advance(VERSION_INTERVAL_MS);
    const current = (await reports.get(id))!;
    await reports.save(id, { ...current.report, name: "b" }, current.rev, "u1");
    await versions.recordEdit(id);
    expect((await versions.summaries(id)).map((v) => v.by)).toEqual(["Ada", null]);
  });
});

describe("pruning old versions", () => {
  const day = 86400_000;
  const row = (id: string, report_id: string, created_at: string) => ({ id, report_id, created_at });

  it("keeps the newest version of each report's day", () => {
    const older = [
      row("a1", "r1", "2026-01-01T09:00:00.000Z"),
      row("a2", "r1", "2026-01-01T17:00:00.000Z"),
      row("a3", "r1", "2026-01-02T09:00:00.000Z"),
      row("b1", "r2", "2026-01-01T10:00:00.000Z"),
    ];
    expect(versionsToPrune(older)).toEqual(["a1"]);
  });

  it("thins only versions older than 30 days, and takes their blob refs with them", async () => {
    const { database, versions, clock, id, edit } = await setup();
    for (let i = 0; i < 3; i++) {
      await edit(`old${i}`);
      clock.advance(VERSION_INTERVAL_MS);
    }
    clock.advance(KEEP_EVERY_VERSION_MS + day);
    for (let i = 0; i < 2; i++) {
      await edit(`new${i}`);
      clock.advance(VERSION_INTERVAL_MS);
    }
    const before = await versions.list(id);
    await database.db
      .insertInto("blob_refs")
      .values(before.map((v) => ({ workspace_id: v.workspace_id, owner_kind: "version" as const, owner_id: v.id, sha256: "a".repeat(64) })))
      .execute();

    expect(await pruneVersions(database.db, clock.now().getTime())).toBe(2);
    const after = await versions.list(id);
    expect(after.map((v) => JSON.parse(v.json).name)).toEqual(["old2", "new0", "new1"]);
    const refs = await database.db.selectFrom("blob_refs").select("owner_id").where("owner_kind", "=", "version").execute();
    expect(refs.map((r) => r.owner_id).sort()).toEqual(after.map((v) => v.id).sort());
  });

  it("replaces a recent close version instead of multiplying copies on rapid save+close loops", async () => {
    const { versions, clock, id, edit } = await setup();
    await edit("first");
    for (let i = 0; i < 5; i++) {
      clock.advance(1000);
      await edit(`loop-${i}`);
      expect(await versions.recordClose(id)).toBe(true);
    }
    const rows = await versions.list(id);
    expect(rows.map((r) => [r.kind, JSON.parse(r.json).name])).toEqual([
      ["edit", "first"],
      ["close", "loop-4"],
    ]);
  });

  it("keeps the last version of earlier days when a busy day passes the cap", async () => {
    const { versions, clock, id, edit } = await setup();
    const days = 5;
    for (let day = 0; day < days; day++) {
      for (let i = 0; i < 24; i++) {
        await edit(`day${day}-${i}`);
        clock.advance(VERSION_INTERVAL_MS);
      }
      clock.advance(20 * 3600_000);
    }
    const names = (await versions.list(id)).map((v) => JSON.parse(v.json).name);
    expect(names).toHaveLength(50);
    expect(names).toEqual(expect.arrayContaining(["day0-23", "day1-23", "day2-23", "day3-23", "day4-23"]));
  });

  it("caps retained versions by count, JSON size (keeping newest two), and version-only pinned blobs", async () => {
    const database = await openDatabase({ kind: "sqlite", path: ":memory:" });
    open.push(database);
    let at = new Date("2026-01-01T00:00:00Z").getTime();
    const clock = { now: () => new Date(at), advance: (ms: number) => { at += ms; } };
    const reports = createReportStore(database.db, { now: clock.now, blobs: { head: async () => null, touch: async () => {}, copy: async () => false, delete: async () => {} } });
    const versions = createVersionStore(database.db, { now: clock.now, maxVersions: 3, maxJsonBytes: 4_000, maxBlobBytes: 150 });
    const created = await reports.create({ ...createEmptyReport(), name: "v0" });

    // Count cap: 5 spaced edits keep only the newest 3.
    for (let i = 1; i <= 5; i++) {
      const cur = (await reports.get(created.id))!;
      await reports.save(created.id, { ...cur.report, name: `v${i}` }, cur.rev);
      await versions.recordEdit(created.id);
      clock.advance(VERSION_INTERVAL_MS);
    }
    expect((await versions.list(created.id)).map((v) => JSON.parse(v.json).name)).toEqual(["v3", "v4", "v5"]);

    // JSON cap: two large versions over maxJsonBytes are still both kept (so restoring can be undone).
    const bigPages = Array.from({ length: 60 }, (_, i) => ({ id: `p${i}`, name: `Page ${i}`, widgets: [] }));
    for (const label of ["big1", "big2"]) {
      const cur = (await reports.get(created.id))!;
      await reports.save(created.id, { ...cur.report, name: label, pages: bigPages }, cur.rev);
      await versions.recordEdit(created.id);
      clock.advance(VERSION_INTERVAL_MS);
    }
    expect((await versions.list(created.id)).map((v) => JSON.parse(v.json).name)).toEqual(["big1", "big2"]);

    // Version-only blob cap: three distinct 100-byte dead blobs under a 150-byte cap prune the oldest version's ref.
    const workspaceId = "00000000-0000-7000-8000-000000000000";
    const shas = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];
    for (const sha of shas) {
      await database.db
        .insertInto("blobs")
        .values({ workspace_id: workspaceId, sha256: sha, size: 100, kind: "snapshot", created_at: clock.now().toISOString() })
        .execute();
      await database.db
        .insertInto("report_blobs")
        .values({ workspace_id: workspaceId, report_id: created.id, sha256: sha })
        .execute();
    }
    const withSnap = (name: string, sha: string) => ({
      ...createEmptyReport(),
      id: created.id,
      name,
      dataSources: [{ id: "ds1", name: "ds1", kind: "csv" as const, fileName: "a.csv", fields: [], snapshot: { hash: sha, rowCount: 1, createdAt: clock.now().toISOString() } }],
    });
    for (let i = 0; i < 3; i++) {
      const cur = (await reports.get(created.id))!;
      await reports.save(created.id, withSnap(`snap${i}`, shas[i]!), cur.rev);
      await versions.recordEdit(created.id);
      clock.advance(VERSION_INTERVAL_MS);
    }
    const cur = (await reports.get(created.id))!;
    await reports.save(created.id, { ...createEmptyReport(), id: created.id, name: "empty" }, cur.rev);
    await versions.recordEdit(created.id);
    const pinnedShas = (
      await database.db.selectFrom("blob_refs").select("sha256").where("workspace_id", "=", workspaceId).where("owner_kind", "=", "version").execute()
    ).map((r) => r.sha256);
    expect(pinnedShas).toEqual([shas[2]]);
  });
});
