import { describe, expect, it } from "vitest";
import type { Field, FilterClause, QuerySpec, SavedFilter } from "../document/types";
import { bigqueryDialect, duckdbDialect, postgresDialect } from "./dialect";
import { buildHeatmapQuery } from "./heatmapQuery";
import { buildPivotQuery } from "./pivotQuery";
import { savedFilterPredicate } from "./savedFilters";
import {
  buildBreakdownQuery,
  buildDistinctValuesQuery,
  buildQuery,
  buildRangeQuery,
  buildRowCountQuery,
  buildTableComparisonQuery,
  buildWhereClause,
  dimensionExpr,
  filterExpr,
  hashString,
  metricExpr,
  quoteIdent,
  sqlLiteral,
  type SqlSource,
} from "./sql";

const fields: Field[] = [
  { id: "order_date", sourceName: "Order Date", name: "Order Date", type: "date", role: "dimension" },
  { id: "region", sourceName: "Region", name: "Region", type: "text", role: "dimension" },
  { id: "category", sourceName: "Category", name: "Category", type: "text", role: "dimension" },
  { id: "is_vip", sourceName: "VIP", name: "VIP", type: "boolean", role: "dimension" },
  { id: "revenue", sourceName: "Revenue", name: "Revenue", type: "number", role: "metric" },
  { id: "quantity", sourceName: "Qty", name: "Quantity", type: "number", role: "metric" },
  { id: "customer_id", sourceName: "Customer ID", name: "Customer ID", type: "text", role: "dimension" },
];

const source: SqlSource = {
  table: "sales_2025",
  fields,
};

describe("quoteIdent", () => {
  it("double-quotes identifiers and escapes embedded quotes", () => {
    expect(quoteIdent("sales")).toBe('"sales"');
    expect(quoteIdent("order date")).toBe('"order date"');
    expect(quoteIdent('a"b""c')).toBe('"a""b""""c"');
  });

  it("rejects empty strings and NUL bytes", () => {
    expect(() => quoteIdent("")).toThrow(/non-empty/);
    expect(() => quoteIdent("bad\0name")).toThrow(/NUL/);
  });
});

describe("sqlLiteral", () => {
  it("formats strings, numbers, booleans, and null", () => {
    expect(sqlLiteral("hello")).toBe("'hello'");
    expect(sqlLiteral("O'Reilly")).toBe("'O''Reilly'");
    expect(sqlLiteral("")).toBe("''");
    expect(sqlLiteral(42)).toBe("42");
    expect(sqlLiteral(-3.14)).toBe("-3.14");
    expect(sqlLiteral(-0)).toBe("0");
    expect(sqlLiteral(true)).toBe("TRUE");
    expect(sqlLiteral(false)).toBe("FALSE");
    expect(sqlLiteral(null)).toBe("NULL");
  });

  it("rejects non-finite numbers and NUL bytes in strings", () => {
    expect(() => sqlLiteral(Number.NaN)).toThrow(/finite/);
    expect(() => sqlLiteral(Number.POSITIVE_INFINITY)).toThrow(/finite/);
    expect(() => sqlLiteral(Number.NEGATIVE_INFINITY)).toThrow(/finite/);
    expect(() => sqlLiteral("bad\0val")).toThrow(/NUL/);
  });
});

describe("dimensionExpr", () => {
  it("returns quoted column for raw fields", () => {
    expect(dimensionExpr({ fieldId: "region" }, source)).toBe('"region"');
    expect(dimensionExpr({ fieldId: "order_date" }, source)).toBe('"order_date"');
  });

  it("uses date_trunc for every granularity on date fields", () => {
    expect(dimensionExpr({ fieldId: "order_date", granularity: "year" }, source)).toBe(
      `date_trunc('year', "order_date")`,
    );
    expect(dimensionExpr({ fieldId: "order_date", granularity: "quarter" }, source)).toBe(
      `date_trunc('quarter', "order_date")`,
    );
    expect(dimensionExpr({ fieldId: "order_date", granularity: "month" }, source)).toBe(
      `date_trunc('month', "order_date")`,
    );
    expect(dimensionExpr({ fieldId: "order_date", granularity: "week" }, source)).toBe(
      `date_trunc('week', "order_date")`,
    );
    expect(dimensionExpr({ fieldId: "order_date", granularity: "day" }, source)).toBe(
      `date_trunc('day', "order_date")`,
    );
  });

  it("ignores granularity on non-date fields", () => {
    expect(dimensionExpr({ fieldId: "region", granularity: "month" }, source)).toBe('"region"');
  });

  it("throws a clear error for unknown fields or invalid granularities", () => {
    expect(() => dimensionExpr({ fieldId: "missing" }, source)).toThrow(/Unknown field "missing"/);
    expect(() =>
      dimensionExpr(
        { fieldId: "order_date", granularity: "decade" as unknown as "year" },
        source,
      ),
    ).toThrow(/Invalid date granularity/);
  });
});

