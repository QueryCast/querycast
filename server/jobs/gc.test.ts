import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyReport } from "../../src/document/factory";
import type { Report } from "../../src/document/types";
import { DEFAULT_WORKSPACE_ID } from "../db/schema";
import { startTestServer, type TestServer } from "../test/harness";
import { collectGarbage } from "./gc";

const open: TestServer[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});
const start = async (options?: Parameters<typeof startTestServer>[0]) => {
  const server = await startTestServer(options);
  open.push(server);
  return server;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const DAY = 86400_000;
const later = () => Date.now() + 8 * DAY;
const png = (seed: number) => new File([new Uint8Array([137, 80, 78, 71, seed, seed + 1, seed + 2])], `p${seed}.png`, { type: "image/png" });
const hashOf = async (file: File) => sha256(new Uint8Array(await file.arrayBuffer()));
const withImage = (report: Report, fileId: string): Report => {
  const copy = structuredClone(report);
  copy.pages[0]!.widgets = [{ id: "w_img", kind: "image", layout: { x: 0, y: 0, w: 4, h: 3 }, image: { fileId, fit: "fit", alt: "" } }];
  return copy;
};
const held = async (server: TestServer) => (await server.blobs.list()).map((b) => b.sha256);

describe("gc", () => {
  it("keeps an image only a report version names, after the report replaced it", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("Gallery"));
    const first = png(1);
    const second = png(20);
    await server.files.put(created.id, "img_a", first);
    const saved = await server.reports.save(created.id, withImage(created.report, "img_a"), created.rev);
    expect(saved.ok).toBe(true); // the first edit writes a version row that names img_a
    await server.files.put(created.id, "img_b", second);
    await server.files.delete(created.id, "img_a"); // the replaced image's mapping is pruned
    const rev = saved.ok ? saved.summary.rev : 0;
    expect((await server.reports.save(created.id, withImage(created.report, "img_b"), rev)).ok).toBe(true);

    expect(await collectGarbage(server.database.db, server.blobs, later())).toBe(0);
    expect(await held(server)).toContain(await hashOf(first));
    expect(await held(server)).toContain(await hashOf(second));
  });

  it("keeps an image the report still shows and deletes one nothing names", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("Gallery"));
    const shown = png(1);
    const orphan = png(50);
    await server.files.put(created.id, "img_shown", shown);
    await server.reports.save(created.id, withImage(created.report, "img_shown"), created.rev);
    await server.reports.delete(created.id);
    const other = await server.reports.create(createEmptyReport("Other"));
    await server.files.put(other.id, "img_other", orphan);
    await server.files.delete(other.id, "img_other");

    // Deleting a report drops its versions with it, so only what other reports hold stays.
    expect(await collectGarbage(server.database.db, server.blobs, later())).toBe(2);
    expect(await held(server)).toEqual([]);
  });

  it("keeps a blob a live report's data snapshot names, and one registered but not yet saved", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("Data"));
    const snapshot = new File(["PAR1-data"], "orders.parquet", { type: "application/vnd.apache.parquet" });
    const hash = await hashOf(snapshot);
    await server.files.put(created.id, "ds_orders", snapshot);
    const report: Report = structuredClone(created.report);
    report.dataSources = [{ id: "ds_orders", name: "orders", kind: "csv", fileName: "orders.csv", rowCount: 1, fields: [], snapshot: { hash, rowCount: 1, createdAt: "2026-01-01T00:00:00Z" } }];
    await server.reports.save(created.id, report, created.rev);
    await server.files.delete(created.id, "ds_orders"); // only the report's JSON names the bytes now

    expect(await collectGarbage(server.database.db, server.blobs, later())).toBe(0);
    expect(await held(server)).toEqual([hash]);
  });

  it("keeps the typed snapshot a live report names next to its data snapshot", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("Typed"));
    const raw = new File(["PAR1-raw"], "ds_orders.parquet", { type: "application/vnd.apache.parquet" });
    const typed = new File(["PAR1-typed"], "ds_orders.typed.parquet", { type: "application/vnd.apache.parquet" });
    const [rawHash, typedHash] = [await hashOf(raw), await hashOf(typed)];
    await server.files.put(created.id, "ds_orders", raw);
    await server.files.put(created.id, "ds_orders.typed", typed);
    const report: Report = structuredClone(created.report);
    const signature = "f".repeat(64);
    report.dataSources = [
      { id: "ds_orders", name: "orders", kind: "csv", fileName: "orders.csv", rowCount: 1, fields: [], snapshot: { hash: rawHash, rowCount: 1, createdAt: "2026-01-01T00:00:00Z", typed: { hash: typedHash, signature } } },
    ];
    await server.reports.save(created.id, report, created.rev);
    // Only the report's JSON names the bytes now.
    await server.files.delete(created.id, "ds_orders");
    await server.files.delete(created.id, "ds_orders.typed");

    expect(await collectGarbage(server.database.db, server.blobs, later())).toBe(0);
    expect((await held(server)).sort()).toEqual([rawHash, typedHash].sort());
  });

  it("does not keep a replaced typed snapshot alive through report versions, but keeps their data snapshot", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("Typed history"));
    const parquet = (text: string, name: string) => new File([text], name, { type: "application/vnd.apache.parquet" });
    const rawOld = parquet("PAR1-raw-old", "ds_orders.parquet");
    const rawNew = parquet("PAR1-raw-new", "ds_orders.parquet");
    const typedOld = parquet("PAR1-typed-old", "ds_orders.typed.parquet");
    const typedNew = parquet("PAR1-typed-new", "ds_orders.typed.parquet");
    const [rawOldHash, rawNewHash, typedOldHash, typedNewHash] = (await Promise.all([rawOld, rawNew, typedOld, typedNew].map(hashOf))) as [string, string, string, string];
    const withSnapshots = (rawHash: string, typedHash: string, signature: string): Report => {
      const report: Report = structuredClone(created.report);
      report.dataSources = [
        { id: "ds_orders", name: "orders", kind: "csv", fileName: "orders.csv", rowCount: 1, fields: [], snapshot: { hash: rawHash, rowCount: 1, createdAt: "2026-01-01T00:00:00Z", typed: { hash: typedHash, signature } } },
      ];
      return report;
    };
    await server.files.put(created.id, "ds_orders", rawOld);
    await server.files.put(created.id, "ds_orders.typed", typedOld);
    // Without the data snapshot's file mapping, only the report JSON's hash names the old raw bytes, so keeping them is down to
    // the version's hash refs. The typed mapping stays, as on a real server: the version must leave out that file id too.
    await server.files.delete(created.id, "ds_orders");
    const first = await server.reports.save(created.id, withSnapshots(rawOldHash, typedOldHash, "a".repeat(64)), created.rev);
    expect(first.ok).toBe(true); // the first edit writes a version row naming both old snapshots
    // A re-attach replaces both files under the same ids; only the version still names the old ones.
    await server.files.put(created.id, "ds_orders", rawNew);
    await server.files.put(created.id, "ds_orders.typed", typedNew);
    const rev = first.ok ? first.summary.rev : 0;
    expect((await server.reports.save(created.id, withSnapshots(rawNewHash, typedNewHash, "b".repeat(64)), rev)).ok).toBe(true);

    expect(await collectGarbage(server.database.db, server.blobs, later())).toBe(1);
    // The version keeps its data snapshot (it is the source of truth for that revision), not its derived typed one.
    expect((await held(server)).sort()).toEqual([rawOldHash, rawNewHash, typedNewHash].sort());
  });

  it("deletes an old unreferenced blob and keeps a recent one", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("Holder"));
    const old = png(70);
    await server.files.put(created.id, "img_old", old);
    await server.files.delete(created.id, "img_old");
    await server.reports.delete(created.id);

    expect(await collectGarbage(server.database.db, server.blobs, Date.now())).toBe(0); // recent
    expect(await held(server)).toHaveLength(1);
    expect(await collectGarbage(server.database.db, server.blobs, later())).toBe(1);
    expect(await held(server)).toEqual([]);
  });

  it("is not stopped by a report row whose JSON is malformed", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("Broken"));
    await server.database.db.updateTable("reports").set({ json: "{not json" }).where("id", "=", created.id).execute();
    const other = await server.reports.create(createEmptyReport("Holder"));
    await server.files.put(other.id, "img_old", png(33));
    await server.files.delete(other.id, "img_old");
    expect(await collectGarbage(server.database.db, server.blobs, later())).toBe(1);
  });

  it("spares a blob that an upload re-confirmed after it grew old", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("Reuse"));
    const file = png(90);
    await server.files.put(created.id, "img_x", file);
    await server.files.delete(created.id, "img_x");
    const hash = await hashOf(file);
    await server.blobs.touch({ workspaceId: DEFAULT_WORKSPACE_ID, sha256: hash }, new Date(Date.now() - 10 * DAY));

    // A client about to re-register the old bytes asks whether they exist: that use refreshes their age.
    const answer = await server.request("/api/blobs/uploads", { method: "POST", body: JSON.stringify({ sha256: hash, size: file.size }) });
    expect(await answer.json()).toEqual({ exists: true });
    expect(await collectGarbage(server.database.db, server.blobs, Date.now() + 1000)).toBe(0);
    expect(await held(server)).toEqual([hash]);
  });

  it("prunes expired bigquery_query_cache rows and keeps unexpired ones", async () => {
    const server = await start();
    const created = await server.reports.create(createEmptyReport("BQ Cache"));
    const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const createdAt = "2026-12-06T11:00:00.000Z";
    await server.database.db
      .insertInto("bigquery_bindings")
      .values({
        report_id: created.id,
        data_source_id: "ds_bq",
        credential_owner: "server",
        project_id: "proj",
        dataset_id: "sales",
        table_id: "orders",
        billing_project_id: null,
        location: "US",
        max_bytes_billed: 10_737_418_240,
        freshness_seconds: 900,
        revision: 1,
        last_synced_at: createdAt,
        last_error_reason: null,
        last_error_at: null,
        created_at: createdAt,
        updated_at: createdAt,
      })
      .execute();

    await server.database.db
      .insertInto("bigquery_query_cache")
      .values([
        {
          report_id: created.id,
          data_source_id: "ds_bq",
          binding_revision: 1,
          sql_hash: "1".repeat(64),
          result_json: JSON.stringify({ columns: ["n"], rows: [[1]] }),
          bytes_processed: 100,
          created_at: createdAt,
          expires_at: "2026-12-06T11:30:00.000Z", // expired
        },
        {
          report_id: created.id,
          data_source_id: "ds_bq",
          binding_revision: 1,
          sql_hash: "2".repeat(64),
          result_json: JSON.stringify({ columns: ["n"], rows: [[2]] }),
          bytes_processed: 200,
          created_at: createdAt,
          expires_at: "2026-12-06T12:30:00.000Z", // fresh
        },
      ])
      .execute();

    await collectGarbage(server.database.db, server.blobs, nowMs);
    const remaining = await server.database.db.selectFrom("bigquery_query_cache").select("sql_hash").execute();
    expect(remaining.map((r) => r.sql_hash)).toEqual(["2".repeat(64)]);
  });
});

