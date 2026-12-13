import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEmptyReport, createPage } from "../document/factory";
import type { Aggregation, DataSource, DataWidget, DimensionRef, Field, MetricRef, QuerySpec, ScalarValue } from "../document/types";
import { createWidgetQuerySession, type WidgetQuerySession } from "./widgetResults";

// Runs each widget against an aggregated-field twin that cannot be re-aggregated, serving as the raw-row oracle.
type Agg = Aggregation | "rows";
const AGGS: Agg[] = ["sum", "avg", "min", "max", "count", "count_distinct", "rows"];
const FORMULA: Record<Agg, (field: string) => string> = {
  sum: (f) => `sum([${f}])`,
  avg: (f) => `avg([${f}])`,
  min: (f) => `min([${f}])`,
  max: (f) => `max([${f}])`,
  count: (f) => `count([${f}])`,
  count_distinct: (f) => `countDistinct([${f}])`,
  rows: () => "count()",
};

const calcId = (agg: Agg, field: string) => `calc_${agg}_${field}`;
const baseFields: Field[] = [
  { id: "cat", sourceName: "Cat", name: "Cat", type: "text", role: "dimension" },
  { id: "seg", sourceName: "Seg", name: "Seg", type: "text", role: "dimension" },
  { id: "amount", sourceName: "Amount", name: "Amount", type: "number", role: "metric" },
  { id: "qty", sourceName: "Qty", name: "Qty", type: "number", role: "metric" },
  { id: "day", sourceName: "Day", name: "Day", type: "date", role: "dimension" },
];
const source: DataSource = {
  id: "s",
  name: "S",
  kind: "csv",
  fileName: "s.csv",
  fields: [
    ...baseFields,
    ...AGGS.flatMap((agg) =>
      ["amount", "qty"].map((f): Field => ({ id: calcId(agg, f), sourceName: "", name: calcId(agg, f), type: "number", role: "metric", formula: FORMULA[agg](f) })),
    ),
  ],
};

let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = <T,>(values: readonly T[]): T => values[Math.floor(rnd() * values.length)]!;
const rows: Record<string, ScalarValue>[] = Array.from({ length: 90 }, () => ({
  Cat: pick(["A", "B", "C", "D", null]),
  Seg: pick(["s1", "s2", "s3", "s4", "s5", "s6", null]),
  Amount: rnd() < 0.1 ? null : Math.floor(rnd() * 40) / 4 - 2,
  Qty: rnd() < 0.1 ? null : Math.floor(rnd() * 5),
  Day: pick(["2024-01-20", "2024-02-05", "2024-02-17", "2024-03-02", "2024-03-15", "2024-03-28"]),
}));
rows.push({ Cat: "E", Seg: "s1", Amount: null, Qty: 1, Day: "2024-03-02" }, { Cat: "E", Seg: "s2", Amount: null, Qty: 2, Day: "2024-02-05" });

const metric = (agg: Agg, field: string): MetricRef => (agg === "rows" ? { fieldId: "*", agg: "count" } : { fieldId: field, agg });

function widget(dimensions: DimensionRef[], metrics: MetricRef[], query: Partial<QuerySpec>, comparison: boolean): DataWidget {
  return {
    id: "w",
    type: "bar",
    dataSourceId: source.id,
    layout: { x: 0, y: 0, w: 8, h: 6 },
    query: { dimensions, metrics, filters: [], sort: [], breakdownLimit: 3, ...query },
    style: {},
    ...(comparison && { dateRange: { kind: "fixed", from: "2024-03-01", to: "2024-03-31" }, comparison: "previousPeriod" }),
  };
}

function twin(w: DataWidget, aggs: Agg[], fields: string[]): DataWidget {
  return { ...w, query: { ...w.query, metrics: aggs.map((agg, i) => ({ fieldId: calcId(agg, fields[i]!) })) } };
}

let session: WidgetQuerySession;

async function run(w: DataWidget) {
  const report = { ...createEmptyReport(), dataSources: [source], pages: [{ ...createPage(), widgets: [w] }] };
  const result = await session.run({ report, widgetId: w.id, interaction: { filters: {}, drill: {} } });
  if (!("main" in result)) throw new Error("expected a chart result");
  return result;
}

async function expectSameAsRawRows(w: DataWidget, aggs: Agg[], fields: string[]) {
  const actual = await run(w);
  const reference = await run(twin(w, aggs, fields));
  expect(actual.main.rows.length).toBeGreaterThan(0);
  expect(actual.main).toEqual(reference.main);
  expect(actual.comparison).toEqual(reference.comparison);
  expect(actual.comparisonStatus).toEqual(reference.comparisonStatus);
  return actual;
}

const SORTS: { name: string; query: Partial<QuerySpec>; metrics: 1 | 2 }[] = [
  { name: "default order", query: {}, metrics: 1 },
  { name: "first metric ascending, top 2 categories", query: { sort: [{ column: "m0", dir: "asc" }], limit: 2 }, metrics: 1 },
  { name: "category descending, default ten values", query: { sort: [{ column: "d0", dir: "desc" }], breakdownLimit: undefined }, metrics: 1 },
  { name: "second metric descending, top 3 categories", query: { sort: [{ column: "m1", dir: "desc" }], limit: 3 }, metrics: 2 },
];

describe("breakdown results match the raw-row breakdown query", () => {
  beforeAll(async () => {
    session = await createWidgetQuerySession(source, rows);
  }, 30_000);

  afterAll(() => {
    session?.dispose();
  });
  for (const agg of AGGS) {
    it(`${agg}: every sort x Others x comparison`, async () => {
      let sawOthers = false;
      for (const sort of SORTS) {
        for (const others of [false, true]) {
          for (const comparison of [false, true]) {
            const fields = sort.metrics === 1 ? ["amount"] : ["amount", "qty"];
            const aggs = fields.map(() => agg);
            const w = widget([{ fieldId: "cat" }, { fieldId: "seg" }], fields.map((f) => metric(agg, f)), { ...sort.query, breakdownOthers: others }, comparison);
            const result = await expectSameAsRawRows(w, aggs, fields);
            sawOthers ||= result.main.rows.some((r) => r[r.length - 1] === true);
          }
        }
      }
      expect(sawOthers).toBe(true);
    });
  }

  it("a date category by month, every aggregation x Others x comparison", async () => {
    for (const agg of AGGS) {
      for (const others of [false, true]) {
        for (const comparison of [false, true]) {
          const w = widget([{ fieldId: "day", granularity: "month" }, { fieldId: "seg" }], [metric(agg, "amount")], { breakdownOthers: others }, comparison);
          await expectSameAsRawRows(w, [agg], ["amount"]);
        }
      }
    }
  });

  it("mixed metrics, one of them not re-aggregable", async () => {
    for (const others of [false, true]) {
      const w = widget([{ fieldId: "cat" }, { fieldId: "seg" }], [metric("sum", "amount"), metric("count_distinct", "qty")], { breakdownOthers: others }, false);
      await expectSameAsRawRows(w, ["sum", "count_distinct"], ["amount", "qty"]);
    }
  });
});
