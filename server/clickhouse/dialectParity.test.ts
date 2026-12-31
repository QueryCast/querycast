import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Field, FilterClause, QuerySpec } from "../../src/document/types";
import { clickhouseDialect, clickhouseTablePath } from "../../src/query/clickhouseDialect";
import { buildDistinctValuesQuery, buildQuery, buildTableComparisonQuery, type SqlSource } from "../../src/query/sql";
import { coalesceLiveSql } from "../live/coalesce";
import { clickhouseAdmin, testClickHouse } from "../test/clickhouse";
import { describeParity, field, PARITY_COLUMNS, PARITY_ROWS, type ParityEngine } from "../test/dialectParity";
import { createClickHouseServers, describeRelation, type ClickHouseServers } from "./client";

const DATABASE = "querycast_test_parity";
const connection = testClickHouse(DATABASE);

const COLUMN_TYPES: ParityEngine["columnTypes"] = {
  id: "UInt32",
  region: "LowCardinality(Nullable(String))",
  code: "Nullable(String)",
  qty: "Nullable(Int16)",
  units: "Nullable(Int32)",
  price: "Nullable(Decimal(12, 2))",
  ratio: "Nullable(Float64)",
  wide: "Nullable(Int64)",
  single: "Nullable(Float32)",
  active: "Nullable(Bool)",
  day: "Nullable(Date32)",
  at: "Nullable(DateTime64(3, 'America/New_York'))",
  // ClickHouse has no date-time without a time zone. This one is read in UTC, as a local source reads its text.
  civil: "Nullable(DateTime64(6))",
};

