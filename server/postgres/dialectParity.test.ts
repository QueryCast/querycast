import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parsePostgresUrl } from "../../src/data/postgres";
import { postgresDialect, postgresTablePath } from "../../src/query/dialect";
import { describeParity, field, PARITY_COLUMNS, PARITY_ROWS, runOnEngine, type ParityEngine } from "../test/dialectParity";
import { testDatabaseUrl } from "../test/harness";
import { createPostgresPools, type PostgresPools } from "./client";

const SCHEMA = "querycast_test_parity";
const url = testDatabaseUrl()?.startsWith("postgres") ? testDatabaseUrl() : null;

const COLUMN_TYPES: ParityEngine["columnTypes"] = {
  id: "integer",
  region: "text",
  code: "text",
  qty: "smallint",
  units: "integer",
  price: "numeric(12,2)",
  ratio: "double precision",
  wide: "bigint",
  single: "real",
  active: "boolean",
  day: "date",
  at: "timestamp with time zone",
  civil: "timestamp without time zone",
};

describe.skipIf(!url)("PostgreSQL dialect parity", () => {
  let pools: PostgresPools;
  const engine: ParityEngine = {
    kind: "postgres",
    dialect: postgresDialect,
    columnTypes: COLUMN_TYPES,
    table: postgresTablePath(SCHEMA, "t"),
    query(sql) {
      const parsed = parsePostgresUrl(url!);
      if (!parsed.ok) throw new Error(parsed.error);
      return pools.run("parity", { ...parsed.connection, sslmode: "disable" }, sql).result;
    },
  };

  async function admin(statements: (client: pg.Client) => Promise<void>) {
    const client = new pg.Client({ connectionString: url! });
    await client.connect();
    try {
      await statements(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    await admin(async (client) => {
      await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await client.query(`CREATE SCHEMA ${SCHEMA}`);
      await client.query(`CREATE TABLE ${SCHEMA}.t (${PARITY_COLUMNS.map((id) => `"${id}" ${COLUMN_TYPES[id]}`).join(", ")})`);
      await client.query(`CREATE TABLE ${SCHEMA}.exact (big bigint, amount numeric(20,2))`);
      await client.query(`INSERT INTO ${SCHEMA}.exact VALUES (9007199254740992, 100000000000000000.01), (9007199254740993, -100000000000000000)`);
      for (const row of PARITY_ROWS) {
        await client.query(`INSERT INTO ${SCHEMA}.t VALUES (${PARITY_COLUMNS.map((_, i) => `$${i + 1}`).join(", ")})`, PARITY_COLUMNS.map((id) => row[id]));
      }
    });
    pools = createPostgresPools({ privateNetworks: "allow" });
  });

  afterAll(async () => {
    await pools?.close();
    await admin(async (client) => {
      await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    });
  });

  // A local source holds doubles, so this one is PostgreSQL's own: a double can't tell these ids or amounts apart.
  it("keeps a PostgreSQL column's own type in formula aggregates", async () => {
    const exact = { ...engine, table: postgresTablePath(SCHEMA, "exact") };
    const fields = [
      field("big", "number", { nativeType: "bigint" }),
      field("amount", "number", { nativeType: "numeric(20,2)" }),
      field("f_ids", "number", { formula: "countDistinct([big])" }),
      field("f_total", "number", { formula: "sum([amount])" }),
    ];
    const results = await runOnEngine(exact, { name: "exact", widget: { query: { metrics: [{ fieldId: "f_ids" }, { fieldId: "f_total" }] } } }, fields);
    expect(results).toMatchObject({ main: { rows: [[2, 0.01]] } });
    const asText = [
      ...fields,
      field("f_big", "text", { formula: "text([big])" }),
      field("f_amount", "text", { formula: "text([amount])" }),
      field("f_negated", "text", { formula: "text(-[big])" }),
    ];
    const dimensions = [{ fieldId: "f_big" }, { fieldId: "f_amount" }, { fieldId: "f_negated" }];
    const byText = { name: "exact text", widget: { query: { dimensions, sort: [{ column: "d0", dir: "asc" as const }] } } };
    expect(await runOnEngine(exact, byText, asText)).toMatchObject({
      main: {
        rows: [
          ["9007199254740992", "100000000000000000.01", "-9007199254740992"],
          ["9007199254740993", "-100000000000000000", "-9007199254740993"],
        ],
      },
    });
  });

  describeParity(engine);
});
