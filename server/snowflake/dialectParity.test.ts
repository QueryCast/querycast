/**
 * Runs only against a real Snowflake account, named by `TEST_SNOWFLAKE_ACCOUNT`, `_USER`, `_PRIVATE_KEY_FILE`, `_WAREHOUSE`
 * and `_DATABASE` (`_ROLE` is optional). The role needs CREATE SCHEMA on that database. It uses warehouse credits.
 * Run it with `bun test --timeout 60000`: a warehouse takes seconds to resume.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { snowflakeHost, snowflakeName, type SnowflakeConnectionInput } from "../../src/data/snowflake";
import { snowflakeDialect, snowflakeTablePath } from "../../src/query/snowflakeDialect";
import { snowflakeString } from "../../src/query/snowflakeSql";
import { describeParity, field, PARITY_COLUMNS, PARITY_ROWS, runOnEngine, type ParityEngine } from "../test/dialectParity";
import { createSnowflakeClient, readPrivateKey, snowflakeToken } from "./client";

const env = (name: string) => process.env[`TEST_SNOWFLAKE_${name}`]?.trim() ?? "";
const configured = ["ACCOUNT", "USER", "PRIVATE_KEY_FILE", "WAREHOUSE", "DATABASE"].every(env);

const SCHEMA = "QUERYCAST_TEST_PARITY";
const COLUMN_TYPES: ParityEngine["columnTypes"] = {
  id: "NUMBER(38,0)",
  region: "VARCHAR(16777216)",
  code: "VARCHAR(16777216)",
  qty: "NUMBER(5,0)",
  units: "NUMBER(38,0)",
  price: "NUMBER(12,2)",
  ratio: "FLOAT",
  wide: "NUMBER(38,0)",
  single: "FLOAT",
  active: "BOOLEAN",
  day: "DATE",
  at: "TIMESTAMP_TZ(9)",
  civil: "TIMESTAMP_NTZ(9)",
};

describe.skipIf(!configured)("Snowflake dialect parity", () => {
  const client = createSnowflakeClient();
  const database = snowflakeName(env("DATABASE")) || "unset";
  const path = (table: string) => snowflakeTablePath({ catalog: database, schema: SCHEMA, table });
  let connection: SnowflakeConnectionInput;

  /** The client only reads, so the table is made here. */
  async function admin(statement: string): Promise<void> {
    const res = await fetch(`https://${snowflakeHost(connection.account)}/api/v2/statements`, {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: `Bearer ${snowflakeToken(connection)}`,
        "x-snowflake-authorization-token-type": "KEYPAIR_JWT",
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "querycast",
      },
      body: JSON.stringify({ statement, timeout: 60, warehouse: snowflakeName(connection.warehouse), ...(connection.role && { role: snowflakeName(connection.role) }) }),
    });
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  }

  const engine: ParityEngine = {
    kind: "snowflake",
    dialect: snowflakeDialect,
    columnTypes: COLUMN_TYPES,
    table: path("t"),
    query: (sql) => client.run(connection, sql).result,
    // A negative length from a field: a local source gives the text before the start, "AP" of "APAC" here, and Snowflake none.
    differs: { "formula substring([region], -2, [qty] % 4)": (value) => (value === "AP" ? "" : value) },
  };

  beforeAll(async () => {
    const key = readPrivateKey(readFileSync(env("PRIVATE_KEY_FILE"), "utf8"), "");
    if (!key.ok) throw new Error(key.error);
    connection = { account: env("ACCOUNT"), user: env("USER"), privateKey: key.pem, warehouse: env("WAREHOUSE"), role: env("ROLE"), database: env("DATABASE") };
    const schema = `"${database.replaceAll('"', '""')}"."${SCHEMA}"`;
    await admin(`CREATE OR REPLACE TRANSIENT SCHEMA ${schema}`);
    await admin(`CREATE TABLE ${path("t")} (${PARITY_COLUMNS.map((id) => `"${id}" ${COLUMN_TYPES[id]}`).join(", ")})`);
    await admin(`CREATE TABLE ${path("exact")} ("big" NUMBER(38,0), "amount" NUMBER(20,2), "local" TIMESTAMP_LTZ, "clock" TIME, "doc" VARIANT)`);
    // With their formats, so a test user whose own date settings differ proves the dialect doesn't follow them.
    const typed = (id: (typeof PARITY_COLUMNS)[number], value: string | number | boolean | null) => {
      if (value === null) return "NULL";
      if (typeof value !== "string") return `CAST(${value} AS ${COLUMN_TYPES[id]})`;
      if (id === "day") return `TO_DATE('${value}', 'YYYY-MM-DD')`;
      if (id === "at") return `TO_TIMESTAMP_TZ('${value.replace("Z", "+00:00")}', 'AUTO')`;
      if (id === "civil") return `TO_TIMESTAMP_NTZ('${value}', 'AUTO')`;
      return `CAST(${snowflakeString(value)} AS ${COLUMN_TYPES[id]})`;
    };
    // Text to a type isn't allowed in VALUES, so each row is a SELECT.
    const rows = PARITY_ROWS.map((row) => `SELECT ${PARITY_COLUMNS.map((id) => typed(id, row[id])).join(", ")}`);
    await admin(`INSERT INTO ${path("t")} ${rows.join(" UNION ALL ")}`);
    await admin(
      `INSERT INTO ${path("exact")} SELECT 9007199254740992, 100000000000000000.01, TO_TIMESTAMP_LTZ('2024-03-10T07:30:00+00:00', 'AUTO'), '23:01:59'::TIME, NULL ` +
        `UNION ALL SELECT 9007199254740993, -100000000000000000, NULL, NULL, NULL`,
    );
  }, 120_000);

  afterAll(async () => {
    if (connection) await admin(`DROP SCHEMA IF EXISTS "${database.replaceAll('"', '""')}"."${SCHEMA}"`);
  }, 60_000);

  it("lists the tables and reads their columns", async () => {
    const tables = await client.listRelations(connection);
    expect(tables).toContainEqual({ catalog: database, schema: SCHEMA, name: "t", kind: "table" });
    const { fields } = await client.describeRelation(connection, { catalog: database, schema: SCHEMA, table: "t" });
    expect(Object.fromEntries(fields.map((f) => [f.id, f.nativeType]))).toEqual(COLUMN_TYPES);
    const exact = await client.describeRelation(connection, { catalog: database, schema: SCHEMA, table: "exact" });
    expect(exact.skipped).toEqual([{ name: "doc", type: "VARIANT" }]);
    const shown = await client.preview(connection, { catalog: database, schema: SCHEMA, table: "exact" });
    expect(shown.rows).toContainEqual([9007199254740992, 1e17, "2024-03-10T07:30:00", "23:01:59"]);
  });

  it("stops a running statement when it is cancelled", async () => {
    const running = client.run(connection, "SELECT SYSTEM$WAIT(50)");
    const history = `SELECT COUNT(*) AS n FROM TABLE("${database.replaceAll('"', '""')}".INFORMATION_SCHEMA.QUERY_HISTORY_BY_USER()) WHERE QUERY_TEXT = 'SELECT SYSTEM$WAIT(50)' AND EXECUTION_STATUS = 'RUNNING'`;
    // Snowflake does the waiting: long enough for the first statement to start, then to stop.
    const runningAfterWait = async () => {
      await client.run(connection, "SELECT SYSTEM$WAIT(5)").result;
      return (await client.run(connection, history).result).rows[0]![0];
    };
    expect(await runningAfterWait()).toBe(1);
    running.cancel();
    await expect(running.result).rejects.toMatchObject({ kind: "cancelled" });
    expect(await runningAfterWait()).toBe(0);
  });

  // A local source holds doubles, so this one is Snowflake's own: a double can't tell these ids or amounts apart.
  it("keeps a Snowflake column's own type in formula aggregates", async () => {
    const fields = [
      field("big", "number", { nativeType: "NUMBER(38,0)" }),
      field("amount", "number", { nativeType: "NUMBER(20,2)" }),
      field("f_ids", "number", { formula: "countDistinct([big])" }),
      field("f_total", "number", { formula: "sum([amount])" }),
      field("f_big", "text", { formula: "text([big])" }),
      field("f_amount", "text", { formula: "text([amount])" }),
    ];
    const exact = { ...engine, table: path("exact") };
    const totals = await runOnEngine(exact, { name: "exact", widget: { query: { metrics: [{ fieldId: "f_ids" }, { fieldId: "f_total" }] } } }, fields);
    expect(totals).toMatchObject({ main: { rows: [[2, 0.01]] } });
    const byText = { name: "exact text", widget: { query: { dimensions: [{ fieldId: "f_big" }, { fieldId: "f_amount" }], sort: [{ column: "d0", dir: "asc" as const }] } } };
    expect(await runOnEngine(exact, byText, fields)).toMatchObject({
      main: { rows: [["9007199254740992", "100000000000000000.01"], ["9007199254740993", "-100000000000000000"]] },
    });
  });

  describeParity(engine);
});
