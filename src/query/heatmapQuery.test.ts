import { describe, expect, it } from "vitest";
import type { Field, QuerySpec } from "../document/types";
import { buildHeatmapQuery } from "./heatmapQuery";
import type { SqlSource } from "./sql";

const fields: Field[] = [
  { id: "day", sourceName: "Day", name: "Day", type: "text", role: "dimension" },
  { id: "hour", sourceName: "Hour", name: "Hour", type: "number", role: "dimension" },
  { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension" },
  { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  { id: "customer", sourceName: "Customer", name: "Customer", type: "text", role: "dimension" },
  { id: "margin", sourceName: "Margin", name: "Margin", type: "number", role: "metric", formula: "sum([revenue]) / count([revenue])" },
];
const source: SqlSource = { table: "sales", fields };

function spec(partial: Partial<QuerySpec> = {}): QuerySpec {
  return {
    dimensions: [{ fieldId: "day" }, { fieldId: "hour" }],
    metrics: [{ fieldId: "revenue", agg: "sum" }],
    filters: [],
    sort: [],
    ...partial,
  };
}

const sql = (partial: Partial<QuerySpec> = {}, extra: Parameters<typeof buildHeatmapQuery>[2] = []) =>
  buildHeatmapQuery(spec(partial), source, extra) ?? "";

describe("buildHeatmapQuery", () => {
  it("scans the table once, grouped by both dimensions, and ranks each axis from that grouped result", () => {
    const q = sql();
    expect(q.match(/FROM "sales"/g)).toHaveLength(1);
    expect(q).toContain('hm_g AS MATERIALIZED (SELECT "day" AS __d0, "hour" AS __d1, SUM("revenue") AS __m0 FROM "sales" GROUP BY "day", "hour")');
    expect(q).toContain("SELECT __d0 AS __v, SUM(hm_g.__m0) AS __a FROM hm_g GROUP BY __d0");
    expect(q).toContain("SELECT __d1 AS __v, SUM(hm_g.__m0) AS __a FROM hm_g GROUP BY __d1");
    expect(q).toMatch(/SELECT hm_g.__d0 AS d0, hm_g.__d1 AS d1, hm_g.__m0 AS m0, hm_x.__p AS x_pos, hm_y.__p AS y_pos, hm_x.__c AS x_count, hm_y.__c AS y_count/);
    expect(q).toMatch(/ORDER BY x_pos, y_pos$/);
  });

  it("keeps the top 20 values on each axis by default, ranked by aggregate with ties broken by value", () => {
    const q = sql();
    expect(q.match(/ROW_NUMBER\(\) OVER \(ORDER BY __a DESC NULLS LAST, __v ASC NULLS LAST\) AS __r/g)).toHaveLength(2);
    expect(q.match(/WHERE __r <= 20\)/g)).toHaveLength(2);
  });

  it("applies limit to X and columnLimit to Y", () => {
    const q = sql({ limit: 5, columnLimit: 12 });
    expect(q).toMatch(/hm_x AS MATERIALIZED .*WHERE __r <= 5\)/);
    expect(q).toMatch(/hm_y AS MATERIALIZED .*WHERE __r <= 12\)/);
    expect(() => sql({ limit: -1 })).toThrow(/non-negative integer/);
    expect(() => sql({ columnLimit: 1.5 })).toThrow(/non-negative integer/);
  });

  it("matches NULL values with IS NOT DISTINCT FROM, never IN", () => {
    const q = sql();
    expect(q).toContain("hm_g.__d0 IS NOT DISTINCT FROM hm_x.__v");
    expect(q).toContain("hm_g.__d1 IS NOT DISTINCT FROM hm_y.__v");
    expect(q).not.toMatch(/ IN \(/);
  });

  it("applies the spec's filters and the extra filters inside the single scan", () => {
    const q = sql(
      { filters: [{ kind: "in", dimension: { fieldId: "day" }, values: ["Mon"] }] },
      [{ kind: "range", dimension: { fieldId: "hour" }, from: 9 }],
    );
    expect(q).toContain(`FROM "sales" WHERE "day" IN ('Mon') AND "hour" >= 9 GROUP BY "day", "hour"`);
  });

  it("re-aggregates an average from sums and counts", () => {
    const q = sql({ metrics: [{ fieldId: "revenue", agg: "avg" }] });
    expect(q).toContain('AVG("revenue") AS __m0, SUM("revenue") AS __s, COUNT("revenue") AS __n');
    expect(q).toContain("SUM(hm_g.__s) / NULLIF(SUM(hm_g.__n), 0) AS __a");
  });

  it("re-aggregates counts as a sum of counts", () => {
    expect(sql({ metrics: [{ fieldId: "*", agg: "count" }] })).toContain("CAST(SUM(hm_g.__m0) AS BIGINT) AS __a");
  });

  it("uses one GROUPING SETS pass for metrics that cannot be re-aggregated", () => {
    for (const metric of [{ fieldId: "customer", agg: "count_distinct" as const }, { fieldId: "margin" }]) {
      const q = sql({ metrics: [metric] });
      expect(q.match(/FROM "sales"/g)).toHaveLength(1);
      expect(q).toContain('GROUPING("day", "hour") AS __gid');
      expect(q).toContain('GROUP BY GROUPING SETS (("day", "hour"), ("day"), ("hour"))');
      expect(q).toContain("FROM hm_g WHERE __gid = 1");
      expect(q).toContain("FROM hm_g WHERE __gid = 2");
      expect(q).toContain("WHERE hm_g.__gid = 0 ORDER BY");
    }
  });

  it("orders a date axis ascending and other axes by rank", () => {
    const q = sql({ dimensions: [{ fieldId: "order_date", granularity: "month" }, { fieldId: "day" }] });
    expect(q).toContain(`CAST(date_trunc('month', "order_date") AS DATE) AS __d0`);
    expect(q).toMatch(/hm_x AS MATERIALIZED \(SELECT __v, __c, ROW_NUMBER\(\) OVER \(ORDER BY __v ASC NULLS LAST\) AS __p/);
    expect(q).toMatch(/hm_y AS MATERIALIZED \(SELECT __v, __c, ROW_NUMBER\(\) OVER \(ORDER BY __a DESC NULLS LAST, __v ASC NULLS LAST\) AS __p/);
  });

  it("keeps the top values by the metric on a date axis too", () => {
    const q = sql({ dimensions: [{ fieldId: "order_date", granularity: "month" }, { fieldId: "day" }] });
    expect(q.match(/ROW_NUMBER\(\) OVER \(ORDER BY __a DESC NULLS LAST, __v ASC NULLS LAST\) AS __r/g)).toHaveLength(2);
    expect(q).not.toContain("ORDER BY __v DESC NULLS LAST) AS __r");
  });

  it("orders axes by the spec's sort on d0, d1 or m0", () => {
    const q = sql({ sort: [{ column: "d1", dir: "desc" }, { column: "d0", dir: "asc" }] });
    expect(q).toMatch(/hm_x AS .*ROW_NUMBER\(\) OVER \(ORDER BY __v ASC NULLS LAST\) AS __p/);
    expect(q).toMatch(/hm_y AS .*ROW_NUMBER\(\) OVER \(ORDER BY __v DESC NULLS LAST\) AS __p/);
    const byMetric = sql({ sort: [{ column: "m0", dir: "asc" }] });
    expect(byMetric.match(/ROW_NUMBER\(\) OVER \(ORDER BY __a ASC NULLS LAST, __v ASC NULLS LAST\) AS __p/g)).toHaveLength(2);
  });

  it("falls back to a plain grouped query until both axes and the metric are chosen", () => {
    expect(buildHeatmapQuery(spec({ dimensions: [{ fieldId: "day" }] }), source)).not.toContain("hm_g");
    expect(buildHeatmapQuery(spec({ dimensions: [], metrics: [] }), source)).toBeNull();
  });
});
