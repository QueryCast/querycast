import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mysqlDialect, mysqlTablePath } from "../../src/query/mysqlDialect";
import { describeParity, field, PARITY_COLUMNS, PARITY_ROWS, runOnEngine, type ParityEngine } from "../test/dialectParity";
import { mysqlAdmin, testMysqlLogin, testMysqlUrl } from "../test/mysql";
import { createMysqlPools, type MysqlPools } from "./client";

const SCHEMA = "querycast_test_parity";

/** A binary collation, as text otherwise compares by the database's own rules, which DuckDB doesn't have. */
const EXACT = "CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin";
const COLUMNS: Record<(typeof PARITY_COLUMNS)[number], [nativeType: string, definition: string]> = {
  id: ["int", "int"],
  region: ["varchar", `varchar(100) ${EXACT}`],
  code: ["varchar", `varchar(100) ${EXACT}`],
  qty: ["smallint", "smallint"],
  units: ["int", "int"],
  price: ["decimal", "decimal(12,2)"],
  ratio: ["double", "double"],
  wide: ["bigint", "bigint"],
  single: ["float", "float"],
  active: ["tinyint", "tinyint(1)"],
  day: ["date", "date"],
  at: ["timestamp", "timestamp(6) NULL"],
  civil: ["datetime", "datetime(6)"],
};

describe.skipIf(!testMysqlUrl())("MySQL dialect parity", () => {
  let pools: MysqlPools;
  const engine: ParityEngine = {
    kind: "mysql",
    dialect: mysqlDialect,
    columnTypes: Object.fromEntries(PARITY_COLUMNS.map((id) => [id, COLUMNS[id][0]])) as ParityEngine["columnTypes"],
    table: mysqlTablePath(SCHEMA, "t"),
    query: (sql) => pools.run("parity", testMysqlLogin(), sql).result,
    refuses: Object.fromEntries(
      [
        "aggregated formula median([ratio]) + median([units]), by group",
        "aggregated formula median([ratio]) + median([units]), over every row",
        "aggregated formula percentile([price], 0.9), by group",
        "aggregated formula percentile([price], 0.9), over every row",
        "table totals with a median",
      ].map((name) => [name, /isn't available on MySQL sources yet/]),
    ),
    differs: {
      ...Object.fromEntries(
        ["formula text(0.0000001 % 1)", "formula text([ratio])"].map((name) => [name, (value: unknown) => (value === "1e-07" ? "0.0000001" : value)]),
      ),
      // The rows whose start is 0 or counts back past the first character.
      "formula substring([region], [qty])": (value) => (value === "AMER" || value === "Min" ? "" : value),
      "formula substring([region], [qty], [ratio])": (value) => (value === "A" ? "" : value),
    },
  };

  beforeAll(async () => {
    await mysqlAdmin(async (connection) => {
      await connection.query(`DROP DATABASE IF EXISTS ${SCHEMA}`);
      await connection.query(`CREATE DATABASE ${SCHEMA}`);
      await connection.query(`CREATE TABLE ${SCHEMA}.t (${PARITY_COLUMNS.map((id) => `\`${id}\` ${COLUMNS[id][1]}`).join(", ")})`);
      for (const row of PARITY_ROWS) {
        const values = PARITY_COLUMNS.map((id) => (id === "at" && typeof row.at === "string" ? row.at.replace("T", " ").replace("Z", "") : row[id]));
        await connection.query(`INSERT INTO ${SCHEMA}.t VALUES (${values.map(() => "?").join(", ")})`, values);
      }
    });
    pools = createMysqlPools({ privateNetworks: "allow" });
  });

  afterAll(async () => {
    await pools?.close();
    await mysqlAdmin((connection) => connection.query(`DROP DATABASE IF EXISTS ${SCHEMA}`));
  });

  it("groups and filters text by the column's own collation", async () => {
    await mysqlAdmin(async (connection) => {
      await connection.query(`CREATE TABLE ${SCHEMA}.words (word varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci)`);
      await connection.query(`INSERT INTO ${SCHEMA}.words VALUES ('Café'), ('cafe'), ('CAFE'), ('tea')`);
    });
    const words = { ...engine, table: mysqlTablePath(SCHEMA, "words") };
    const counted = (filters: { kind: "in"; dimension: { fieldId: string }; values: string[] }[]) =>
      runOnEngine(words, { name: "words", widget: { query: { dimensions: [{ fieldId: "word" }], metrics: [{ fieldId: "*", agg: "count" }], filters, sort: [{ column: "m0", dir: "desc" }] } } }, [field("word", "text", { nativeType: "varchar" })]);
    const all = (await counted([])) as { main: { rows: unknown[][] } };
    expect(all.main.rows.map((row) => row[1])).toEqual([3, 1]);
    const one = (await counted([{ kind: "in", dimension: { fieldId: "word" }, values: ["CAFÉ"] }])) as { main: { rows: unknown[][] } };
    expect(one.main.rows.map((row) => row[1])).toEqual([3]);
  });

  it("gives a value that varies in case one label across a heatmap's cells and a pivot's rows", async () => {
    await mysqlAdmin(async (connection) => {
      await connection.query(`CREATE TABLE ${SCHEMA}.labels (region varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci, product varchar(20))`);
      await connection.query(`INSERT INTO ${SCHEMA}.labels VALUES ('EMEA', 'a'), ('emea', 'b'), ('EMEA', 'c'), ('emea', 'c')`);
    });
    const labels = { ...engine, table: mysqlTablePath(SCHEMA, "labels") };
    const regions = async (type: "heatmap" | "pivot") => {
      const widget = { type, query: { dimensions: [{ fieldId: "region" }, { fieldId: "product" }], metrics: [{ fieldId: "*", agg: "count" as const }] } };
      const { main } = (await runOnEngine(labels, { name: type, widget }, [field("region", "text", { nativeType: "varchar" }), field("product", "text", { nativeType: "varchar" })])) as { main: { rows: unknown[][] } };
      return new Set(main.rows.map((row) => row[0]).filter((region) => region !== null)).size;
    };
    expect(await regions("heatmap")).toBe(1);
    expect(await regions("pivot")).toBe(1);
  });

  describeParity(engine);
});
