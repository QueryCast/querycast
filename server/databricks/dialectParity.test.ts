import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { validateDatabricksConnection, type DatabricksConnectionInput } from "../../src/data/databricks";
import { databricksDialect, databricksTablePath } from "../../src/query/databricksDialect";
import { describeParity, PARITY_COLUMNS, PARITY_ROWS, type ParityEngine } from "../test/dialectParity";
import { createDatabricksClient, type DatabricksClient } from "./client";

/**
 * Runs only against a real workspace. The principal needs CREATE TABLE in `TEST_DATABRICKS_SCHEMA` (`catalog.schema`),
 * besides what a connection needs, and a secret with full access to the `sql` scope.
 */
const { TEST_DATABRICKS_HOST, TEST_DATABRICKS_WAREHOUSE_ID, TEST_DATABRICKS_CLIENT_ID, TEST_DATABRICKS_CLIENT_SECRET, TEST_DATABRICKS_SCHEMA } = process.env;

function connectionFromEnv(): DatabricksConnectionInput {
  const parsed = validateDatabricksConnection({
    host: TEST_DATABRICKS_HOST,
    warehouseId: TEST_DATABRICKS_WAREHOUSE_ID,
    clientId: TEST_DATABRICKS_CLIENT_ID,
    clientSecret: TEST_DATABRICKS_CLIENT_SECRET,
  });
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.connection;
}

const COLUMN_TYPES: ParityEngine["columnTypes"] = {
  id: "INT",
  region: "STRING",
  code: "STRING",
  qty: "SMALLINT",
  units: "INT",
  price: "DECIMAL(12,2)",
  ratio: "DOUBLE",
  wide: "BIGINT",
  single: "FLOAT",
  active: "BOOLEAN",
  day: "DATE",
  at: "TIMESTAMP",
  civil: "TIMESTAMP_NTZ",
};

describe.skipIf(!TEST_DATABRICKS_HOST)("Databricks on a real workspace", () => {
  const [catalog = "", schema = ""] = (TEST_DATABRICKS_SCHEMA ?? "").split(".");
  const ref = { catalog, schema, table: "querycast_parity" };
  const table = TEST_DATABRICKS_HOST ? databricksTablePath(ref) : "";
  let connection: DatabricksConnectionInput;
  let client: DatabricksClient;

  async function api(scope: string, method: "GET" | "POST", path: string, body?: object) {
    const token = await fetch(`https://${connection.host}/oidc/v1/token`, {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${connection.clientId}:${connection.clientSecret}`)}` },
      body: new URLSearchParams({ grant_type: "client_credentials", scope }),
    });
    const { access_token } = (await token.json()) as { access_token: string };
    const response = await fetch(`https://${connection.host}/api/2.0/sql/statements${path}`, {
      method,
      headers: { authorization: `Bearer ${access_token}` },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { httpStatus: response.status, ...((await response.json()) as { status?: { state: string; error?: { message: string } } }) };
  }
  const execute = (statement: string, scope = "sql") =>
    api(scope, "POST", "", { statement, warehouse_id: connection.warehouseId, wait_timeout: "50s", on_wait_timeout: "CANCEL" });
  async function admin(statement: string) {
    const { status, httpStatus } = await execute(statement);
    if (status?.state !== "SUCCEEDED") throw new Error(`HTTP ${httpStatus}, ${status?.state}: ${status?.error?.message}`);
  }

  beforeAll(async () => {
    connection = connectionFromEnv();
    client = createDatabricksClient();
    const literal = (value: string | number | boolean | null) => (value === null ? "NULL" : typeof value === "string" ? databricksDialect.literal(value) : `'${value}'`);
    const rows = PARITY_ROWS.map((row) => `(${PARITY_COLUMNS.map((id) => `CAST(${literal(row[id])} AS ${COLUMN_TYPES[id]})`).join(", ")})`);
    await admin(`DROP TABLE IF EXISTS ${table}`);
    await admin(`CREATE TABLE ${table} AS SELECT * FROM VALUES ${rows.join(", ")} AS t(${PARITY_COLUMNS.join(", ")})`);
  });

  afterAll(async () => {
    await client?.close();
    if (connection) await admin(`DROP TABLE IF EXISTS ${table}`);
  });

  it("lists and describes the table", async () => {
    expect(await client.listTables("parity", connection)).toContainEqual({ catalog, schema, name: ref.table, kind: "table" });
    const { fields, skipped } = await client.describeTable("parity", connection, ref);
    expect(fields.map((f) => [f.id, f.nativeType])).toEqual(PARITY_COLUMNS.map((id) => [id, COLUMN_TYPES[id].replace(/\(.*/, "")]));
    expect(skipped).toEqual([]);
  });

  it("can't write with the token statements start with", async () => {
    expect((await execute("SELECT 1", "sql:restricted-query")).status?.state).toBe("SUCCEEDED");
    expect((await execute(`DELETE FROM ${table}`, "sql:restricted-query")).status?.state).not.toBe("SUCCEEDED");
    expect((await client.run("parity", connection, `SELECT count(*) FROM ${table}`).result).rows).toEqual([[PARITY_ROWS.length]]);
  });

  it("really stops a cancelled statement", async () => {
    const { promise: running, resolve: seen } = Promise.withResolvers<string>();
    const { promise: cancelled, resolve: cancelSent } = Promise.withResolvers<number>();
    const watched = createDatabricksClient({
      async fetch(url, init) {
        const response = await fetch(url, init);
        const id = /\/statements\/([^/]+)$/.exec(url)?.[1];
        if (id) seen(id);
        if (url.endsWith("/cancel")) cancelSent(response.status);
        return response;
      },
    });
    const query = watched.run("parity", connection, "SELECT sum(a.id * b.id) FROM range(10000000) a CROSS JOIN range(10000000) b");
    const outcome = query.result.then(() => "finished", (error: { kind: string }) => error.kind);
    const id = await running;
    query.cancel();
    expect(await outcome).toBe("cancelled");
    expect(await cancelled).toBe(200);
    await watched.close();
    let state: string | undefined = "RUNNING";
    // oxlint-disable-next-line querycast/no-polling-loop-in-tests -- Bun has no expect.poll, and only asking Databricks says when a statement stopped
    while (state === "RUNNING" || state === "PENDING") state = (await api("sql", "GET", `/${id}`)).status?.state;
    expect(state).toBe("CANCELED");
  });

  it("explains a missing table and a result past the API's own limit", async () => {
    const kind = (sql: string) => client.run("parity", connection, sql).result.then(() => "finished", (error: { kind: string }) => error.kind);
    expect(await kind(`SELECT 1 FROM ${databricksTablePath({ ...ref, table: "querycast_no_such_table" })}`)).toBe("not_found");
    expect(await kind("SELECT repeat(uuid(), 200) FROM range(10000)")).toBe("too_large");
  });

  describeParity({
    kind: "databricks",
    dialect: databricksDialect,
    columnTypes: COLUMN_TYPES,
    table,
    query: (sql) => client.run("parity", connection, sql).result,
    unordered: [
      "comparison: the current period's top categories, previous year",
      "comparison: a limited line by week, previous year",
      "comparison: a limited line by plain timestamp, previous year",
      "comparison: a limited line by plain date, previous year",
    ],
  });
});
