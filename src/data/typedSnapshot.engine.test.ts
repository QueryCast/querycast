import { describe, expect, it } from "vitest";
import type { DataSource, Field } from "../document/types";
import { withCatalog, type TestEngine } from "../test/duckdbNode";
import { typedTableFromSnapshotSql } from "./cast";
import { buildTypedTableFromSnapshot, dropDataSourceTables, fieldParseStats, hasRawTable, rawEpoch, rebuildTypedTable, storedParseStats, typedTableInfo, writeTypedSnapshot } from "./csv";
import { quoteIdent, quoteLiteral, rawTableFor, tableFor } from "./tables";
import { encodeTypedMeta, TYPED_META_KEY, TYPED_SNAPSHOT_FORMAT } from "./typedSnapshot";

// Real DuckDB-WASM: the typed snapshot is only worth anything if the typed table it rebuilds is the table that was written.

const f = (over: Partial<Field>): Field => ({ id: "x", sourceName: "X", name: "X", type: "text", role: "dimension", ...over });
const fields: Field[] = [
  f({ id: "region", sourceName: "Region" }),
  f({ id: "note", sourceName: "Note" }),
  f({ id: "ordered", sourceName: "Ordered", type: "date", dateFormat: "%d/%m/%Y", role: "dimension" }),
  f({ id: "rev", sourceName: "Rev", type: "number", decimalSeparator: ",", role: "metric" }),
  f({ id: "paid", sourceName: "Paid", type: "boolean" }),
];
// Rows out of date order, labels with a quote / empty string / non-ASCII, a NULL, an unparseable number, a failed date.
const rows: (string | null)[][] = [
  ["EMEA", "it's \"quoted\"", "05/03/2024", "1.234,50", "yes"],
  ["APAC", "", "01/01/2024", "10,5", "no"],
  ["日本", "note", "20/02/2024", "oops", "maybe"],
  [null, null, "not a date", null, null],
  ["EMEA", "note", "01/02/2024", "7", "true"],
  ["APAC", "it's \"quoted\"", "31/12/2023", "(3,25)", "0"],
];
const ds = (id: string, over: Partial<DataSource> = {}): DataSource => ({ id, name: id, kind: "csv", fileName: `${id}.csv`, fields, ...over });
const meta = (signature: string, rawHash: string) => ({ signature, rawHash });
const typedRows = async (e: TestEngine, id: string) => (await e.query(`SELECT * FROM ${quoteIdent(tableFor(id))}`)).rows;

async function seedRaw(e: TestEngine, id: string, columns = fields.map((x) => x.sourceName)) {
  await e.exec(`CREATE TABLE ${quoteIdent(rawTableFor(id))} (${columns.map((c) => `${quoteIdent(c)} VARCHAR`).join(", ")})`);
  const tuples = rows.map((r) => `(${r.map((v) => (v === null ? "NULL" : quoteLiteral(v))).join(", ")})`);
  await e.exec(`INSERT INTO ${quoteIdent(rawTableFor(id))} VALUES ${tuples.join(", ")}`);
}

async function writeFor(e: TestEngine, id: string, signature = "s".repeat(64), rawHash = "r".repeat(64)) {
  await seedRaw(e, id);
  await rebuildTypedTable(ds(id), e);
  const before = await typedRows(e, id);
  const bytes = await writeTypedSnapshot(id, meta(signature, rawHash), e.file(`out_${id}.parquet`), e, e.takeFile);
  return { bytes, before, signature, rawHash };
}

const enumTypes = async (e: TestEngine, id: string) =>
  (await e.query(`SELECT type_name FROM duckdb_types() WHERE starts_with(type_name, 'e_${id}_')`)).rows.map((r) => String(r[0]));

