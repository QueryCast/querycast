import { expect, it } from "vitest";
import type { Field, FieldType, Parameter } from "../../document/types";
import { clickhouseDialect } from "../clickhouseDialect";
import { databricksDialect } from "../databricksDialect";
import { bigqueryDialect, duckdbDialect, postgresDialect } from "../dialect";
import { mysqlDialect } from "../mysqlDialect";
import { parameterBindings } from "../parameters";
import { compileFormula, displayFormula, FormulaError, formulaFunctionNames, isAggregatedField } from "./index";
import { formulaCompletionToken } from "./parser";

it("rejects an indirect circular reference when validating an edited formula", () => {
  const fields: Field[] = [
    { id: "total", name: "Total", sourceName: "", type: "number", role: "metric", formula: "1" },
    { id: "double", name: "Double", sourceName: "", type: "number", role: "metric", formula: "2 * [total]" },
  ];
  expect(() => compileFormula("[Double] + 1", fields, { fieldId: "total", allowDisplayNames: true }))
    .toThrow("Circular reference to [Total] at character 1");
});

it("reports the source position of an invalid expression", () => {
  expect(() => compileFormula("1 + )", [])).toThrow(new FormulaError("Expected an expression", 4));
});

it("points to an invalid date unit", () => {
  expect(() => compileFormula('dateTrunc(today(), "weekday")', [])).toThrow(/Expected a quoted date unit.*at character 20/);
});

it("rejects a malformed membership list at the unexpected token", () => {
  expect(() => compileFormula("2 IN (1, )", [])).toThrow(new FormulaError("Expected an expression", 9));
});

const sales: Field[] = [
  { id: "revenue", name: "Revenue", sourceName: "Revenue", type: "number", role: "metric" },
  { id: "region", name: "Region", sourceName: "Region", type: "text", role: "dimension" },
];

it("flags a formula with an aggregate and accepts case-insensitive function names", () => {
  expect(compileFormula("COUNTIF([region] = \"EMEA\") / Count()", sales, { allowDisplayNames: true }).aggregated).toBe(true);
  expect(compileFormula("[revenue] * 2", sales, { allowDisplayNames: true }).aggregated).toBe(false);
});

it("lists the aggregate functions for autocomplete", () => {
  expect(formulaFunctionNames).toEqual(expect.arrayContaining(["sum", "countIf", "sumIf", "avgIf", "median", "percentile"]));
});

it("rejects an aggregated formula that does not return a number", () => {
  expect(() => compileFormula('if(count() > 1, "many", "few")', sales)).toThrow("An aggregated formula must return a number");
});

it("reports a row-level field reached through a calculated field at the reference in the formula", () => {
  const fields: Field[] = [...sales, { id: "doubled", name: "Doubled", sourceName: "", type: "number", role: "metric", formula: "[revenue] * 2" }];
  expect(() => compileFormula("sum([revenue]) + [doubled]", fields)).toThrow("outside an aggregate function at character 18");
});

it("requires a percentile between 0 and 1", () => {
  expect(() => compileFormula("percentile([revenue], 90)", sales)).toThrow("Expected a percentile between 0 and 1 at character 23");
});

const params: Parameter[] = [
  { id: "p_disc", name: "Discount", type: "number", defaultValue: 0.1 },
  { id: "p_reg", name: "Target Region", type: "text", defaultValue: "EMEA's" },
  { id: "p_flag", name: "Apply", type: "boolean", defaultValue: true },
];

it("compiles number, text, and boolean parameters to typed SQL literals and rewrites display names to ids", () => {
  const bindings = parameterBindings({ parameters: params }, { p_disc: 0.25 });

  const num = compileFormula("[Revenue] * (1 - [@Discount])", sales, { allowDisplayNames: true, parameters: bindings });
  expect(num.type).toBe("number");
  expect(num.aggregated).toBe(false);
  expect(num.formula).toBe("[revenue] * (1 - [@p_disc])");
  expect(num.sql).toBe('("revenue" * (CAST(1 AS DOUBLE) - CAST(0.25 AS DOUBLE)))');

  const txt = compileFormula('[Region] = [@Target Region]', sales, { allowDisplayNames: true, parameters: bindings });
  expect(txt.type).toBe("boolean");
  expect(txt.formula).toBe("[region] = [@p_reg]");
  expect(txt.sql).toContain("'EMEA''s'");

  const bool = compileFormula("if([@Apply], [Revenue], 0)", sales, { allowDisplayNames: true, parameters: bindings });
  expect(bool.type).toBe("number");
  expect(bool.formula).toBe("if([@p_flag], [revenue], 0)");
  expect(bool.sql).toContain("WHEN TRUE THEN");

  // Exact parameter id takes precedence over display name.
  const byId = compileFormula("[@p_disc] + 1", sales, { allowDisplayNames: true, parameters: bindings });
  expect(byId.formula).toBe("[@p_disc] + 1");
});

it("displays stored parameter ids as their current names (including after rename)", () => {
  expect(displayFormula("[revenue] * (1 - [@p_disc])", sales, params)).toBe("[Revenue] * (1 - [@Discount])");
  const renamed = params.map((p) => (p.id === "p_disc" ? { ...p, name: "Promo Rate" } : p));
  expect(displayFormula("[revenue] * (1 - [@p_disc])", sales, renamed)).toBe("[Revenue] * (1 - [@Promo Rate])");
});

