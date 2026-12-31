import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sqlserverDialect, sqlserverTablePath } from "../../src/query/sqlserverDialect";
import { describeParity, field, PARITY_COLUMNS, PARITY_ROWS, parityCases, runOnEngine, type ParityEngine } from "../test/dialectParity";
import { sqlserverAdmin, testSqlserverLogin, testSqlserverUrl } from "../test/sqlserver";
import { createSqlserverPools, type SqlserverPools } from "./client";

const SCHEMA = "querycast_test_parity";

/** A binary collation, as text otherwise compares by the database's own rules, which DuckDB doesn't have. */
const EXACT = "COLLATE Latin1_General_100_BIN2";
const COLUMNS: Record<(typeof PARITY_COLUMNS)[number], [nativeType: string, definition: string]> = {
  id: ["int", "int"],
  region: ["nvarchar", `nvarchar(100) ${EXACT}`],
  code: ["varchar", `varchar(100) ${EXACT}`],
  qty: ["smallint", "smallint"],
  units: ["int", "int"],
  price: ["decimal", "decimal(12,2)"],
  ratio: ["float", "float"],
  wide: ["bigint", "bigint"],
  single: ["real", "real"],
  active: ["bit", "bit"],
  day: ["date", "date"],
  at: ["datetimeoffset", "datetimeoffset"],
  civil: ["datetime2", "datetime2"],
};

describe.skipIf(!testSqlserverUrl())("SQL Server dialect parity", async () => {
  // Regular expressions came with SQL Server 2025.
  const [[major] = []] = testSqlserverUrl() ? await sqlserverAdmin(["SELECT CAST(SERVERPROPERTY('ProductMajorVersion') AS INT)"]) : [];
  const names = parityCases().map((c) => c.name);
  let pools: SqlserverPools;
  const engine: ParityEngine = {
    kind: "sqlserver",
    dialect: sqlserverDialect,
    columnTypes: Object.fromEntries(PARITY_COLUMNS.map((id) => [id, COLUMNS[id][0]])) as ParityEngine["columnTypes"],
    table: sqlserverTablePath(SCHEMA, "t"),
    query: (sql) => pools.run("parity", testSqlserverLogin(), sql).result,
    refuses: Object.fromEntries([
      ...[
        "aggregated formula median([ratio]) + median([units]), by group",
        "aggregated formula median([ratio]) + median([units]), over every row",
        "aggregated formula percentile([price], 0.9), by group",
        "aggregated formula percentile([price], 0.9), over every row",
        "table totals with a median",
      ].map((name) => [name, /isn't available on SQL Server sources yet/]),
      ...(Number(major) < 17 ? names.filter((name) => /^(?:formula regex|saved filter: \w+ regex)/.test(name)).map((name) => [name, /need SQL Server 2025 or Azure SQL/]) : []),
    ]),
    // It writes 17 digits in full, where DuckDB has an exponent from 10^16 on.
    differs: { "formula text(1.5 * power(10, 16) + [qty])": (value) => (typeof value === "string" ? value.replace(/^(\d)\.(\d{16})e\+16$/, "$1$2") : value) },
  };

  const drop = [`DROP TABLE IF EXISTS ${SCHEMA}.t, ${SCHEMA}.words, ${SCHEMA}.labels`, `DROP SCHEMA IF EXISTS ${SCHEMA}`];
  beforeAll(async () => {
    const value = (row: (typeof PARITY_ROWS)[number], id: (typeof PARITY_COLUMNS)[number]) => (row[id] === null ? "NULL" : `N'${String(row[id]).replace(/'/g, "''")}'`);
    await sqlserverAdmin([
      ...drop,
      `CREATE SCHEMA ${SCHEMA}`,
      `CREATE TABLE ${SCHEMA}.t (${PARITY_COLUMNS.map((id) => `[${id}] ${COLUMNS[id][1]}`).join(", ")})`,
      ...PARITY_ROWS.map((row) => `INSERT INTO ${SCHEMA}.t VALUES (${PARITY_COLUMNS.map((id) => value(row, id)).join(", ")})`),
    ]);
    pools = createSqlserverPools({ privateNetworks: "allow" });
  });

  afterAll(async () => {
    await pools?.close();
    await sqlserverAdmin(drop);
  });

  it("groups and filters text by the column's own collation", async () => {
    await sqlserverAdmin([
      `CREATE TABLE ${SCHEMA}.words (word nvarchar(20) COLLATE Latin1_General_100_CI_AI)`,
      `INSERT INTO ${SCHEMA}.words VALUES (N'Café'), (N'cafe'), (N'CAFE '), (N'tea')`,
    ]);
    const words = { ...engine, table: sqlserverTablePath(SCHEMA, "words") };
    const counted = async (values?: string[]) => {
      const filters = values ? [{ kind: "in" as const, dimension: { fieldId: "word" }, values }] : [];
      const widget = { query: { dimensions: [{ fieldId: "word" }], metrics: [{ fieldId: "*", agg: "count" as const }], filters, sort: [{ column: "m0", dir: "desc" as const }] } };
      const { main } = (await runOnEngine(words, { name: "words", widget }, [field("word", "text", { nativeType: "nvarchar" })])) as { main: { rows: unknown[][] } };
      return main.rows.map((row) => row[1]);
    };
    expect(await counted()).toEqual([3, 1]);
    expect(await counted(["CAFÉ"])).toEqual([3]);
  });

  it("gives a value that varies in case one label across a heatmap's cells and a pivot's rows", async () => {
    await sqlserverAdmin([
      `CREATE TABLE ${SCHEMA}.labels (region nvarchar(20) COLLATE Latin1_General_100_CI_AS, product varchar(20))`,
      `INSERT INTO ${SCHEMA}.labels VALUES (N'EMEA', 'a'), (N'emea', 'b'), (N'EMEA', 'c'), (N'emea', 'c')`,
    ]);
    const labels = { ...engine, table: sqlserverTablePath(SCHEMA, "labels") };
    const regions = async (type: "heatmap" | "pivot") => {
      const widget = { type, query: { dimensions: [{ fieldId: "region" }, { fieldId: "product" }], metrics: [{ fieldId: "*", agg: "count" as const }] } };
      const { main } = (await runOnEngine(labels, { name: type, widget }, [field("region", "text", { nativeType: "nvarchar" }), field("product", "text", { nativeType: "varchar" })])) as { main: { rows: unknown[][] } };
      return new Set(main.rows.map((row) => row[0]).filter((region) => region !== null)).size;
    };
    expect(await regions("heatmap")).toBe(1);
    expect(await regions("pivot")).toBe(1);
  });

  describeParity(engine);
});