describe("typed snapshot, written and read back", () => {
  it("rebuilds exactly the typed table that was written, ENUM columns and date order included", async () => {
    await withCatalog(async (e) => {
      const { bytes, before, signature, rawHash } = await writeFor(e, "rt1");
      expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe("PAR1");
      const columnTypes = (await e.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'ds_rt1'`)).rows;
      expect(Object.fromEntries(columnTypes as [string, string][])).toMatchObject({ ordered: "TIMESTAMP", rev: "DOUBLE", paid: "BOOLEAN" });
      expect(typedTableInfo("rt1")!.enums).toHaveProperty("region");

      // Reopen in a session that has only the typed snapshot: no raw table, no types, no typed table.
      await dropDataSourceTables("rt1", e);
      expect(await enumTypes(e, "rt1")).toEqual([]);
      await e.putFile("typed_rt1.parquet", bytes);
      const opened = await buildTypedTableFromSnapshot(ds("rt1"), "typed_rt1.parquet", meta(signature, rawHash), e);

      expect(opened.rowCount).toBe(rows.length);
      expect(opened.columns).toEqual(fields.map((x) => x.sourceName));
      expect(await typedRows(e, "rt1")).toEqual(before);
      // The ENUM encoding survives: the interaction speed-up depends on it, and it is what keeps the open fast.
      const regionType = String((await e.query(`SELECT typeof(region) FROM ds_rt1 LIMIT 1`)).rows[0]![0]);
      expect(regionType).toMatch(/^ENUM/);
      expect(regionType).toContain("日本");
      const raw = await e.query(`SELECT count(*) FROM duckdb_tables() WHERE table_name = ${quoteLiteral(rawTableFor("rt1"))}`);
      expect(raw.rows[0]![0]).toBe(0);
      expect(typedTableInfo("rt1")!.enums).toHaveProperty("region");
    });
  });

  it("keeps the rows in date order (the row-group pruning that date range filters rely on)", async () => {
    await withCatalog(async (e) => {
      const { bytes, signature, rawHash } = await writeFor(e, "rt2");
      await dropDataSourceTables("rt2", e);
      await e.putFile("typed_rt2.parquet", bytes);
      await buildTypedTableFromSnapshot(ds("rt2"), "typed_rt2.parquet", meta(signature, rawHash), e);
      const dates = (await e.query(`SELECT ordered FROM ds_rt2`)).rows.map((r) => r[0]);
      const sorted = [...dates].sort((a, b) => (a === null ? 1 : b === null ? -1 : String(a).localeCompare(String(b))));
      expect(dates).toEqual(sorted);
      expect(dates.at(-1)).toBeNull();
    });
  });

  it("stores the label lists, signature and raw hash in the file's key-value metadata", async () => {
    await withCatalog(async (e) => {
      const { bytes, signature, rawHash } = await writeFor(e, "rt3", "a".repeat(64), "b".repeat(64));
      await e.putFile("typed_rt3.parquet", bytes);
      const found = await e.query(`SELECT decode(value) FROM parquet_kv_metadata('typed_rt3.parquet') WHERE decode(key) = '${TYPED_META_KEY}'`);
      const stored = JSON.parse(String(found.rows[0]![0]));
      expect(stored).toMatchObject({ version: TYPED_SNAPSHOT_FORMAT, signature, rawHash, columns: fields.map((x) => x.sourceName) });
      expect(stored.enums.region).toEqual(["APAC", "EMEA", "日本"]);
      expect(stored.enums.note).toEqual(["", "it's \"quoted\"", "note"]);
      expect(stored.enums).not.toHaveProperty("rev");
    });
  });

  it("opens with one CREATE TABLE AS SELECT: no cardinality scan, per-row cast or sort", async () => {
    // The statements a typed open runs, as a guard against a future change quietly reintroducing the slow path.
    const sql = typedTableFromSnapshotSql(ds("q"), { region: "e_q_1_0" }, "typed_q.parquet");
    expect(sql).toContain("FROM read_parquet('typed_q.parquet')");
    expect(sql).toContain('CAST("region" AS "e_q_1_0") AS "region"');
    expect(sql).not.toMatch(/try_strptime|TRY_CAST|ORDER BY|approx_count_distinct|raw_/i);
    expect(sql).toContain('"rev" AS "rev"');
  });
});

describe("opening from a typed snapshot with a raw table left over under the same source id", () => {
  it("drops that raw table (it belongs to whatever was open before) and makes a lazy load of it stand down", async () => {
    await withCatalog(async (e) => {
      const id = "left1";
      const { bytes, signature, rawHash } = await writeFor(e, id); // leaves raw_left1 behind, as the previous report would
      const before = rawEpoch(id);
      await e.putFile("typed_left1.parquet", bytes);
      await buildTypedTableFromSnapshot(ds(id), "typed_left1.parquet", meta(signature, rawHash), e);
      const raw = await e.query(`SELECT count(*) FROM duckdb_tables() WHERE table_name = ${quoteLiteral(rawTableFor(id))}`);
      expect(raw.rows[0]![0]).toBe(0);
      expect(hasRawTable(id)).toBe(false);
      expect(rawEpoch(id)).toBeGreaterThan(before);
    });
  });
});

describe("parse-failure counts stored in the typed snapshot", () => {
  it("are the counts the raw and typed tables give, and come back on open with no raw table", async () => {
    await withCatalog(async (e) => {
      const id = "ps1";
      await seedRaw(e, id);
      await rebuildTypedTable(ds(id), e);
      const live = await fieldParseStats(ds(id), e);
      // The fixture has a failed date, an unparseable number and an unknown boolean: the counts are not trivially equal.
      expect(live.ordered).toEqual({ nonNullRaw: 6, nonNullTyped: 5 });
      expect(live.rev!.nonNullRaw - live.rev!.nonNullTyped).toBe(1);
      const bytes = await writeTypedSnapshot(id, meta("s".repeat(64), "r".repeat(64)), e.file("ps1.parquet"), e, e.takeFile, fields);

      await dropDataSourceTables(id, e);
      expect(storedParseStats(id)).toBeUndefined();
      await e.putFile("typed_ps1.parquet", bytes);
      await buildTypedTableFromSnapshot(ds(id), "typed_ps1.parquet", meta("s".repeat(64), "r".repeat(64)), e);
      expect(storedParseStats(id)).toEqual(live);
    });
  });

  it("are left out when the fields are not given, and dropped when the typed table is rebuilt", async () => {
    await withCatalog(async (e) => {
      const without = await writeFor(e, "ps2");
      await dropDataSourceTables("ps2", e);
      await e.putFile("typed_ps2.parquet", without.bytes);
      await buildTypedTableFromSnapshot(ds("ps2"), "typed_ps2.parquet", meta(without.signature, without.rawHash), e);
      expect(storedParseStats("ps2")).toBeUndefined();

      const id = "ps3";
      await seedRaw(e, id);
      await rebuildTypedTable(ds(id), e);
      const bytes = await writeTypedSnapshot(id, meta("s".repeat(64), "r".repeat(64)), e.file("ps3.parquet"), e, e.takeFile, fields);
      await e.putFile("typed_ps3.parquet", bytes);
      await buildTypedTableFromSnapshot(ds(id), "typed_ps3.parquet", meta("s".repeat(64), "r".repeat(64)), e);
      expect(storedParseStats(id)).toBeDefined();
      await seedRaw(e, id); // a field edit loads the raw table first (ensureRawTable), then rebuilds
      await rebuildTypedTable(ds(id), e); // the stored counts describe the old table
      expect(storedParseStats(id)).toBeUndefined();
    });
  });
});

describe("a typed snapshot that is not the one the report refers to is refused", () => {
  async function written(e: TestEngine, id: string) {
    const made = await writeFor(e, id);
    await dropDataSourceTables(id, e);
    await e.putFile(`typed_${id}.parquet`, made.bytes);
    return made;
  }

  it("when its signature differs, leaving no table and no stray ENUM types", async () => {
    await withCatalog(async (e) => {
      const { rawHash } = await written(e, "bad1");
      await expect(buildTypedTableFromSnapshot(ds("bad1"), "typed_bad1.parquet", meta("z".repeat(64), rawHash), e)).rejects.toThrow(/not the one the report refers to/);
      expect(await enumTypes(e, "bad1")).toEqual([]);
      await expect(typedRows(e, "bad1")).rejects.toThrow();
    });
  });

  it("when it was derived from another data snapshot", async () => {
    await withCatalog(async (e) => {
      const { signature } = await written(e, "bad2");
      await expect(buildTypedTableFromSnapshot(ds("bad2"), "typed_bad2.parquet", meta(signature, "q".repeat(64)), e)).rejects.toThrow();
    });
  });

  it("when it has no metadata (a plain Parquet file)", async () => {
    await withCatalog(async (e) => {
      await e.exec(`COPY (SELECT 'a' AS region) TO ${quoteLiteral(e.file("plain.parquet"))} (FORMAT PARQUET)`);
      await e.putFile("plain_bad3.parquet", await e.takeFile(e.file("plain.parquet")));
      await expect(buildTypedTableFromSnapshot(ds("bad3"), "plain_bad3.parquet", meta("s".repeat(64), "r".repeat(64)), e)).rejects.toThrow(/no metadata/);
    });
  });

  it("when a value is missing from its label list (cast fails): the previous table stays and no types are left behind", async () => {
    await withCatalog(async (e) => {
      const id = "bad4";
      await e.exec(`CREATE TABLE ${quoteIdent(tableFor(id))} AS SELECT 'previous' AS region`);
      const crafted = encodeTypedMeta({ version: TYPED_SNAPSHOT_FORMAT, signature: "s".repeat(64), rawHash: "r".repeat(64), columns: ["Region"], enums: { region: ["only"] } });
      await e.exec(`COPY (SELECT 'unlisted' AS region) TO ${quoteLiteral(e.file("crafted.parquet"))} (FORMAT PARQUET, KV_METADATA {${TYPED_META_KEY}: ${quoteLiteral(crafted)}})`);
      await e.putFile("typed_bad4.parquet", await e.takeFile(e.file("crafted.parquet")));
      const one = ds(id, { fields: [f({ id: "region", sourceName: "Region" })] });
      await expect(buildTypedTableFromSnapshot(one, "typed_bad4.parquet", meta("s".repeat(64), "r".repeat(64)), e)).rejects.toThrow();
      expect(await enumTypes(e, id)).toEqual([]);
      expect(await typedRows(e, id)).toEqual([["previous"]]);
    });
  });
});
