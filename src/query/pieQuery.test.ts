import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DataWidget, Field } from "../document/types";
import { preparePieSlices } from "../widgets/charts/options";
import { openCatalog, type TestCatalog } from "../test/duckdbNode";
import type { ChartRendererProps } from "../widgets/types";
import { bigqueryDialect } from "./dialect";
import type { QueryResult } from "./result";
import { buildPieQuery, type SqlSource } from "./sql";
import { buildChartQueryBundle } from "./widgetQueryBundle";

const fields: Field[] = [
  { id: "city", sourceName: "city", name: "City", type: "text", role: "dimension" },
  { id: "amount", sourceName: "amount", name: "Amount", type: "number", role: "metric" },
];
const source: SqlSource = { table: "sales", fields };
const spec = (limit?: number) => ({
  dimensions: [{ fieldId: "city" }],
  metrics: [{ fieldId: "amount", agg: "sum" as const }],
  filters: [],
  sort: [],
  ...(limit !== undefined && { limit }),
});

let db: TestCatalog;

beforeAll(async () => {
  db = await openCatalog();
  // 500 cities: city 1 sells 1, city 2 sells 2, …; plus a city with a negative total and a NULL city.
  await db.exec(
    "CREATE TABLE sales AS SELECT 'c' || i AS city, i::DOUBLE AS amount FROM range(1, 501) t(i) " +
      "UNION ALL SELECT 'refunds', -50 UNION ALL SELECT NULL, 7",
  );
});

afterAll(() => db?.close());

const run = (sql: string) => db.query(sql);

describe("pie query", () => {
  it("returns the top slices and one Other row, not every category", async () => {
    const result = await run(buildPieQuery(spec(), source, [], 4)!);
    expect(result.columns).toEqual(["d0", "m0", "other"]);
    // Top 4 of 500 positive cities, largest first, then the sum of the other 497 positive totals (NULL city's 7 included).
    const restSum = (496 * 497) / 2 + 7;
    expect(result.rows).toEqual([
      ["c500", 500, false],
      ["c499", 499, false],
      ["c498", 498, false],
      ["c497", 497, false],
      [null, restSum, true],
    ]);
  });

  it("has no Other row when every slice fits, and drops non-positive slices", async () => {
    const result = await run(buildPieQuery({ ...spec(), filters: [{ kind: "in", dimension: { fieldId: "city" }, values: ["c1", "c2", "refunds"] }] }, source, [], 4)!);
    expect(result.rows).toEqual([
      ["c2", 2, false],
      ["c1", 1, false],
    ]);
  });

  it("keeps the chart's sort for the slices, with Other last", async () => {
    const sorted = { ...spec(), sort: [{ column: "d0", dir: "asc" as const }] };
    const result = await run(buildPieQuery(sorted, source, [], 3)!);
    expect(result.rows.map((r) => r[0])).toEqual(["c498", "c499", "c500", null]);
  });

  it("matches what the chart showed when it capped the slices itself", async () => {
    const widget: DataWidget = {
      id: "w", type: "pie", dataSourceId: "ds", layout: { x: 0, y: 0, w: 6, h: 4 }, query: spec(5), style: {},
    };
    const props = (result: QueryResult) =>
      ({ widget, result, dimensionFields: [fields[0]], metricFields: [fields[1]] }) as unknown as ChartRendererProps;
    const everyCity = await run("SELECT city AS d0, SUM(amount) AS m0 FROM sales GROUP BY 1");
    const sqlMain = buildChartQueryBundle(widget, source, { filters: {}, drill: {} }).queries!.main;
    const capped = await run(sqlMain);
    expect(capped.rows).toHaveLength(6);
    const shown = (r: QueryResult) => preparePieSlices(props(r)).map(({ name, value, isOther }) => [name, value, isOther]);
    expect(shown(capped)).toEqual(shown(everyCity));
  });

  it("compiles to GoogleSQL with the same shape", () => {
    const sql = buildPieQuery(spec(), { ...source, table: "p.d.sales", dialect: bigqueryDialect }, [], 10)!;
    expect(sql).toContain("FROM `p.d.sales`");
    expect(sql).toMatch(/ROW_NUMBER\(\) OVER \(ORDER BY m0 DESC, d0 ASC NULLS LAST\)/);
    expect(sql).toMatch(/GROUP BY 1, 3 ORDER BY other ASC, m0 DESC NULLS LAST, d0 ASC NULLS LAST$/);
  });
});