it("throws FormulaError for unknown parameters and enforces parameter types", () => {
  const bindings = parameterBindings({ parameters: params });
  expect(() => compileFormula("[@Missing] + 1", sales, { allowDisplayNames: true, parameters: bindings }))
    .toThrow("Unknown parameter [@Missing] at character 1");
  expect(() => compileFormula("[Revenue] * [@Target Region]", sales, { allowDisplayNames: true, parameters: bindings }))
    .toThrow("Expected number, found text");
});

it("allows parameters inside and alongside aggregate functions", () => {
  const bindings = parameterBindings({ parameters: params }, { p_disc: 0.2 });
  const inside = compileFormula("sum([revenue] * (1 - [@p_disc]))", sales, { parameters: bindings });
  expect(inside.aggregated).toBe(true);
  expect(inside.sql).toContain("CAST(0.2 AS DOUBLE)");

  const outside = compileFormula("sum([revenue]) * (1 - [@p_disc])", sales, { parameters: bindings });
  expect(outside.aggregated).toBe(true);
  expect(outside.sql).toContain("CAST(0.2 AS DOUBLE)");

  const aggField: Field = { id: "agg_net", sourceName: "", name: "Agg Net", type: "number", role: "metric", formula: "sum([revenue]) * (1 - [@p_disc])" };
  expect(isAggregatedField(aggField, [...sales, aggField], params)).toBe(true);
  expect(isAggregatedField(aggField, [...sales, aggField])).toBe(true);
});

it("refuses calculated fields that double in size each time they use one another", () => {
  const doubling: Field[] = Array.from({ length: 40 }, (_, i) => ({ id: `f${i + 1}`, sourceName: "", name: `F${i + 1}`, type: "number", role: "metric", formula: i === 0 ? "[revenue] + 1" : `[f${i}] + [f${i}]` }));
  const fields = [...sales, ...doubling];
  expect(compileFormula("[f5] + 1", fields).type).toBe("number");
  expect(() => compileFormula("[f40] + 1", fields)).toThrow("too long");
  expect(() => compileFormula(`GREATEST(${Array(2777).fill("1").join(", ")})`, sales, { dialect: bigqueryDialect })).toThrow("written out for BigQuery");
});

it("writes each argument once on every engine, so a chain of calculated fields grows in step with its length", () => {
  const steps: [FieldType, string][] = [
    ["number", "round([revenue] / 3, [prev])"],
    ["number", "round([prev] / 3, [revenue])"],
    ["number", "round([prev] / 3, 2)"],
    ["number", "round([prev] / 3)"],
    ["number", "power(abs(-[prev]), 0.5)"],
    ["number", "length(text([prev]))"],
    ["text", "substring([prev], -3)"],
    ["text", "substring([prev], -3, 2)"],
    ["text", "substring([prev], -3, [revenue])"],
    ["text", "substring([prev], [revenue], 2)"],
    ["text", 'substring("abcdef", length([prev]) - 3, 2)'],
    ["text", "trim([prev])"],
    ["text", 'regexExtract([prev], "(a)", 1)'],
  ];
  for (const [type, step] of steps) {
    const chain: Field[] = Array.from({ length: 8 }, (_, i) => ({
      id: `s${i + 1}`, name: `S${i + 1}`, sourceName: "", type, role: "dimension",
      formula: step.replaceAll("[prev]", i > 0 ? `[s${i}]` : type === "number" ? "[revenue]" : "[region]"),
    }));
    const dialects = step.startsWith("regexExtract") ? [duckdbDialect, postgresDialect, clickhouseDialect, mysqlDialect, databricksDialect] : [duckdbDialect, postgresDialect, bigqueryDialect, clickhouseDialect, mysqlDialect, databricksDialect];
    for (const dialect of dialects) {
      const length = (depth: number) => compileFormula(`[s${depth}]`, [...sales, ...chain], { dialect }).sql.length;
      expect(length(8), `${step} on ${dialect.id}`).toBeLessThanOrEqual(2.5 * length(4));
    }
  }
});

it("rounds to a parameter's digits, or to arithmetic on numbers, as to the same written digits", () => {
  const parameters = parameterBindings({ parameters: [{ id: "p_digits", name: "Digits", type: "number", defaultValue: 2 }] });
  const written = compileFormula("round([revenue], 2)", sales).sql;
  expect(compileFormula("round([revenue], [@p_digits])", sales, { parameters }).sql).toBe(written);
  expect(compileFormula("round([revenue], 1 + 2 / 2)", sales).sql).toBe(written);
});

it("detects parameter completion tokens after [@", () => {
  expect(formulaCompletionToken("[Revenue] * (1 - [@Dis", 22)).toEqual({
    kind: "parameter",
    start: 17,
    end: 22,
    prefix: "Dis",
  });
  expect(formulaCompletionToken("[@", 2)).toEqual({
    kind: "parameter",
    start: 0,
    end: 2,
    prefix: "",
  });
  expect(formulaCompletionToken("[Rev", 4)).toEqual({
    kind: "reference",
    start: 0,
    end: 4,
    prefix: "Rev",
  });
});