describe("metricExpr", () => {
  it("builds every supported aggregation", () => {
    expect(metricExpr({ fieldId: "revenue", agg: "sum" }, source)).toBe('SUM("revenue")');
    expect(metricExpr({ fieldId: "revenue", agg: "avg" }, source)).toBe('AVG("revenue")');
    expect(metricExpr({ fieldId: "revenue", agg: "min" }, source)).toBe('MIN("revenue")');
    expect(metricExpr({ fieldId: "revenue", agg: "max" }, source)).toBe('MAX("revenue")');
    expect(metricExpr({ fieldId: "revenue", agg: "count" }, source)).toBe('COUNT("revenue")');
    expect(metricExpr({ fieldId: "customer_id", agg: "count_distinct" }, source)).toBe(
      'COUNT(DISTINCT "customer_id")',
    );
    expect(metricExpr({ fieldId: "*", agg: "count" }, source)).toBe("COUNT(*)");
  });

  it("rejects wildcard * with non-count aggregations and unknown fields", () => {
    expect(() => metricExpr({ fieldId: "*", agg: "sum" }, source)).toThrow(/only valid with "count"/);
    expect(() => metricExpr({ fieldId: "*", agg: "count_distinct" }, source)).toThrow(
      /only valid with "count"/,
    );
    expect(() => metricExpr({ fieldId: "nope", agg: "sum" }, source)).toThrow(/Unknown field "nope"/);
  });
});

describe("filterExpr", () => {
  it("handles 'in' filters with scalars, nulls, null-only, and empty values", () => {
    expect(
      filterExpr({ kind: "in", dimension: { fieldId: "region" }, values: ["US", "EU"] }, source),
    ).toBe(`"region" IN ('US', 'EU')`);

    expect(
      filterExpr(
        { kind: "in", dimension: { fieldId: "region" }, values: ["US", null, "EU"] },
        source,
      ),
    ).toBe(`("region" IN ('US', 'EU') OR "region" IS NULL)`);

    expect(
      filterExpr({ kind: "in", dimension: { fieldId: "region" }, values: [null] }, source),
    ).toBe(`"region" IS NULL`);

    expect(
      filterExpr({ kind: "in", dimension: { fieldId: "region" }, values: [] }, source),
    ).toBe("FALSE");

    expect(
      filterExpr(
        { kind: "in", dimension: { fieldId: "is_vip" }, values: [true, false] },
        source,
      ),
    ).toBe(`"is_vip" IN (TRUE, FALSE)`);
  });

  it("handles 'range' filters on numbers", () => {
    expect(
      filterExpr(
        { kind: "range", dimension: { fieldId: "revenue" }, from: 10, to: 100 },
        source,
      ),
    ).toBe(`"revenue" >= 10 AND "revenue" <= 100`);

    expect(
      filterExpr({ kind: "range", dimension: { fieldId: "revenue" }, from: 50 }, source),
    ).toBe(`"revenue" >= 50`);

    expect(
      filterExpr({ kind: "range", dimension: { fieldId: "revenue" }, to: 250.5 }, source),
    ).toBe(`"revenue" <= 250.5`);

    expect(filterExpr({ kind: "range", dimension: { fieldId: "revenue" } }, source)).toBe("TRUE");
  });

  it("handles 'range' filters on date fields with inclusive whole-day semantics", () => {
    expect(
      filterExpr(
        {
          kind: "range",
          dimension: { fieldId: "order_date" },
          from: "2025-01-01",
          to: "2025-01-31",
        },
        source,
      ),
    ).toBe(
      `"order_date" >= TIMESTAMP '2025-01-01' AND "order_date" < TIMESTAMP '2025-01-31' + INTERVAL 1 DAY`,
    );

    // Explicit timestamp on `to` uses <= TIMESTAMP without + INTERVAL 1 DAY
    expect(
      filterExpr(
        {
          kind: "range",
          dimension: { fieldId: "order_date" },
          from: "2025-01-01T09:00:00",
          to: "2025-01-31T17:30:00",
        },
        source,
      ),
    ).toBe(
      `"order_date" >= TIMESTAMP '2025-01-01T09:00:00' AND "order_date" <= TIMESTAMP '2025-01-31T17:30:00'`,
    );

    expect(
      filterExpr(
        {
          kind: "range",
          dimension: { fieldId: "order_date", granularity: "month" },
          from: "2025-01-01",
        },
        source,
      ),
    ).toBe(`date_trunc('month', "order_date") >= TIMESTAMP '2025-01-01'`);
  });
});