describe("upgrading a library that predates blob references", () => {
  it("backfills references so existing snapshots, version images and current files survive gc", async () => {
    const { Kysely } = await import("kysely");
    const { BunSqliteDialect } = await import("../db/bunSqliteDialect");
    const { migrateToLatest } = await import("../db/migrations");
    const { createLocalBlobStore } = await import("../blobs/localBlobStore");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const db = new Kysely<any>({ dialect: new BunSqliteDialect({ path: ":memory:" }) });
    const dir = mkdtempSync(join(tmpdir(), "querycast-gc-up-"));
    try {
      await migrateToLatest(db, "003_report_versions");
      const ws = DEFAULT_WORKSPACE_ID;
      const hash = (c: string) => c.repeat(64);
      const stamp = "2026-01-01T00:00:00Z";
      const doc = (extra: object) => JSON.stringify({ dataSources: [], pages: [{ widgets: [] }], ...extra });
      const live = doc({ dataSources: [{ id: "ds", snapshot: { hash: hash("a") } }] });
      const old = doc({ pages: [{ widgets: [{ kind: "image", image: { fileId: "img_old" } }] }] });
      await db.insertInto("reports").values({ id: "r1", workspace_id: ws, name: "r", owner: null, rev: 2, created_at: stamp, updated_at: stamp, json: live }).execute();
      await db.insertInto("report_versions").values({ id: "v1", workspace_id: ws, report_id: "r1", rev: 1, kind: "edit", created_at: stamp, json: old }).execute();
      for (const c of ["a", "b", "c", "d"]) await db.insertInto("blobs").values({ workspace_id: ws, sha256: hash(c), size: 1, kind: "file", created_at: stamp }).execute();
      await db.insertInto("report_files").values({ workspace_id: ws, report_id: "r1", file_id: "img_old", name: "x.png", type: "image/png", size: 1, sha256: hash("b"), created_at: stamp }).execute();
      await db.insertInto("report_files").values({ workspace_id: ws, report_id: "r1", file_id: "img_now", name: "y.png", type: "image/png", size: 1, sha256: hash("c"), created_at: stamp }).execute();
      await migrateToLatest(db);

      const store = createLocalBlobStore({ dir });
      const { writeFileSync, mkdirSync } = await import("node:fs");
      mkdirSync(join(dir, ws), { recursive: true });
      for (const c of ["a", "b", "c", "d"]) writeFileSync(join(dir, ws, hash(c)), "x");
      // a: the live report's snapshot; b: the version's image; c: a current file; d: nothing names it.
      expect(await collectGarbage(db, store, later())).toBe(1);
      expect((await store.list()).map((b) => b.sha256).sort()).toEqual([hash("a"), hash("b"), hash("c")]);
    } finally {
      await db.destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
