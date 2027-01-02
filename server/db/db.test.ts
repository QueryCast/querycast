import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import { migrateDatabase, openDatabase, selectDatabase, type Database } from "./index";
import { migrateToLatest } from "./migrations";
import { DEFAULT_WORKSPACE_ID, type Db } from "./schema";
import { changeLiveBinding, getBindingOf, getLiveBinding, upsertLiveBinding } from "../live/bindings";
import { createConnectionStore } from "../live/connections";
import { createAesGcmCipher } from "../google/credentials";
import { getCachedLiveResult, getCachedLiveResults, hashLiveSql, pruneExpiredLiveCache, putCachedLiveResult } from "../live/cache";
import { CONNECT_SCOPES, formatScopes } from "../google/google";

/** Byte caps beyond 32 bits must round-trip as numbers: Postgres hands `bigint` back as a string. */
/** Answers with what is left of the binding once its report is gone. */
async function exerciseLiveTables(db: Db, reportId: string) {
  const now = new Date("2026-12-06T00:00:00.000Z");
  await db
    .insertInto("reports")
    .values({ id: reportId, workspace_id: DEFAULT_WORKSPACE_ID, name: "BQ", owner: null, rev: 1, created_at: now.toISOString(), updated_at: now.toISOString(), json: "{}" })
    .execute();
  const oneTib = 1024 ** 4;
  const input = { reportId, dataSourceId: "ds1", connector: "bigquery", connectionId: null, credentialOwner: "server", target: { tableId: "orders", billingProjectId: null, maxBytesBilled: 1 } };
  const binding = await upsertLiveBinding(db, input, now);
  expect(binding).toMatchObject({ freshnessSeconds: 900, target: input.target });
  expect(typeof binding.revision).toBe("number");

  // Revisions bump in SQL: concurrent refreshes and a billing change each land on their own revision, never the same.
  // Settings merge, so none of them undoes another's.
  const start = binding.revision;
  await Promise.all([
    db.transaction().execute((trx) => changeLiveBinding(trx, reportId, "ds1", { target: { location: "EU" }, startsRevision: true, synced: true }, now)),
    db.transaction().execute((trx) => changeLiveBinding(trx, reportId, "ds1", { target: { maxBytesBilled: oneTib } }, now)),
    db.transaction().execute((trx) => changeLiveBinding(trx, reportId, "ds1", { target: { billingProjectId: "billing-proj" }, startsRevision: true }, now)),
  ]);
  const changed = (await getLiveBinding(db, reportId, "ds1"))!;
  expect(changed).toMatchObject({ revision: start + 2, target: { tableId: "orders", location: "EU", maxBytesBilled: oneTib, billingProjectId: "billing-proj" } });
  expect(await getBindingOf(db, "postgres", reportId, "ds1")).toBeNull();
  // Connecting again without naming a cost cap keeps the one saved by then, and an explicit one replaces it.
  const again = await upsertLiveBinding(db, { ...input, keep: ["maxBytesBilled"] }, now);
  expect(again.target).toEqual({ tableId: "orders", billingProjectId: null, maxBytesBilled: oneTib });
  const reset = await upsertLiveBinding(db, input, now);
  expect(reset.target).toEqual(input.target);
  binding.revision = reset.revision;
  expect(binding.revision).toBe(start + 4);

  const key = { reportId, dataSourceId: "ds1", bindingRevision: binding.revision, sqlHash: hashLiveSql("SELECT 1"), freshnessSeconds: 900 };
  const result = { columns: ["n"], rows: [[42]] };
  expect(await putCachedLiveResult(db, { ...key, result, bytesProcessed: 5 * oneTib }, now)).toBe(true);
  expect(await getCachedLiveResult(db, key, now)).toEqual(result);
  const large = { columns: ["__cells"], rows: [["1:123|2:456".repeat(200_000)]] };
  expect(await putCachedLiveResult(db, { ...key, result: large, bytesProcessed: null }, now)).toBe(true);
  expect(await getCachedLiveResult(db, key, now)).toEqual(large);
  const batch = await getCachedLiveResults(db, { ...key, sqlHashes: [key.sqlHash] }, now);
  expect(batch.get(key.sqlHash)?.result).toEqual(large);
  // Not for another revision, and not once expired (then pruned).
  expect(await getCachedLiveResult(db, { ...key, bindingRevision: binding.revision + 1 }, now)).toBeNull();
  const later = new Date(now.getTime() + 901_000);
  expect(await getCachedLiveResult(db, key, later)).toBeNull();
  await pruneExpiredLiveCache(db, later);
  expect(await db.selectFrom("live_query_cache").selectAll().where("report_id", "=", reportId).execute()).toEqual([]);

  // The cache goes with its binding, and the binding with its report.
  await putCachedLiveResult(db, { ...key, result, bytesProcessed: null }, later);
  await db.deleteFrom("live_bindings").where("report_id", "=", reportId).execute();
  expect(await db.selectFrom("live_query_cache").selectAll().where("report_id", "=", reportId).execute()).toEqual([]);
  await upsertLiveBinding(db, input, now);
  await db.deleteFrom("reports").where("id", "=", reportId).execute();
  return getLiveBinding(db, reportId, "ds1");
}