describe("buildQuery", () => {
  it("returns null when spec has neither dimensions nor metrics", () => {
    const empty: QuerySpec = { dimensions: [], metrics: [], filters: [], sort: [] };
    expect(buildQuery(empty, source)).toBeNull();
  });

  it("builds a scorecard query (metrics only, no GROUP BY, no ORDER BY)", () => {
    const spec: QuerySpec = {
      dimensions: [],
      metrics: [
        { fieldId: "revenue", agg: "sum" },
        { fieldId: "*", agg: "count" },
      ],
      filters: [],
      sort: [],
    };
    expect(buildQuery(spec, source)).toBe(
      `SELECT SUM("revenue") AS m0, COUNT(*) AS m1 FROM "sales_2025"`,
    );
  });

  it("builds a categorical bar chart query with default sort (m0 DESC NULLS LAST)", () => {
    const spec: QuerySpec = {
      dimensions: [{ fieldId: "region" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [{ kind: "in", dimension: { fieldId: "category" }, values: ["Books", "Games"] }],
      sort: [],
      limit: 20,
    };
    expect(buildQuery(spec, source)).toBe(
      `SELECT "region" AS d0, SUM("revenue") AS m0 FROM "sales_2025" WHERE "category" IN ('Books', 'Games') GROUP BY "region" ORDER BY m0 DESC NULLS LAST LIMIT 20`,
    );
  });

  it("builds a time-series query with default sort (d0 ASC NULLS LAST)", () => {
    const spec: QuerySpec = {
      dimensions: [{ fieldId: "order_date", granularity: "month" }],
      metrics: [
        { fieldId: "revenue", agg: "sum" },
        { fieldId: "customer_id", agg: "count_distinct" },
      ],
      filters: [],
      sort: [],
    };
    const extra: FilterClause[] = [
      {
        kind: "range",
        dimension: { fieldId: "order_date" },
        from: "2025-01-01",
        to: "2025-06-30",
      },
    ];
    expect(buildQuery(spec, source, extra)).toBe(
      `SELECT date_trunc('month', "order_date") AS d0, SUM("revenue") AS m0, COUNT(DISTINCT "customer_id") AS m1 FROM "sales_2025" WHERE "order_date" >= TIMESTAMP '2025-01-01' AND "order_date" < TIMESTAMP '2025-06-30' + INTERVAL 1 DAY GROUP BY date_trunc('month', "order_date") ORDER BY d0 ASC NULLS LAST`,
    );
  });

  it("builds a distinct-values query when dimensions exist without metrics", () => {
    const spec: QuerySpec = {
      dimensions: [{ fieldId: "region" }, { fieldId: "category" }],
      metrics: [],
      filters: [],
      sort: [],
    };
    expect(buildQuery(spec, source)).toBe(
      `SELECT "region" AS d0, "category" AS d1 FROM "sales_2025" GROUP BY "region", "category" ORDER BY d0 ASC NULLS LAST`,
    );
  });

  it("validates sort aliases and drops invalid ones, falling back to default if none remain", () => {
    const baseSpec: QuerySpec = {
      dimensions: [{ fieldId: "region" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [
        { column: "m99", dir: "asc" },
        { column: "d0", dir: "asc" },
        { column: "d0", dir: "desc" }, // duplicate column ignored
        { column: "d1", dir: "desc" },
      ],
    };
    expect(buildQuery(baseSpec, source)).toBe(
      `SELECT "region" AS d0, SUM("revenue") AS m0 FROM "sales_2025" GROUP BY "region" ORDER BY d0 ASC NULLS LAST`,
    );

    const allInvalid: QuerySpec = {
      ...baseSpec,
      sort: [
        { column: "m5", dir: "asc" },
        { column: "revenue", dir: "desc" },
      ],
    };
    expect(buildQuery(allInvalid, source)).toBe(
      `SELECT "region" AS d0, SUM("revenue") AS m0 FROM "sales_2025" GROUP BY "region" ORDER BY m0 DESC NULLS LAST`,
    );
  });

  it("merges spec.filters and extraFilters with AND, omitting unbounded no-op ranges", () => {
    const spec: QuerySpec = {
      dimensions: [{ fieldId: "region" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [{ kind: "range", dimension: { fieldId: "revenue" } }], // no-op TRUE
      sort: [],
    };
    const extra: FilterClause[] = [
      { kind: "in", dimension: { fieldId: "is_vip" }, values: [true] },
    ];
    expect(buildQuery(spec, source, extra)).toBe(
      `SELECT "region" AS d0, SUM("revenue") AS m0 FROM "sales_2025" WHERE "is_vip" IN (TRUE) GROUP BY "region" ORDER BY m0 DESC NULLS LAST`,
    );
  });

  it("neutralises SQL injection attempts in values, identifiers, sort columns, and dates", () => {
    const hostileSource: SqlSource = {
      table: 'sales"; DROP TABLE users; --',
      fields: [
        {
          id: 'col"name; DELETE FROM x',
          sourceName: "bad",
          name: "bad",
          type: "text",
          role: "dimension",
        },
        {
          id: "dt",
          sourceName: "dt",
          name: "dt",
          type: "date",
          role: "dimension",
        },
      ],
    };

    const spec: QuerySpec = {
      dimensions: [{ fieldId: 'col"name; DELETE FROM x' }],
      metrics: [{ fieldId: "*", agg: "count" }],
      filters: [
        {
          kind: "in",
          dimension: { fieldId: 'col"name; DELETE FROM x' },
          values: ["a') OR 1=1; DROP TABLE sales; --"],
        },
        {
          kind: "range",
          dimension: { fieldId: "dt" },
          from: "2025-01-01'; DROP TABLE x; --",
        },
      ],
      sort: [{ column: "m0; DROP TABLE sales; --", dir: "desc" }],
    };

    const sql = buildQuery(spec, hostileSource);
    expect(sql).toBe(
      `SELECT "col""name; DELETE FROM x" AS d0, COUNT(*) AS m0 FROM "sales""; DROP TABLE users; --" WHERE "col""name; DELETE FROM x" IN ('a'') OR 1=1; DROP TABLE sales; --') AND "dt" >= TIMESTAMP '2025-01-01''; DROP TABLE x; --' GROUP BY "col""name; DELETE FROM x" ORDER BY m0 DESC NULLS LAST`,
    );
  });

  it("rejects invalid limits", () => {
    const spec: QuerySpec = {
      dimensions: [{ fieldId: "region" }],
      metrics: [],
      filters: [],
      sort: [],
      limit: -1,
    };
    expect(() => buildQuery(spec, source)).toThrow(/non-negative integer/);
    expect(() => buildQuery({ ...spec, limit: 1.5 }, source)).toThrow(/non-negative integer/);
    expect(() => buildQuery({ ...spec, limit: Number.MAX_SAFE_INTEGER + 1 }, source)).toThrow(/non-negative integer/);
    // A huge page offset would format in scientific notation (e.g. OFFSET 1.8e+19) and produce malformed SQL.
    expect(() => buildQuery({ ...spec, limit: undefined }, source, [], { limit: 10, offset: Number.MAX_SAFE_INTEGER * 10 })).toThrow(
      /non-negative integer/,
    );
    expect(buildQuery({ ...spec, limit: 0 }, source)).toContain("LIMIT 0");
    expect(buildQuery({ ...spec, limit: undefined }, source, [], { limit: 10, offset: 20 })).toContain("LIMIT 10 OFFSET 20");
  });
});

describe("buildDistinctValuesQuery and buildRangeQuery", () => {
  it("builds distinct values query with row counts, filters, and default/custom limit", () => {
    expect(buildDistinctValuesQuery({ fieldId: "region" }, source, [])).toBe(
      `SELECT "region" AS value, COUNT(*) AS count FROM "sales_2025" GROUP BY "region" ORDER BY count DESC, value ASC NULLS LAST LIMIT 500`,
    );

    expect(
      buildDistinctValuesQuery(
        { fieldId: "order_date", granularity: "year" },
        source,
        [{ kind: "in", dimension: { fieldId: "region" }, values: ["US"] }],
        50,
      ),
    ).toBe(
      `SELECT date_trunc('year', "order_date") AS value, COUNT(*) AS count FROM "sales_2025" WHERE "region" IN ('US') GROUP BY date_trunc('year', "order_date") ORDER BY count DESC, value ASC NULLS LAST LIMIT 50`,
    );
  });

  it("builds range query for min/max", () => {
    expect(buildRangeQuery({ fieldId: "order_date" }, source, [])).toBe(
      `SELECT MIN("order_date") AS min, MAX("order_date") AS max FROM "sales_2025"`,
    );

    expect(
      buildRangeQuery({ fieldId: "revenue" }, source, [
        { kind: "in", dimension: { fieldId: "region" }, values: ["EU"] },
      ]),
    ).toBe(
      `SELECT MIN("revenue") AS min, MAX("revenue") AS max FROM "sales_2025" WHERE "region" IN ('EU')`,
    );
  });
});

describe("determinism and hashString", () => {
  it("produces byte-identical SQL and identical hashes for identical specs", () => {
    const makeSpec = (): QuerySpec => ({
      dimensions: [
        { fieldId: "region" },
        { fieldId: "order_date", granularity: "week" },
      ],
      metrics: [
        { fieldId: "revenue", agg: "sum" },
        { fieldId: "quantity", agg: "avg" },
      ],
      filters: [
        { kind: "in", dimension: { fieldId: "category" }, values: ["A", null, "B"] },
      ],
      sort: [{ column: "m0", dir: "desc" }],
      limit: 100,
    });

    const sql1 = buildQuery(makeSpec(), source)!;
    const sql2 = buildQuery(makeSpec(), source)!;
    expect(sql1).toBe(sql2);
    expect(hashString(sql1)).toBe(hashString(sql2));
  });

  it("produces compact base36 hashes that distinguish close inputs", () => {
    const h1 = hashString('SELECT "a" AS d0 FROM "t" LIMIT 10');
    const h2 = hashString('SELECT "a" AS d0 FROM "t" LIMIT 11');
    const h3 = hashString("");

    expect(h1).toMatch(/^[0-9a-z]+$/);
    expect(h2).toMatch(/^[0-9a-z]+$/);
    expect(h3).toMatch(/^[0-9a-z]+$/);
    expect(h1).not.toBe(h2);
    expect(h1).not.toBe(h3);
  });
});

describe("saved filter predicates", () => {
  const makeSaved = (overrides: Partial<SavedFilter>): SavedFilter => ({
    id: "flt_1",
    name: "Test filter",
    dataSourceId: "ds_sales",
    mode: "include",
    match: "all",
    conditions: [],
    ...overrides,
  });

  it("compiles include and exclude modes with COALESCE and all/any combinators", () => {
    const incAll = savedFilterPredicate(
      makeSaved({
        mode: "include",
        match: "all",
        conditions: [
          { fieldId: "region", op: "equals", values: ["North", "South"] },
          { fieldId: "revenue", op: "gt", value: 100 },
        ],
      }),
    );
    expect(filterExpr(incAll, source)).toBe(
      `COALESCE(("region" IN ('North', 'South') AND "revenue" > 100), FALSE)`,
    );

    const excAny = savedFilterPredicate(
      makeSaved({
        mode: "exclude",
        match: "any",
        conditions: [
          { fieldId: "region", op: "equals", values: ["North"] },
          { fieldId: "is_vip", op: "equals", values: [false] },
        ],
      }),
    );
    expect(filterExpr(excAny, source)).toBe(
      `NOT COALESCE(("region" IN ('North') OR "is_vip" IN (FALSE)), FALSE)`,
    );
  });

  it("compiles equals with null handling, contains, startsWith, regex and isNull", () => {
    expect(
      filterExpr(
        savedFilterPredicate(makeSaved({ conditions: [{ fieldId: "region", op: "equals", values: ["North", null, "North"] }] })),
        source,
      ),
    ).toBe(`COALESCE((("region" IN ('North') OR "region" IS NULL)), FALSE)`);

    expect(
      filterExpr(
        savedFilterPredicate(makeSaved({ conditions: [{ fieldId: "region", op: "equals", values: [null] }] })),
        source,
      ),
    ).toBe(`COALESCE(("region" IS NULL), FALSE)`);

    expect(
      filterExpr(
        savedFilterPredicate(makeSaved({ conditions: [{ fieldId: "category", op: "contains", value: "50%_off\\x'y" }] })),
        source,
      ),
    ).toBe(`COALESCE((CAST("category" AS VARCHAR) ILIKE '%50\\%\\_off\\\\x''y%' ESCAPE '\\'), FALSE)`);

    expect(
      filterExpr(
        savedFilterPredicate(makeSaved({ conditions: [{ fieldId: "category", op: "startsWith", value: "pre_100%" }] })),
        source,
      ),
    ).toBe(`COALESCE((CAST("category" AS VARCHAR) ILIKE 'pre\\_100\\%%' ESCAPE '\\'), FALSE)`);

    expect(
      filterExpr(
        savedFilterPredicate(makeSaved({ conditions: [{ fieldId: "region", op: "regex", value: "(?i)^o'reilly" }] })),
        source,
      ),
    ).toBe(`COALESCE((regexp_matches(CAST("region" AS VARCHAR), '(?i)^o''reilly')), FALSE)`);

    expect(
      filterExpr(
        savedFilterPredicate(makeSaved({ mode: "exclude", conditions: [{ fieldId: "region", op: "isNull" }] })),
        source,
      ),
    ).toBe(`NOT COALESCE(("region" IS NULL), FALSE)`);
  });

  it("compiles numeric and date comparisons including date-only upper bounds", () => {
    expect(
      filterExpr(
        savedFilterPredicate(
          makeSaved({
            conditions: [
              { fieldId: "revenue", op: "gt", value: 1 },
              { fieldId: "revenue", op: "gte", value: 2 },
              { fieldId: "revenue", op: "lt", value: 9 },
              { fieldId: "revenue", op: "lte", value: 10 },
              { fieldId: "revenue", op: "between", value: 3, to: 7 },
            ],
          }),
        ),
        source,
      ),
    ).toBe(
      `COALESCE(("revenue" > 1 AND "revenue" >= 2 AND "revenue" < 9 AND "revenue" <= 10 AND ("revenue" >= 3 AND "revenue" <= 7)), FALSE)`,
    );

    expect(
      filterExpr(
        savedFilterPredicate(
          makeSaved({
            conditions: [
              { fieldId: "order_date", op: "gt", value: "2024-01-01" },
              { fieldId: "order_date", op: "gte", value: "2024-01-01" },
              { fieldId: "order_date", op: "lt", value: "2024-02-01" },
              { fieldId: "order_date", op: "lte", value: "2024-01-31" },
              { fieldId: "order_date", op: "lte", value: "2024-01-31T12:30:00" },
              { fieldId: "order_date", op: "between", value: "2024-01-01", to: "2024-01-31" },
            ],
          }),
        ),
        source,
      ),
    ).toBe(
      `COALESCE(("order_date" > TIMESTAMP '2024-01-01' AND "order_date" >= TIMESTAMP '2024-01-01' AND "order_date" < TIMESTAMP '2024-02-01' AND "order_date" < TIMESTAMP '2024-01-31' + INTERVAL 1 DAY AND "order_date" <= TIMESTAMP '2024-01-31T12:30:00' AND ("order_date" >= TIMESTAMP '2024-01-01' AND "order_date" < TIMESTAMP '2024-01-31' + INTERVAL 1 DAY)), FALSE)`,
    );
  });

  it("treats a filter with no conditions as a no-op omitted from WHERE", () => {
    const empty = savedFilterPredicate(makeSaved({ conditions: [] }));
    expect(filterExpr(empty, source)).toBe("TRUE");
    expect(buildWhereClause([empty], source)).toBeNull();
  });

  it("supports row-level calculated fields and throws exact errors for unknown or aggregated fields", () => {
    const calcSource: SqlSource = {
      ...source,
      fields: [
        ...fields,
        { id: "net", sourceName: "", name: "Net", type: "number", role: "metric", formula: "[revenue] * 2" },
        { id: "avg_rev", sourceName: "", name: "Avg Rev", type: "number", role: "metric", formula: "sum([revenue]) / count([revenue])" },
      ],
    };

    expect(
      filterExpr(
        savedFilterPredicate(makeSaved({ conditions: [{ fieldId: "net", op: "gte", value: 50 }] })),
        calcSource,
      ),
    ).toBe(`COALESCE((("revenue" * CAST(2 AS DOUBLE)) >= 50), FALSE)`);

    expect(() =>
      filterExpr(
        savedFilterPredicate(
          makeSaved({ name: "Not refunds", conditions: [{ fieldId: "gone", op: "equals", values: ["x"] }] }),
        ),
        calcSource,
      ),
    ).toThrow("Filter “Not refunds” uses a field that no longer exists");

    expect(() =>
      filterExpr(
        savedFilterPredicate(
          makeSaved({ name: "High average", conditions: [{ fieldId: "avg_rev", op: "gt", value: 10 }] }),
        ),
        calcSource,
      ),
    ).toThrow("Filter “High average” uses an aggregated field");
  });

  it("threads saved filter predicates through every SQL query builder", () => {
    const pred = savedFilterPredicate(
      makeSaved({ mode: "exclude", conditions: [{ fieldId: "region", op: "equals", values: ["North"] }] }),
    );
    const frag = `NOT COALESCE(("region" IN ('North')), FALSE)`;
    const spec: QuerySpec = {
      dimensions: [{ fieldId: "region" }, { fieldId: "category" }],
      metrics: [{ fieldId: "revenue", agg: "sum" }],
      filters: [],
      sort: [],
    };

    expect(buildWhereClause([pred], source)).toBe(`WHERE ${frag}`);
    expect(buildQuery(spec, source, [pred])).toContain(`WHERE ${frag}`);
    expect(buildRowCountQuery(spec, source, [pred])).toContain(`WHERE ${frag}`);
    expect(buildBreakdownQuery(spec, source, [pred], [pred])).toContain(`WHERE ${frag}`);
    expect(buildTableComparisonQuery(spec, source, [pred], [pred])).toContain(`WHERE ${frag}`);
    expect(buildDistinctValuesQuery({ fieldId: "region" }, source, [pred])).toContain(`WHERE ${frag}`);
    expect(buildRangeQuery({ fieldId: "revenue" }, source, [pred])).toContain(`WHERE ${frag}`);
    expect(buildHeatmapQuery(spec, source, [pred])).toContain(`WHERE ${frag}`);
    expect(buildPivotQuery({ ...spec, pivotColumns: 1 }, source, [pred])).toContain(`WHERE ${frag}`);
  });
});

describe("metric calculations", () => {
  it.each([
    { dialect: duckdbDialect, table: "sales", double: "DOUBLE" },
    { dialect: bigqueryDialect, table: "project.dataset.sales", double: "FLOAT64" },
    { dialect: postgresDialect, table: '"public"."sales"', double: "DOUBLE PRECISION" },
  ])("windows filtered groups in base order before limiting ($double)", ({ dialect, table, double }) => {
    const spec: QuerySpec = {
      dimensions: [{ fieldId: "region" }],
      metrics: [
        { fieldId: "*", agg: "count", showAs: "runningTotal" },
        { fieldId: "*", agg: "count", showAs: "percentOfTotal" },
        { fieldId: "revenue", agg: "sum", showAs: "difference" },
        { fieldId: "quantity", agg: "sum", showAs: "percentChange" },
      ],
      filters: [{ kind: "range", dimension: { fieldId: "quantity" }, from: 1 }],
      sort: [{ column: "m0", dir: "asc" }],
      limit: 2,
    };
    const sql = buildQuery(spec, { table, fields, dialect });
    const order = "ORDER BY __base.m0 ASC NULLS LAST, __base.d0 ASC NULLS LAST";
    expect(sql).toContain(`SUM(m0) OVER (${order} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)`);
    expect(sql).toContain(`CAST(m1 AS ${double}) / NULLIF(SUM(m1) OVER (), 0)`);
    expect(sql).toContain(`- LAG(CAST(m2 AS ${double})) OVER (${order})`);
    expect(sql).toContain(`/ NULLIF(ABS(LAG(CAST(m3 AS ${double})) OVER (${order})), 0)`);
    expect(sql).toContain(`WHERE ${dialect.quoteIdent("quantity")} >= 1 GROUP BY ${dialect.quoteIdent("region")}) AS __base ${order} LIMIT 2`);

    const [revenue, quantity] = [dialect.quoteIdent("revenue"), dialect.quoteIdent("quantity")];
    const breakdown = buildBreakdownQuery({ ...spec, dimensions: [...spec.dimensions, { fieldId: "category" }] }, { table, fields, dialect });
    expect(breakdown).toContain(`COUNT(*) AS __m1, SUM(${revenue}) AS __m2, SUM(${quantity}) AS __m3, SUM(COUNT(*)) OVER () AS __t1 FROM`);
    expect(breakdown).toContain(`CAST(m1 AS ${double}) / NULLIF(__t1, 0)`);
    expect(breakdown).toContain("OVER (PARTITION BY __brk ORDER BY __crk ROWS");

    const paged = buildQuery(spec, { table, fields, dialect }, [], { limit: 10, offset: 20 });
    expect(paged).toContain(`AS m3, __rows FROM (SELECT `);
    expect(paged).toContain(`LEAST(COUNT(*) OVER (), 2) AS __rows FROM ${dialect.tableRef(table)} WHERE`);
    expect(paged).toContain(`) AS __base ${order} LIMIT 10 OFFSET 20`);

    const totalsSpec: QuerySpec = { dimensions: [], metrics: spec.metrics, filters: [], sort: [] };
    const groupSums = `CROSS JOIN (SELECT SUM(__v1) AS __t1 FROM (SELECT COUNT(*) AS __v1 FROM ${dialect.tableRef(table)} GROUP BY ${dialect.quoteIdent("region")})) AS __groups`;
    expect(buildQuery(totalsSpec, { table, fields, dialect }, [], undefined, spec.dimensions)).toBe(
      `SELECT m0 AS m0, CAST(__t1 AS ${double}) / NULLIF(__t1, 0) AS m1, CAST(NULL AS ${double}) AS m2, CAST(NULL AS ${double}) AS m3 ` +
        `FROM (SELECT COUNT(*) AS m0, COUNT(*) AS m1, SUM(${revenue}) AS m2, SUM(${quantity}) AS m3 FROM ${dialect.tableRef(table)}) AS __base ${groupSums}`,
    );
    expect(buildTableComparisonQuery(totalsSpec, { table, fields, dialect }, [], [], undefined, undefined, spec.dimensions)).toContain(`AS __base ${groupSums}), __prev AS (`);

    const comparison = buildTableComparisonQuery(spec, { table, fields, dialect }, [], []);
    const periodOrder = "ORDER BY m0 ASC NULLS LAST, d0 ASC NULLS LAST";
    expect(comparison).toContain(`SELECT __base.*, SUM(m0) OVER (${periodOrder} ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS __shown0,`);
    expect(comparison).toContain(`(CAST(__cur.__shown2 AS ${double}) - CAST(__prev.__shown2 AS ${double})) AS m2_delta`);
    expect(comparison).toContain("ORDER BY __cur.m0 ASC NULLS LAST, __cur.d0 ASC NULLS LAST LIMIT 2");
  });
});
