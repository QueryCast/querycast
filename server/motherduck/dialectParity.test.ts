import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import type { MotherduckConnectionInput } from "../../src/data/motherduck";
import type { LiveTableRef } from "../../src/document/types";
import { motherduckDialect, motherduckTablePath } from "../../src/query/motherduckDialect";
import { quoteIdent, sqlLiteral } from "../../src/query/sqlValues";
import { coalesceLiveSql } from "../live/coalesce";
import { describeParity, field, PARITY_COLUMNS, PARITY_ROWS, runOnEngine, type ParityEngine } from "../test/dialectParity";
import { FAKE_HOST, FAKE_TOKEN, startFakeMotherduck, type FakeMotherduck } from "../test/fakeMotherduck";
import { createMotherduckPools, describeRelation, listRelations, type MotherduckPools } from "./client";

/**
 * Runs on a DuckDB behind a stand-in for the endpoint, and on a real account when all three are set:
 * TEST_MOTHERDUCK_HOST, TEST_MOTHERDUCK_DATABASE (a database this may create and drop a schema in) and
 * TEST_MOTHERDUCK_TOKEN (read/write). TEST_MOTHERDUCK_READ_TOKEN (read scaling) runs the queries, when set. A real
 * account needs `bun test --timeout 120000`.
 */
const { TEST_MOTHERDUCK_HOST: host, TEST_MOTHERDUCK_DATABASE: database, TEST_MOTHERDUCK_TOKEN: token, TEST_MOTHERDUCK_READ_TOKEN: readToken } = process.env;
const real = host && database && token ? { host, database, token } : null;

const SCHEMA = "querycast_test_parity";
const COLUMN_TYPES: ParityEngine["columnTypes"] = {
  id: "INTEGER",
  region: "VARCHAR",
  code: "VARCHAR",
  qty: "SMALLINT",
  units: "INTEGER",
  price: "DECIMAL(12,2)",
  ratio: "DOUBLE",
  wide: "BIGINT",
  single: "FLOAT",
  active: "BOOLEAN",
  day: "DATE",
  at: "TIMESTAMP WITH TIME ZONE",
  civil: "TIMESTAMP",
};