const dirs: string[] = [];
const open: Database[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((d) => d.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function openTemp() {
  const dir = mkdtempSync(join(tmpdir(), "querycast-db-"));
  dirs.push(dir);
  const database = await openDatabase({ kind: "sqlite", path: join(dir, "x", "querycast.db") });
  open.push(database);
  return database;
}

describe("selecting the database", () => {
  it("defaults to a SQLite file in the data dir", () => {
    expect(selectDatabase({ databaseUrl: null, dataDir: "/srv/data" })).toEqual({ kind: "sqlite", path: "/srv/data/querycast.db" });
  });
  it("selects Postgres from a postgres:// URL", () => {
    expect(selectDatabase({ databaseUrl: "postgres://u:p@db/qc", dataDir: "/srv/data" })).toEqual({ kind: "postgres", url: "postgres://u:p@db/qc" });
    expect(selectDatabase({ databaseUrl: "postgresql://db/qc", dataDir: "." }).kind).toBe("postgres");
  });
  it("takes any other URL as a SQLite file path", () => {
    expect(selectDatabase({ databaseUrl: "sqlite:///var/qc.db", dataDir: "." })).toEqual({ kind: "sqlite", path: "/var/qc.db" });
    expect(selectDatabase({ databaseUrl: "/var/qc.db", dataDir: "." })).toEqual({ kind: "sqlite", path: "/var/qc.db" });
  });
});

describe("the SQLite database", () => {
  it("runs migrations on open and creates the default workspace", async () => {
    const { db } = await openTemp();
    const workspaces = await db.selectFrom("workspaces").selectAll().execute();
    expect(workspaces.map((w) => w.id)).toEqual([DEFAULT_WORKSPACE_ID]);
  });

  it("opens the same file again without migrating twice", async () => {
    const first = await openTemp();
    await first.close();
    open.length = 0;
    const again = await openDatabase({ kind: "sqlite", path: join(dirs[0]!, "x", "querycast.db") });
    open.push(again);
    expect(await again.db.selectFrom("workspaces").selectAll().execute()).toHaveLength(1);
  });

  it("runs with WAL, foreign keys on and a busy timeout", async () => {
    const { db } = await openTemp();
    const pragma = async (name: string) => (await sql<Record<string, unknown>>`${sql.raw(`PRAGMA ${name}`)}`.execute(db)).rows[0]!;
    expect(Object.values(await pragma("journal_mode"))).toEqual(["wal"]);
    expect(Object.values(await pragma("foreign_keys"))).toEqual([1]);
    expect(Object.values(await pragma("busy_timeout"))).toEqual([5000]);
  });

  it("enforces foreign keys: a file cannot belong to a missing report", async () => {
    const { db } = await openTemp();
    await db.insertInto("blobs").values({ workspace_id: DEFAULT_WORKSPACE_ID, sha256: "a".repeat(64), size: 0, kind: "file", created_at: new Date().toISOString() }).execute();
    await expect(
      db
        .insertInto("report_files")
        .values({
          workspace_id: DEFAULT_WORKSPACE_ID,
          report_id: "nope",
          file_id: "f",
          name: "n",
          type: "t",
          size: 0,
          sha256: "a".repeat(64),
          created_at: new Date().toISOString(),
        })
        .execute(),
    ).rejects.toThrow();
  });

  it("enforces foreign keys: a file cannot point at bytes no blob row records", async () => {
    const { db } = await openTemp();
    const now = new Date().toISOString();
    await db.insertInto("reports").values({ id: "r", workspace_id: DEFAULT_WORKSPACE_ID, name: "r", owner: null, rev: 1, created_at: now, updated_at: now, json: "{}" }).execute();
    await expect(
      db
        .insertInto("report_files")
        .values({ workspace_id: DEFAULT_WORKSPACE_ID, report_id: "r", file_id: "f", name: "n", type: "t", size: 0, sha256: "b".repeat(64), created_at: now })
        .execute(),
    ).rejects.toThrow();
  });

  it("rolls a transaction back when it throws", async () => {
    const { db } = await openTemp();
    await expect(
      db.transaction().execute(async (trx) => {
        await trx.insertInto("workspaces").values({ id: "w2", name: "Two", created_at: "2026-01-01T00:00:00.000Z" }).execute();
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await db.selectFrom("workspaces").select("id").execute()).toHaveLength(1);
  });

  it("migrates a SQLite database through migrateDatabase and is idempotent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "querycast-db-"));
    dirs.push(dir);
    const target = { kind: "sqlite" as const, path: join(dir, "x", "querycast.db") };
    expect(await migrateDatabase(target)).toEqual([
      "001_library",
      "002_blobs",
      "003_report_versions",
      "004_blob_refs",
      "005_users_memberships",
      "006_share_links",
      "007_report_grants",
      "008_share_link_tokens",
      "009_google_credentials",
      "010_sheet_bindings",
      "011_google_pending_credentials",
      "012_google_credential_scopes",
      "013_bigquery_bindings_and_cache",
      "014_suspensions_and_takedowns",
      "015_report_version_authors",
      "016_postgres_sources",
      "017_report_blobs",
      "018_storage_counts",
      "019_gc_schedule",
      "020_share_link_embed",
      "021_live_connectors",
      "022_ai_connections",
      "023_saved_sources",
    ]);
    expect(await migrateDatabase(target)).toEqual([]);

    const database = await openDatabase(target, { migrate: "new-only" });
    open.push(database);
    const workspaces = await database.db.selectFrom("workspaces").selectAll().execute();
    expect(workspaces.map((w) => w.id)).toEqual([DEFAULT_WORKSPACE_ID]);

    // Commands other than the server set up a new database but never upgrade one older servers may be using.
    const behind = { kind: "sqlite" as const, path: join(dir, "behind.db") };
    const old = await openDatabase(behind, { migrate: false });
    await migrateToLatest(old.db, "012_google_credential_scopes");
    await old.close();
    await expect(openDatabase(behind, { migrate: "new-only" })).rejects.toThrow(/missing migrations \(013_bigquery_bindings_and_cache, 014_suspensions_and_takedowns, 015_report_version_authors, 016_postgres_sources, 017_report_blobs, 018_storage_counts, 019_gc_schedule, 020_share_link_embed, 021_live_connectors, 022_ai_connections, 023_saved_sources\)\. Start the server or run `querycast migrate`/);
  });

  it("012_google_credential_scopes backfills existing google_credentials and google_pending_credentials rows", async () => {
    const database = await openDatabase({ kind: "sqlite", path: ":memory:" }, { migrate: false });
    open.push(database);
    await migrateToLatest(database.db, "011_google_pending_credentials");
    const now = "2026-12-06T00:00:00.000Z";
    await sql`
      insert into google_credentials (user_id, google_sub, google_email, ciphertext, revision, status, connected_at, last_used_at)
      values ('server', 'g-1', 'ada@example.com', 'v1.sealed', 1, 'active', ${now}, ${now})
    `.execute(database.db);
    await sql`
      insert into google_pending_credentials (user_id, google_sub, google_email, ciphertext, created_at)
      values ('server', 'g-2', 'grace@example.com', 'v1.pending', ${now})
    `.execute(database.db);

    expect(await migrateToLatest(database.db)).toEqual([
      "012_google_credential_scopes",
      "013_bigquery_bindings_and_cache",
      "014_suspensions_and_takedowns",
      "015_report_version_authors",
      "016_postgres_sources",
      "017_report_blobs",
      "018_storage_counts",
      "019_gc_schedule",
      "020_share_link_embed",
      "021_live_connectors",
      "022_ai_connections",
      "023_saved_sources",
    ]);
    const expected = formatScopes(CONNECT_SCOPES);
    const cred = await database.db.selectFrom("google_credentials").select("scopes").where("user_id", "=", "server").executeTakeFirstOrThrow();
    const pending = await database.db.selectFrom("google_pending_credentials").select("scopes").where("user_id", "=", "server").executeTakeFirstOrThrow();
    expect(cred.scopes).toBe(expected);
    expect(pending.scopes).toBe(expected);
  });

  it("017_report_blobs gives each report what it, its versions, its files and its sheets already use", async () => {
    const database = await openDatabase({ kind: "sqlite", path: ":memory:" }, { migrate: false });
    open.push(database);
    await migrateToLatest(database.db, "016_postgres_sources");
    const now = "2026-12-06T00:00:00.000Z";
    const ws = DEFAULT_WORKSPACE_ID;
    const run = (query: ReturnType<typeof sql>) => query.execute(database.db);
    for (const id of ["r1", "r2"]) {
      await run(sql`insert into reports (id, workspace_id, name, rev, created_at, updated_at, json) values (${id}, ${ws}, ${id}, 1, ${now}, ${now}, '{}')`);
    }
    for (const sha of ["saved", "version", "file", "sheet", "unused"]) {
      await run(sql`insert into blobs (workspace_id, sha256, size, kind, created_at) values (${ws}, ${sha}, 1, 'snapshot', ${now})`);
    }
    await run(sql`insert into report_versions (id, workspace_id, report_id, rev, kind, created_at, json) values ('v1', ${ws}, 'r1', 1, 'edit', ${now}, '{}')`);
    for (const [kind, owner, sha] of [["report", "r1", "saved"], ["version", "v1", "version"], ["version", "v1", "saved"], ["report", "r1", "collected"]]) {
      await run(sql`insert into blob_refs (workspace_id, owner_kind, owner_id, sha256) values (${ws}, ${kind}, ${owner}, ${sha})`);
    }
    await run(sql`insert into report_files (workspace_id, report_id, file_id, name, type, size, sha256, created_at) values (${ws}, 'r2', 'f', 'f', '', 1, 'file', ${now})`);
    await run(sql`
      insert into sheet_bindings (id, workspace_id, report_id, data_source_id, credential_user_id, file_id, sheet_id, revision, snapshot_hash, failure_count, status, created_at, updated_at)
      values ('b', ${ws}, 'r2', 'ds', 'server', 'f', 0, 1, 'sheet', 0, 'active', ${now}, ${now})
    `);

    await migrateToLatest(database.db);
    const rows = await database.db.selectFrom("report_blobs").select(["report_id", "sha256"]).orderBy("report_id").orderBy("sha256").execute();
    expect(rows.map((row) => `${row.report_id} ${row.sha256}`)).toEqual(["r1 saved", "r1 version", "r2 file", "r2 sheet"]);
  });

  it("018_storage_counts cleans stale report_files and advisory blob_refs for pre-existing bound sheets", async () => {
    const database = await openDatabase({ kind: "sqlite", path: ":memory:" }, { migrate: false });
    open.push(database);
    await migrateToLatest(database.db, "017_report_blobs");
    const now = "2026-12-06T00:00:00.000Z";
    const ws = DEFAULT_WORKSPACE_ID;
    const oldSha = "a".repeat(64);
    const curSha = "b".repeat(64);
    const imgSha = "c".repeat(64);
    const json = JSON.stringify({
      dataSources: [{ id: "ds1", snapshot: { hash: oldSha } }],
      pages: [{ widgets: [{ kind: "image", image: { fileId: "img1" } }] }],
    });
    const run = (query: ReturnType<typeof sql>) => query.execute(database.db);
    await run(sql`insert into reports (id, workspace_id, name, rev, created_at, updated_at, json) values ('r1', ${ws}, 'Sales', 1, ${now}, ${now}, ${json})`);
    for (const [sha, kind] of [[oldSha, "snapshot"], [curSha, "snapshot"], [imgSha, "image"]] as const) {
      await run(sql`insert into blobs (workspace_id, sha256, size, kind, created_at) values (${ws}, ${sha}, 10, ${kind}, ${now})`);
      await run(sql`insert into report_blobs (workspace_id, report_id, sha256) values (${ws}, 'r1', ${sha})`);
    }
    await run(sql`insert into report_files (workspace_id, report_id, file_id, name, type, size, sha256, created_at) values (${ws}, 'r1', 'ds1', 'sheet.parquet', 'application/vnd.apache.parquet', 10, ${oldSha}, ${now})`);
    await run(sql`insert into report_files (workspace_id, report_id, file_id, name, type, size, sha256, created_at) values (${ws}, 'r1', 'img1', 'logo.png', 'image/png', 10, ${imgSha}, ${now})`);
    await run(sql`insert into blob_refs (workspace_id, owner_kind, owner_id, sha256) values (${ws}, 'report', 'r1', ${oldSha})`);
    await run(sql`insert into blob_refs (workspace_id, owner_kind, owner_id, sha256) values (${ws}, 'report', 'r1', ${imgSha})`);
    await run(sql`
      insert into sheet_bindings (id, workspace_id, report_id, data_source_id, credential_user_id, file_id, sheet_id, revision, snapshot_hash, failure_count, status, created_at, updated_at)
      values ('b1', ${ws}, 'r1', 'ds1', 'server', 'f', 0, 1, ${curSha}, 0, 'active', ${now}, ${now})
    `);

    await migrateToLatest(database.db);
    expect(await database.db.selectFrom("report_files").select("file_id").execute()).toEqual([{ file_id: "img1" }]);
    expect(await database.db.selectFrom("blob_refs").select("sha256").where("owner_kind", "=", "report").execute()).toEqual([{ sha256: imgSha }]);
  });

  it("021_live_connectors keeps every binding and its settings, and saved connections still open", async () => {
    const database = await openDatabase({ kind: "sqlite", path: ":memory:" }, { migrate: false });
    open.push(database);
    await migrateToLatest(database.db, "020_share_link_embed");
    const run = (query: ReturnType<typeof sql>) => query.execute(database.db);
    const now = "2026-12-06T00:00:00.000Z";
    const cipher = createAesGcmCipher(new Uint8Array(32).fill(7));
    const details = { host: "db.example.com", password: "s3cret" };
    // The text 0.8.0 and earlier sealed connections with.
    const secret = cipher.encrypt(JSON.stringify(details), "querycast-postgres:3:ada:conn1");
    await run(sql`insert into reports (id, workspace_id, name, rev, created_at, updated_at, json) values ('r1', ${DEFAULT_WORKSPACE_ID}, 'R', 1, ${now}, ${now}, '{}')`);
    await run(sql`insert into postgres_connections (id, owner, secret, created_at, updated_at) values ('conn1', 'ada', ${secret}, ${now}, ${now})`);
    await run(sql`
      insert into postgres_bindings (report_id, data_source_id, connection_id, credential_owner, schema_name, table_name, freshness_seconds, revision, created_at, updated_at)
      values ('r1', 'pg', 'conn1', 'ada', 'public', 'orders', 0, 41, ${now}, ${now})
    `);
    await run(sql`
      insert into bigquery_bindings (report_id, data_source_id, credential_owner, project_id, dataset_id, table_id, billing_project_id, location, max_bytes_billed, freshness_seconds, revision, last_error_reason, last_error_at, created_at, updated_at)
      values ('r1', 'bq', 'ada', 'proj', 'sales', 'orders', 'billing', 'EU', ${10_737_418_240}, 3600, 7, 'account_replaced', ${now}, ${now}, ${now})
    `);

    await migrateToLatest(database.db);
    expect(await getLiveBinding(database.db, "r1", "pg")).toMatchObject({
      connector: "postgres",
      connectionId: "conn1",
      credentialOwner: "ada",
      target: { schema: "public", table: "orders" },
      freshnessSeconds: 0,
      revision: 41,
    });
    expect(await getLiveBinding(database.db, "r1", "bq")).toMatchObject({
      connector: "bigquery",
      connectionId: null,
      target: { projectId: "proj", datasetId: "sales", tableId: "orders", billingProjectId: "billing", location: "EU", maxBytesBilled: 10_737_418_240 },
      freshnessSeconds: 3600,
      revision: 7,
      lastErrorReason: "account_replaced",
    });
    const connections = createConnectionStore(database.db, cipher, "postgres", (raw) => raw as typeof details);
    expect((await connections.get("conn1"))?.details).toEqual(details);
  });

  it("live bindings and their cache work through the store, and go with their report", async () => {
    const { db } = await openTemp();
    expect(await exerciseLiveTables(db, "r_live")).toBeNull();
  });

  it("attempts to connect when given a Postgres URL instead of rejecting as unsupported", async () => {
    let error: unknown;
    try {
      await openDatabase({ kind: "postgres", url: "postgres://querycast:querycast@127.0.0.1:1/nope" });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toMatch(/not available/i);
  });
});

const postgresUrl = process.env.TEST_DATABASE_URL?.trim() || null;

describe.skipIf(!postgresUrl)("the Postgres database", () => {
  const target = { kind: "postgres" as const, url: postgresUrl ?? "" };

  async function resetSchema() {
    const database = await openDatabase(target, { migrate: false });
    try {
      const tables = await sql<{ tablename: string }>`
        select tablename from pg_tables where schemaname = current_schema()
      `.execute(database.db);
      for (const { tablename } of tables.rows) {
        await sql.raw(`drop table if exists "${tablename.replaceAll('"', '""')}" cascade`).execute(database.db);
      }
    } finally {
      await database.close();
    }
  }

  it("applies migrations via migrateDatabase, is idempotent, and creates the default workspace", async () => {
    await resetSchema();
    expect(await migrateDatabase(target)).toEqual([
      "001_library",
      "002_blobs",
      "003_report_versions",
      "004_blob_refs",
      "005_users_memberships",
      "006_share_links",
      "007_report_grants",
      "008_share_link_tokens",
      "009_google_credentials",
      "010_sheet_bindings",
      "011_google_pending_credentials",
      "012_google_credential_scopes",
      "013_bigquery_bindings_and_cache",
      "014_suspensions_and_takedowns",
      "015_report_version_authors",
      "016_postgres_sources",
      "017_report_blobs",
      "018_storage_counts",
      "019_gc_schedule",
      "020_share_link_embed",
      "021_live_connectors",
      "022_ai_connections",
      "023_saved_sources",
    ]);
    expect(await migrateDatabase(target)).toEqual([]);

    const database = await openDatabase(target);
    open.push(database);
    expect(database.dialect).toBe("postgres");
    const workspaces = await database.db.selectFrom("workspaces").selectAll().execute();
    expect(workspaces.map((w) => w.id)).toEqual([DEFAULT_WORKSPACE_ID]);
  });

  it("enforces foreign keys on files and blobs, and rolls back failed transactions", async () => {
    await migrateDatabase(target);
    const database = await openDatabase(target);
    open.push(database);
    const { db } = database;
    const now = new Date().toISOString();

    await db.deleteFrom("reports").execute();
    await db.deleteFrom("blobs").execute();
    const file = (report_id: string, sha256: string) => ({
      workspace_id: DEFAULT_WORKSPACE_ID,
      report_id,
      file_id: "f",
      name: "n",
      type: "application/octet-stream",
      size: 0,
      sha256,
      created_at: now,
    });

    // A file cannot belong to a missing report, nor point at bytes no blob row records.
    await db.insertInto("blobs").values({ workspace_id: DEFAULT_WORKSPACE_ID, sha256: "a".repeat(64), size: 0, kind: "file", created_at: now }).execute();
    await expect(db.insertInto("report_files").values(file("missing-report", "a".repeat(64))).execute()).rejects.toThrow();
    await db
      .insertInto("reports")
      .values({ id: "pg-file-test", workspace_id: DEFAULT_WORKSPACE_ID, name: "Files", owner: null, rev: 1, created_at: now, updated_at: now, json: "{}" })
      .execute();
    await expect(db.insertInto("report_files").values(file("pg-file-test", "b".repeat(64))).execute()).rejects.toThrow();
    await db.insertInto("report_files").values(file("pg-file-test", "a".repeat(64))).execute();
    const row = await db.selectFrom("report_files").select("sha256").where("report_id", "=", "pg-file-test").executeTakeFirstOrThrow();
    expect(row.sha256).toBe("a".repeat(64));

    await expect(
      db.transaction().execute(async (trx) => {
        await trx.insertInto("workspaces").values({ id: "w-rollback", name: "Two", created_at: now }).execute();
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await db.selectFrom("workspaces").where("id", "=", "w-rollback").selectAll().execute()).toEqual([]);

    await db.deleteFrom("reports").where("id", "=", "pg-file-test").execute();
    await db.deleteFrom("blobs").execute();
  });

  it("live bindings and their cache work through the store as they do on SQLite", async () => {
    await migrateDatabase(target);
    const database = await openDatabase(target);
    open.push(database);
    await database.db.deleteFrom("reports").where("id", "=", "pg-bq-test").execute();
    expect(await exerciseLiveTables(database.db, "pg-bq-test")).toBeNull();
  });
});
