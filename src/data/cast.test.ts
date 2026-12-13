import { describe, expect, it } from "vitest";
import { castExpression, typedTableSql } from "./cast";
import { quoteIdent, rawTableFor, tableFor } from "./tables";
import type { Field } from "../document/types";
import { withCatalog } from "../test/duckdbNode";

const f = (over: Partial<Field>): Field => ({
  id: "x",
  sourceName: "X",
  name: "X",
  type: "text",
  role: "dimension",
  ...over,
});

describe("tables", () => {
  it("names tables and quotes identifiers", () => {
    expect(tableFor("ab12")).toBe("ds_ab12");
    expect(rawTableFor("ab12")).toBe("raw_ab12");
    expect(tableFor("a-b c")).toBe("ds_a_b_c");
    expect(quoteIdent('we"ird')).toBe('"we""ird"');
  });
});

describe("castExpression", () => {
  it("text passes through", () => {
    expect(castExpression(f({}), '"X"')).toBe('"X"');
  });
  it("number uses the decimal separator", () => {
    const dot = castExpression(f({ type: "number" }), '"X"');
    expect(dot).toContain("TRY_CAST");
    expect(dot).toContain("[^0-9.+\\-]");
    const comma = castExpression(f({ type: "number", decimalSeparator: "," }), '"X"');
    expect(comma).toContain("[^0-9,+\\-]");
    expect(comma).toContain("replace(");
  });
  it("date: ISO vs format, escaping quotes", () => {
    expect(castExpression(f({ type: "date" }), '"X"')).toContain("TRY_CAST(trim(\"X\") AS TIMESTAMP)");
    expect(castExpression(f({ type: "date", dateFormat: "%d/%m/%Y" }), '"X"')).toContain("try_strptime(trim(\"X\"), '%d/%m/%Y')");
    expect(castExpression(f({ type: "date", dateFormat: "%d'%m" }), '"X"')).toContain("'%d''%m'");
  });
  it("boolean maps common tokens", () => {
    const b = castExpression(f({ type: "boolean" }), '"X"');
    expect(b).toContain("'yes'");
    expect(b).toContain("'no'");
  });
});

describe("typedTableSql", () => {
  it("creates one column per field named by id, reading the source column", () => {
    const sql = typedTableSql({
      id: "ds1",
      fields: [f({ id: "order_date", sourceName: "Order Date", type: "date", dateFormat: "%d/%m/%Y" }), f({ id: "c", sourceName: 'Co"l' })],
    });
    expect(sql).toContain('CREATE OR REPLACE TABLE "ds_ds1"');
    expect(sql).toContain('AS "order_date"');
    expect(sql).toContain('"Order Date"');
    expect(sql).toContain('"Co""l" AS "c"');
    expect(sql).toContain('FROM "raw_ds1"');
  });

  it("stores rows in order of the first date field, so date range filters skip whole row groups", () => {
    const sql = typedTableSql({
      id: "ds1",
      fields: [f({ id: "c" }), f({ id: "shipped", type: "date" }), f({ id: "ordered", type: "date" })],
    });
    expect(sql).toMatch(/ORDER BY 2 ASC NULLS LAST$/);
    expect(typedTableSql({ id: "ds1", fields: [f({ id: "c" })] })).not.toContain("ORDER BY");
  });
});

describe("typedTableSql on the engine", () => {
  it("stores NaN and unparseable numbers as NULL, (5) as negative and 12% as 0.12", async () => {
    await withCatalog(async (e) => {
      await e.exec(`CREATE TABLE "raw_n1" ("V" VARCHAR, "P" VARCHAR)`);
      await e.exec(`INSERT INTO "raw_n1" VALUES ('1.5', '12%'), ('NaN', 'nan'), ('(5)', 'oops'), ('$1,200', NULL)`);
      const fields = [f({ id: "v", sourceName: "V", type: "number" }), f({ id: "p", sourceName: "P", type: "number", semantic: "percent" })];
      await e.exec(typedTableSql({ id: "n1", fields }));
      expect((await e.query(`SELECT v, p FROM "ds_n1"`)).rows).toEqual([[1.5, 0.12], [null, null], [-5, null], [1200, null]]);
    });
  });
});

describe("typedTableSql with ENUM columns", () => {
  const ds = {
    id: "d1",
    fields: [
      { id: "region", sourceName: "Region", name: "Region", type: "text" as const, role: "dimension" as const },
      { id: "rev", sourceName: "Rev", name: "Rev", type: "number" as const, role: "metric" as const },
    ],
  };
  it("casts only the text fields listed in enumTypes", () => {
    const sql = typedTableSql(ds, { region: "e_d1_1_0", rev: "ignored_for_numbers" });
    expect(sql).toContain('CAST("Region" AS "e_d1_1_0") AS "region"');
    expect(sql).not.toContain("ignored_for_numbers");
  });
  it("is unchanged when no ENUMs are given", () => {
    expect(typedTableSql(ds)).toContain('"Region" AS "region"');
    expect(typedTableSql(ds)).not.toContain(" AS \"e_");
  });
});