describe.skipIf(!connection)("ClickHouse dialect parity", () => {
  let servers: ClickHouseServers;
  const run = (sql: string) => servers.run("parity", connection!, sql).result;
  const engine: ParityEngine = { kind: "clickhouse", dialect: clickhouseDialect, columnTypes: COLUMN_TYPES, table: clickhouseTablePath(DATABASE, "t"), query: run };

  beforeAll(async () => {
    const admin = (sql: string) => clickhouseAdmin(connection!, sql);
    await admin(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin(`CREATE DATABASE ${DATABASE}`);
    await admin(`CREATE TABLE ${DATABASE}.t (${PARITY_COLUMNS.map((id) => `${id} ${COLUMN_TYPES[id]}`).join(", ")}) ENGINE = MergeTree ORDER BY id`);
    const rows = PARITY_ROWS.map((row) => JSON.stringify({ ...row, civil: row.civil && `${String(row.civil).replace(" ", "T")}Z` }));
    await admin(`INSERT INTO ${DATABASE}.t FORMAT JSONEachRow ${rows.join("\n")}`);
    servers = createClickHouseServers({ privateNetworks: "allow" });
  });

  afterAll(async () => {
    await servers?.close();
    if (connection) await clickhouseAdmin(connection, `DROP DATABASE IF EXISTS ${DATABASE}`);
  });

  describe("has its own types and limits", () => {
    const admin = (sql: string) => clickhouseAdmin(connection!, sql);
    const spec = (own: Partial<QuerySpec>): QuerySpec => ({ dimensions: [], metrics: [], filters: [], sort: [], ...own });
    const count = { fieldId: "*", agg: "count" as const };
    /** A table of `columns`, read the way the connector reads one. */
    async function tableOf(name: string, columns: string, rows: string): Promise<SqlSource & { skipped: string[] }> {
      await admin(`CREATE TABLE ${DATABASE}.${name} (${columns}) ENGINE = MergeTree ORDER BY tuple()`);
      await admin(`INSERT INTO ${DATABASE}.${name} VALUES ${rows}`);
      const { fields, skipped } = await describeRelation(run, DATABASE, name);
      return { table: clickhouseTablePath(DATABASE, name), fields, dialect: clickhouseDialect, skipped: skipped.map((c) => c.name) };
    }
    const rowsOf = async (source: SqlSource, own: Partial<QuerySpec>) => (await run(buildQuery(spec(own), source)!)).rows;

    it("reads each column type, finds a shown value again as a filter, and skips what can't be charted", async () => {
      const values: Record<string, [type: string, written: string, shown: unknown]> = {
        small: ["UInt8", "255", 255],
        big: ["Nullable(UInt64)", "9007199254740991", 9007199254740991],
        wider: ["Int256", "-5", -5],
        real: ["Float32", "0.1", 0.1],
        exact: ["Decimal(38, 4)", "12.5", 12.5],
        flag: ["Bool", "true", true],
        choice: ["LowCardinality(Nullable(String))", "'a, b('", "a, b("],
        kind: ["Enum8('it\\'s' = 1, 'b' = 2)", "'it\\'s'", "it's"],
        padded: ["FixedString(4)", "'ab'", "ab"],
        uuid: ["UUID", "'61f0c404-5cb3-11e7-907b-a6006ad3dba0'", "61f0c404-5cb3-11e7-907b-a6006ad3dba0"],
        ip: ["IPv6", "'::1'", "::1"],
        day: ["Nullable(Date)", "'2024-02-29'", "2024-02-29"],
        wide_day: ["Date32", "'1900-01-01'", "1900-01-01"],
        tokyo: ["DateTime('Asia/Tokyo')", "'2024-03-10 03:30:00'", "2024-03-09T18:30:00"],
        kolkata: ["Nullable(DateTime64(3, 'Asia/Kolkata'))", "'2024-03-10 03:30:00.5'", "2024-03-09T22:00:00.500"],
      };
      const columns = Object.entries(values).map(([name, [type]]) => `${name} ${type}`);
      const source = await tableOf("types", [...columns, "tags Array(String)", "pairs Map(String, String)", "pair Tuple(a Int8)"].join(", "), `(${Object.values(values).map(([, written]) => written).join(", ")}, [], map(), (1))`);
      expect(source.skipped).toEqual(["tags", "pairs", "pair"]);
      expect(source.fields.map((f) => f.id)).toEqual(Object.keys(values));
      for (const [name, [, , shown]] of Object.entries(values)) {
        const dimension = { fieldId: name };
        expect([name, await rowsOf(source, { dimensions: [dimension] })]).toEqual([name, [[shown]]]);
        const filters: FilterClause[] = [{ kind: "in", dimension, values: [shown as string] }];
        expect([name, await rowsOf(source, { metrics: [count], filters })]).toEqual([name, [[1]]]);
      }
      expect(await rowsOf(source, { dimensions: [{ fieldId: "tokyo", granularity: "day" }] })).toEqual([["2024-03-09"]]);
    });

    it("adds up 64-bit integers past their type's end, and shows what is not a number as blank", async () => {
      const source = await tableOf("numbers", "big Int64, x Float64, zero Nullable(Int32)", "(9223372036854775807, nan, 0), (9223372036854775807, 1, NULL)");
      const calculated: Field[] = [field("ratio", "number", { formula: "[x] / [zero]" }), field("rest", "number", { formula: "[big] % [zero]" }), field("average", "number", { formula: "avg([big])" })];
      const all = { ...source, fields: [...source.fields, ...calculated] };
      expect(await rowsOf(all, { metrics: [{ fieldId: "big", agg: "sum" }, { fieldId: "average" }, { fieldId: "x", agg: "sum" }] })).toEqual([[2 ** 64, 2 ** 63, null]]);
      expect(await rowsOf(all, { dimensions: [{ fieldId: "ratio" }, { fieldId: "rest" }], metrics: [count] })).toEqual([[null, null, 2]]);
    });

    it("keeps the first and last dates ClickHouse holds inside a range that reaches or passes them", async () => {
      const source = await tableOf("dates", "day Date32, at DateTime64(3, 'UTC')", "('1900-01-01', '1900-01-01 00:00:00'), ('2299-12-31', '2299-12-31 23:59:59.999')");
      for (const fieldId of ["day", "at"]) {
        for (const [from, to, rows] of [["1900-01-01", "2299-12-31", 2], ["1800-01-01", "9999-12-31", 2], ["2299-12-31", "2299-12-31", 1], ["1900-01-02", "2299-12-30", 0]] as const) {
          const result = await rowsOf(source, { metrics: [count], filters: [{ kind: "range", dimension: { fieldId }, from, to }] });
          expect([fieldId, from, to, result]).toEqual([fieldId, from, to, [[rows]]]);
        }
      }
    });

    it("sorts by its results when the table has columns of the same names", async () => {
      const source = await tableOf("names", "d0 String, m0 Int32, value String, count Int32", "('b', 1, 'x', 9), ('a', 2, 'y', 8), ('a', 2, 'y', 8)");
      const byValue = { dimensions: [{ fieldId: "value" }], metrics: [{ fieldId: "count", agg: "sum" as const }] };
      expect(await rowsOf(source, { ...byValue, sort: [{ column: "m0", dir: "asc" }] })).toEqual([["x", 9], ["y", 16]]);
      const running = { ...byValue, metrics: [{ fieldId: "count", agg: "sum" as const, showAs: "runningTotal" as const }], sort: [{ column: "m0", dir: "asc" as const }] };
      expect(await rowsOf(source, running)).toEqual([["x", 9], ["y", 25]]);
      expect((await run(buildDistinctValuesQuery({ fieldId: "d0" }, source))).rows).toEqual([["a", 2], ["b", 1]]);
    });

    it("gives merged queries the results of separate ones, whatever quotes their text holds", async () => {
      const texts = ["it's ( AND \" -- x", "back\\slash \\' OR (", "/* c */ `q`"];
      const source = await tableOf("texts", "label String, n Int32", texts.map((t, i) => `(${clickhouseDialect.literal(t)}, ${i + 1})`).join(", "));
      const clause = (fieldId: string, values: (string | number)[]): FilterClause => ({ kind: "in", dimension: { fieldId }, values });
      const byLabel = { dimensions: [{ fieldId: "label" }], sort: [{ column: "d0", dir: "asc" as const }] };
      const sum = { fieldId: "n", agg: "sum" as const };
      const statements = texts.flatMap((text) => [
        buildQuery(spec({ ...byLabel, metrics: [count], filters: [clause("label", [text])] }), source)!,
        buildQuery(spec({ ...byLabel, metrics: [sum], filters: [clause("label", [text])] }), source)!,
      ]);
      const comparison = buildTableComparisonQuery(spec({ ...byLabel, metrics: [sum, count], filters: [clause("label", texts)] }), source, [clause("n", [1, 2])], [clause("n", [2, 3])])!;
      const plans = coalesceLiveSql([...statements, comparison], { backslashEscapes: true });
      expect(plans).toHaveLength(texts.length + 1);
      for (const plan of plans) {
        for (const [sql, merged] of plan.split(await run(plan.sql))) expect(merged).toEqual(await run(sql));
      }
    });
  });

  describeParity(engine);
});
