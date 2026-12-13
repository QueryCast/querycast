import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { QueryResult } from "./result";
import { buildChartQueryBundle, runChartQueryBundle } from "./widgetQueryBundle";

it("publishes the current result bundle only after its comparison is available", async () => {
  const main = { columns: ["m0"], rows: [[20]] };
  const comparison = { columns: ["m0"], rows: [[10]] };
  let finishComparison: (value: QueryResult) => void = () => {};
  const pendingComparison = new Promise<QueryResult>((resolve) => {
    finishComparison = resolve;
  });
  const run = vi.fn((sql: string) => (sql === "current" ? Promise.resolve(main) : pendingComparison));
  const pending = runChartQueryBundle({ main: "current", comparison: "previous" }, run);

  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));
  expect(await Promise.race([pending.then(() => "settled"), setImmediate("pending")])).toBe("pending");

  finishComparison(comparison);
  expect(await pending).toEqual({ main, comparison });
});

it("resolves sparkline and sparklineComparison together with main", async () => {
  const main = { columns: ["m0"], rows: [[70]] };
  const sparkline = { columns: ["d0", "m0"], rows: [["2024-03-01T00:00:00", 70]] };
  const sparklineComparison = { columns: ["d0", "m0"], rows: [["2024-02-01T00:00:00", 40]] };
  const results = await runChartQueryBundle(
    { main: "m", sparkline: "s", sparklineComparison: "sc" },
    async (sql) => (sql === "m" ? main : sql === "s" ? sparkline : sparklineComparison),
  );
  expect(results).toEqual({ main, sparkline, sparklineComparison });
});

it("caps pie slices in SQL with an Other row rather than a LIMIT, while bar limits still constrain SQL", () => {
  const source = { table: "sales", fields: [
    { id: "category", sourceName: "category", name: "Category", type: "text" as const, role: "dimension" as const },
    { id: "value", sourceName: "value", name: "Value", type: "number" as const, role: "metric" as const },
  ] };
  const widget: import("../document/types").DataWidget = {
    id: "w", type: "pie", dataSourceId: "ds", layout: { x: 0, y: 0, w: 6, h: 4 },
    query: { dimensions: [{ fieldId: "category" }], metrics: [{ fieldId: "value", agg: "sum" }], filters: [], sort: [], limit: 3 },
    style: {},
  };
  const pie = buildChartQueryBundle(widget, source, { filters: {}, drill: {} });
  expect(pie.spec.limit).toBe(3);
  expect(pie.queries?.main).not.toMatch(/\bLIMIT\b/i);
  expect(pie.queries?.main).toContain("__rk > 3 AS other");
  const bar = buildChartQueryBundle({ ...widget, type: "bar" }, source, { filters: {}, drill: {} });
  expect(bar.queries?.main).toMatch(/LIMIT 3/);
});