describe(`MotherDuck dialect parity, on ${real ? "a real account" : "a local DuckDB"}`, () => {
  let fake: FakeMotherduck | null = null;
  let pools: MotherduckPools;
  let connection: MotherduckConnectionInput;
  const at = (table: string): LiveTableRef => ({ catalog: real?.database ?? "memory", schema: SCHEMA, table });
  const pathOf = (table: string) => motherduckTablePath(at(table));
  const query = (sql: string) => pools.run("parity", connection, sql).result;
  const engine: ParityEngine = { kind: "motherduck", dialect: motherduckDialect, columnTypes: COLUMN_TYPES, table: pathOf("t"), query };

  async function admin(statements: string[], password = token) {
    if (!real) {
      for (const sql of statements) await fake!.exec(sql);
      return;
    }
    const client = new pg.Client({ host: real.host, port: 5432, user: "postgres", password, database: "md:", options: "--session_name=querycast", ssl: { rejectUnauthorized: true } });
    await client.connect();
    try {
      for (const sql of statements) await client.query(sql);
    } finally {
      await client.end();
    }
  }
  const schema = `${quoteIdent(real?.database ?? "memory")}.${SCHEMA}`;

  beforeAll(async () => {
    if (!real) fake = await startFakeMotherduck();
    connection = { name: "Parity", host: real?.host ?? FAKE_HOST, token: real ? (readToken ?? real.token) : FAKE_TOKEN };
    pools = createMotherduckPools(fake ? { privateNetworks: "allow", port: fake.port, ca: fake.ca, resolve: async () => ["127.0.0.1"] } : { privateNetworks: "deny" });
    await admin([
      `DROP SCHEMA IF EXISTS ${schema} CASCADE`,
      `CREATE SCHEMA ${schema}`,
      `CREATE TABLE ${schema}.t (${PARITY_COLUMNS.map((id) => `"${id}" ${COLUMN_TYPES[id]}`).join(", ")})`,
      `INSERT INTO ${schema}.t VALUES ${PARITY_ROWS.map((row) => `(${PARITY_COLUMNS.map((id) => (row[id] == null ? "NULL" : sqlLiteral(row[id]!))).join(", ")})`).join(", ")}`,
      `CREATE TABLE ${schema}.exact (big BIGINT, amount DECIMAL(20,2), huge HUGEINT, unsigned UBIGINT, day DATE, tags VARCHAR[], pair STRUCT(a INTEGER), raw BLOB, "Odd ""name.x" UUID, size ENUM('small', 'large'), tiny UTINYINT, moment TIMESTAMP_NS)`,
      `INSERT INTO ${schema}.exact VALUES (9007199254740992, 100000000000000000.01, 5, 1, '2024-01-01', ['a'], {a: 1}, 'x', '6e8bc430-9c3a-11d9-9669-0800200c9a66', 'small', 3, '2024-01-01 10:00:00'), (9007199254740993, -100000000000000000, 7, 2, '2024-01-02', [], NULL, NULL, NULL, 'large', 4, '2024-01-02 11:00:00')`,
      `CREATE VIEW ${schema}.days AS SELECT day FROM ${schema}.exact`,
      `COMMENT ON COLUMN ${schema}.exact.day IS 'Day of sale'`,
    ]);
    // Read scaling serves a snapshot that trails the writer.
    if (real && readToken) {
      await admin([`CREATE SNAPSHOT OF ${quoteIdent(real.database)}`]);
      await admin(["REFRESH DATABASES"], readToken);
    }
  });

  afterAll(async () => {
    await pools?.close();
    if (real) await admin([`DROP SCHEMA IF EXISTS ${schema} CASCADE`]);
    await fake?.close();
  });

  it("lists tables and views, and reads a table's columns", async () => {
    await pools.withSession("parity", connection, async (session) => {
      const listed = (await listRelations(session)).filter((r) => r.schema === SCHEMA);
      const { catalog } = at("t");
      expect(listed).toEqual([
        { catalog: catalog!, schema: SCHEMA, name: "days", kind: "view" },
        { catalog: catalog!, schema: SCHEMA, name: "exact", kind: "table" },
        { catalog: catalog!, schema: SCHEMA, name: "t", kind: "table" },
      ]);
      const { fields, skipped } = await describeRelation(session, at("exact"));
      expect(fields.map((f) => [f.id, f.type, f.nativeType])).toEqual([
        ["big", "number", "BIGINT"],
        ["amount", "number", "DECIMAL(20,2)"],
        ["huge", "number", "HUGEINT"],
        ["unsigned", "number", "UBIGINT"],
        ["day", "date", "DATE"],
        ['Odd "name.x', "text", "UUID"],
        ["size", "text", "ENUM"],
        ["tiny", "number", "UTINYINT"],
        ["moment", "date", "TIMESTAMP_NS"],
      ]);
      expect(fields.find((f) => f.id === "day")?.description).toBe("Day of sale");
      expect(skipped).toEqual([
        { name: "tags", type: "VARCHAR[]" },
        { name: "pair", type: "STRUCT(a INTEGER)" },
        { name: "raw", type: "BLOB" },
      ]);
      expect((await describeRelation(session, at("days"))).fields.map((f) => f.type)).toEqual(["date"]);
      await expect(describeRelation(session, at("missing"))).rejects.toMatchObject({ message: expect.stringMatching(/does not exist/i) });
    });
  });

  // A local source holds doubles, which can't tell these ids or amounts apart.
  it("keeps a column's own type in formula aggregates", async () => {
    const fields = [
      field("big", "number", { nativeType: "BIGINT" }),
      field("amount", "number", { nativeType: "DECIMAL(20,2)" }),
      field("huge", "number", { nativeType: "HUGEINT" }),
      field("f_ids", "number", { formula: "countDistinct([big])" }),
      field("f_total", "number", { formula: "sum([amount])" }),
      field("f_big", "text", { formula: "text([big])" }),
      field("f_amount", "text", { formula: "text([amount])" }),
      field("f_negated", "text", { formula: "text(-[big])" }),
    ];
    const exact = { ...engine, table: pathOf("exact") };
    const totals = { metrics: [{ fieldId: "f_ids" }, { fieldId: "f_total" }, { fieldId: "huge", agg: "sum" as const }] };
    expect(await runOnEngine(exact, { name: "exact", widget: { query: totals } }, fields)).toMatchObject({ main: { rows: [[2, 0.01, 12]] } });
    const dimensions = [{ fieldId: "f_big" }, { fieldId: "f_amount" }, { fieldId: "f_negated" }];
    expect(await runOnEngine(exact, { name: "exact text", widget: { query: { dimensions, sort: [{ column: "d0", dir: "asc" }] } } }, fields)).toMatchObject({
      main: {
        rows: [
          ["9007199254740992", "100000000000000000.01", "-9007199254740992"],
          ["9007199254740993", "-100000000000000000", "-9007199254740993"],
        ],
      },
    });
  });

  it("filters and sorts a UUID or ENUM as text, and reads the other types as a local source would", async () => {
    const id = 'Odd "name.x';
    const fields = [
      field(id, "text", { nativeType: "UUID" }),
      field("size", "text", { nativeType: "ENUM" }),
      field("tiny", "number", { nativeType: "UTINYINT" }),
      field("moment", "date", { nativeType: "TIMESTAMP_NS" }),
    ];
    const run = (query: Parameters<typeof runOnEngine>[1]["widget"]["query"]) => runOnEngine({ ...engine, table: pathOf("exact") }, { name: "types", widget: { query } }, fields);
    const metrics = [{ fieldId: "tiny", agg: "max" as const }];
    expect(await run({ dimensions: [{ fieldId: "size" }, { fieldId: "moment" }], metrics, sort: [{ column: "d0", dir: "asc" }] })).toMatchObject({
      main: { rows: [["large", "2024-01-02T11:00:00", 4], ["small", "2024-01-01T10:00:00", 3]] },
    });
    const filters = [{ kind: "in" as const, dimension: { fieldId: id }, values: ["6e8bc430-9c3a-11d9-9669-0800200c9a66", "not a uuid"] }];
    expect(await run({ dimensions: [{ fieldId: id }], metrics, filters })).toMatchObject({ main: { rows: [["6e8bc430-9c3a-11d9-9669-0800200c9a66", 3]] } });
  });

  it("groups and filters a FLOAT by the number it shows", async () => {
    const dimension = { fieldId: "single" };
    const query = { dimensions: [dimension], filters: [{ kind: "in" as const, dimension, values: [0.1] }] };
    expect(await runOnEngine(engine, { name: "float", widget: { query } })).toMatchObject({ main: { rows: [[0.1]] } });
  });

  it("gives merged statements the results they have alone, whatever is in their strings", async () => {
    const texts = ["back\\slash", "it's", "'", "\\'", "-- x", "/* x", "*/ ;", '"', "$$", "a, b) FROM t WHERE (1", "Line\nbreak"];
    const statements = texts.flatMap((value) => {
      const from = `FROM ${pathOf("t")} WHERE "region" <> ${motherduckDialect.literal(value)}`;
      return [`SELECT COUNT(*) AS m0 ${from}`, `SELECT SUM("units") AS m0 ${from}`];
    });
    const plans = coalesceLiveSql(statements, { backslashEscapes: false });
    expect(plans).toHaveLength(texts.length);
    for (const plan of plans) {
      const split = plan.split(await query(plan.sql));
      for (const sql of plan.originals) expect(split.get(sql)).toEqual(await query(sql));
    }
  });

  it("refuses writes and a second statement", async () => {
    const t = pathOf("t");
    for (const sql of [`WITH gone AS (DELETE FROM ${t} RETURNING *) SELECT * FROM gone`, `SELECT 1; DROP TABLE ${t}`, `SELECT 1) ; DROP TABLE ${t}; SELECT * FROM (SELECT 1`]) {
      await expect(query(sql)).rejects.toMatchObject({ kind: "invalid_query" });
    }
    await expect(query(`DELETE FROM ${t}`)).rejects.toMatchObject({ kind: "invalid_query" });
    await expect(pools.withSession("parity", connection, (session) => session.query(`DELETE FROM ${t}`))).rejects.toThrow();
    expect((await query(`SELECT COUNT(*) FROM ${t}`)).rows).toEqual([[PARITY_ROWS.length]]);
  });

  it("stops at the row limit, in order", async () => {
    const { rows, truncated } = await query("SELECT range AS n FROM range(20000) ORDER BY n DESC");
    expect([rows.length, rows[0], rows[9999], truncated]).toEqual([10_000, [19_999], [10_000], true]);
  });

  it("stops a running query when it is cancelled", async () => {
    const endless = "SELECT COUNT(*) FROM range(10000000) a, range(10000000) b WHERE a.range + b.range = 7";
    // Opening a connection to a real account takes longer than the round trips below.
    await pools.run("cancel", connection, "SELECT 1").result;
    const running = pools.run("cancel", connection, endless);
    const outcome = running.result.catch((error: unknown) => error);
    if (fake) await fake.reached(endless);
    // Nothing says when a real account has started it: by now it has had several round trips.
    else for (let i = 0; i < 10; i++) await query("SELECT 1");
    running.cancel();
    // The detail is the server's own: without it, the connection was closed on a statement that never stopped.
    expect(await outcome).toMatchObject({ kind: "cancelled", detail: expect.stringMatching(/interrupt|cancel/i) });
  });

  describeParity(engine);
});
