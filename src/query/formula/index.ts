import type { Field, FieldType, Parameter } from "../../document/types";
import { parameterBindings, type ParameterBinding } from "../parameters";
import { duckdbDialect, fieldDateKind, type SqlDialect } from "../dialect";
import { DialectError } from "../dialectError";
import { conditionOf, MAX_SQL_LENGTH, requireType, valueOf, type CompiledExpression } from "./calls";
import { compileScalarCall, isAggregateFunctionName } from "./functions";
import {
  FormulaError,
  mapFormulaReferences,
  parseFormula,
  type FormulaExpression,
  type FormulaParameterReference,
  type FormulaReference,
} from "./parser";

export { formulaFunctionNames } from "./functions";
export { FormulaError, parseFormula, type FormulaExpression } from "./parser";
export type { ParameterBinding } from "../parameters";

type CompileOptions = {
  /** An exact id takes precedence over a display name. */
  allowDisplayNames?: boolean;
  fieldId?: string;
  parameters?: readonly ParameterBinding[];
  /** Absent = DuckDB. */
  dialect?: SqlDialect;
};

function resolveReference(reference: FormulaReference, fields: readonly Field[], allowDisplayNames = false): Field {
  const byId = fields.find((field) => field.id === reference.name);
  if (byId) return byId;
  if (allowDisplayNames) {
    const matches = fields.filter((field) => field.name === reference.name);
    if (matches.length > 1) throw new FormulaError(`Ambiguous field [${reference.name}]`, reference.position);
    if (matches[0]) return matches[0];
  }
  throw new FormulaError(`Unknown field [${reference.name}]`, reference.position);
}

function resolveParameter(
  reference: FormulaParameterReference,
  parameters: readonly ParameterBinding[],
  allowDisplayNames = false,
): ParameterBinding {
  const byId = parameters.find((param) => param.id === reference.name);
  if (byId) return byId;
  if (allowDisplayNames) {
    const exact = parameters.filter((param) => param.name === reference.name);
    if (exact.length > 1) throw new FormulaError(`Ambiguous parameter [@${reference.name}]`, reference.position);
    if (exact[0]) return exact[0];
    const needle = reference.name.trim().toLowerCase();
    const ci = parameters.filter((param) => param.name.trim().toLowerCase() === needle);
    if (ci.length > 1) throw new FormulaError(`Ambiguous parameter [@${reference.name}]`, reference.position);
    if (ci[0]) return ci[0];
  }
  throw new FormulaError(`Unknown parameter [@${reference.name}]`, reference.position);
}

/** Aggregated and row-level operands cannot be mixed. */
function combine(result: CompiledExpression, operands: readonly CompiledExpression[]): CompiledExpression {
  const aggregate = operands.some((operand) => operand.aggregate);
  const row = operands.find((operand) => operand.row !== undefined)?.row;
  if (aggregate && row !== undefined) {
    throw new FormulaError("Row-level value used outside an aggregate function", row);
  }
  return { ...result, ...(aggregate && { aggregate }), ...(row !== undefined && { row }) };
}

function remainder(dialect: SqlDialect, left: string, right: string, position: number): string {
  try {
    return dialect.formula.remainder(left, right);
  } catch (error) {
    if (error instanceof DialectError) throw new FormulaError(error.message, position);
    throw error;
  }
}

/** An aggregated formula's SQL is valid only as a metric. */
export function compileFormula(
  formula: string,
  fields: readonly Field[],
  options: CompileOptions = {},
): { sql: string; type: FieldType; formula: string; aggregated: boolean; constant: boolean } {
  const ast = parseFormula(formula);
  const active = new Set(options.fieldId === undefined ? [] : [options.fieldId]);
  const cache = new Map<string, CompiledExpression>();
  const parameters = options.parameters ?? [];
  const dialect = options.dialect ?? duckdbDialect;

  function compile(node: FormulaExpression, allowDisplayNames = false, origin?: number): CompiledExpression {
    const operands: CompiledExpression[] = [];
    let length = 0;
    const result = compileNode(node, allowDisplayNames, origin, (child) => {
      const value = compile(child, allowDisplayNames, origin);
      operands.push(value);
      length += value.sql.length;
      if (length > MAX_SQL_LENGTH) throw new FormulaError("This formula is too long once the fields it uses are written out", origin ?? child.position);
      return value;
    });
    if (result.sql.length > MAX_SQL_LENGTH) throw new FormulaError("This formula is too long once the fields it uses are written out", origin ?? node.position);
    // Aggregate calls consume their row-level arguments; everything else must not mix the two kinds.
    return node.kind === "literal" || node.kind === "parameter" || node.kind === "reference" || result.aggregate
      ? result
      : combine(result, operands);
  }

  function compileNode(
    node: FormulaExpression,
    allowDisplayNames: boolean,
    origin: number | undefined,
    compileChild: (child: FormulaExpression) => CompiledExpression,
  ): CompiledExpression {
    switch (node.kind) {
      case "literal": {
        const sql = dialect.literal(node.value);
        if (node.value === null) return { sql, type: "null" };
        if (typeof node.value === "number") return { sql: `CAST(${sql} AS ${dialect.types.double})`, type: "number", constant: node.value };
        return typeof node.value === "string" ? { sql, type: "text" } : { sql: dialect.booleans?.condition(sql) ?? sql, type: "boolean" };
      }
      case "parameter": {
        const param = resolveParameter(node, parameters, allowDisplayNames);
        const sql = dialect.literal(param.value);
        if (param.type === "number") {
          return { sql: `CAST(${sql} AS ${dialect.types.double})`, type: "number", ...(typeof param.value === "number" && { constant: param.value }) };
        }
        return { sql: param.type === "boolean" ? (dialect.booleans?.condition(sql) ?? sql) : sql, type: param.type };
      }
      case "reference": {
        const field = resolveReference(node, fields, allowDisplayNames);
        if (active.has(field.id)) throw new FormulaError(`Circular reference to [${field.name}]`, origin ?? node.position);
        // A row-level value reached through a calculated field is reported at the reference in this formula.
        const at = (value: CompiledExpression): CompiledExpression =>
          value.row === undefined ? value : { ...value, row: origin ?? node.position };
        const cached = cache.get(field.id);
        if (cached) return at(cached);
        if (isCalculatedField(field)) {
          active.add(field.id);
          const value = compile(parseFormula(field.formula), false, origin ?? node.position);
          active.delete(field.id);
          cache.set(field.id, value);
          return at(value);
        }
        const column = dialect.quoteIdent(field.id);
        // Formula dates are one type in each dialect, so dates in a formula compare whatever the column's own type.
        const sql =
          field.type === "text" ? dialect.castText(column)
          : field.type === "date" ? dialect.asTimestamp(column, fieldDateKind(field, dialect))
          : field.type === "number" ? dialect.formula.numberColumn(column, field.nativeType)
          : field.type === "boolean" && dialect.booleans ? dialect.booleans.condition(column)
          : field.type === "boolean" && dialect.booleanColumn ? dialect.booleanColumn(column)
          : column;
        return {
          sql,
          type: field.type,
          row: origin ?? node.position,
        };
      }
      case "unary": {
        const operand = compileChild(node.operand);
        if (node.operator === "not") {
          requireType(operand.type, "boolean", node.operand.position);
          return { sql: `(NOT (${conditionOf(operand, dialect)}))`, type: "boolean" };
        }
        requireType(operand.type, "number", node.operand.position);
        const sql = dialect.formula.negatable(operand.sql);
        const constant = operand.constant === undefined ? undefined : node.operator === "-" ? -operand.constant : operand.constant;
        return { sql: `(${node.operator}(${sql}))`, type: "number", ...(constant !== undefined && { constant }) };
      }
      case "binary": {
        const left = compileChild(node.left);
        const right = compileChild(node.right);
        if ("+-*/%".includes(node.operator)) {
          requireType(left.type, "number", node.left.position);
          requireType(right.type, "number", node.right.position);
          if (node.operator === "%") return { sql: remainder(dialect, left.sql, right.sql, node.position), type: "number" };
          const lhs = dialect.formula.leftOperand(left.sql);
          const operand = dialect.formula.rightOperand?.(right.sql) ?? right.sql;
          const rhs = node.operator === "/" ? `NULLIF(${operand}, 0)` : operand;
          const [a, b] = [left.constant, right.constant];
          const constant = a === undefined || b === undefined ? undefined
            : node.operator === "+" ? a + b : node.operator === "-" ? a - b : node.operator === "*" ? a * b
            : node.operator === "/" && b !== 0 ? a / b : undefined;
          return { sql: `(${lhs} ${node.operator} ${rhs})`, type: "number", ...(constant !== undefined && Number.isFinite(constant) && { constant }) };
        }
        if (node.operator === "and" || node.operator === "or") {
          requireType(left.type, "boolean", node.left.position);
          requireType(right.type, "boolean", node.right.position);
          return { sql: `(${conditionOf(left, dialect)} ${node.operator} ${conditionOf(right, dialect)})`, type: "boolean" };
        }
        requireType(right.type, left.type, node.right.position);
        return { sql: `(${valueOf(left, dialect)} ${node.operator} ${valueOf(right, dialect)})`, type: "boolean" };
      }
      case "membership": {
        const operand = compileChild(node.operand);
        let type = operand.type;
        const values = node.values.map((expression) => {
          const value = compileChild(expression);
          requireType(value.type, type, expression.position);
          if (type === "null") type = value.type;
          return valueOf(value, dialect);
        });
        return { sql: `(${valueOf(operand, dialect)} ${node.negated ? "NOT IN" : "IN"} (${values.join(", ")}))`, type: "boolean" };
      }
      case "call":
        return compileScalarCall(node, compileChild, dialect);
    }
  }

  const result = compile(ast, options.allowDisplayNames);
  const aggregated = result.aggregate === true;
  if (aggregated && result.type !== "number") throw new FormulaError("An aggregated formula must return a number", 0);
  return {
    sql: result.sql,
    type: result.type === "null" ? "text" : result.type,
    aggregated,
    constant: !aggregated && result.row === undefined,
    formula: options.allowDisplayNames
      ? mapFormulaReferences(
          formula,
          ast,
          (reference) => resolveReference(reference, fields, true).id,
          (reference) => resolveParameter(reference, parameters, true).id,
        )
      : formula,
  };
}

export function isCalculatedField(field: Field): field is Field & { formula: string } {
  return field.formula !== undefined;
}

function astHasAggregateCall(ast: FormulaExpression, fields: readonly Field[], visited: Set<string>): boolean {
  switch (ast.kind) {
    case "call":
      if (isAggregateFunctionName(ast.name)) return true;
      return ast.args.some((arg) => astHasAggregateCall(arg, fields, visited));
    case "binary":
      return astHasAggregateCall(ast.left, fields, visited) || astHasAggregateCall(ast.right, fields, visited);
    case "unary":
      return astHasAggregateCall(ast.operand, fields, visited);
    case "membership":
      return astHasAggregateCall(ast.operand, fields, visited) || ast.values.some((v) => astHasAggregateCall(v, fields, visited));
    case "reference": {
      const target = fields.find((f) => f.id === ast.name);
      if (!target || !isCalculatedField(target) || visited.has(target.id)) return false;
      visited.add(target.id);
      try {
        return astHasAggregateCall(parseFormula(target.formula), fields, visited);
      } catch {
        return false;
      }
    }
    case "literal":
    case "parameter":
      return false;
  }
}

/** It can only be a metric and takes no aggregation. */
export function isAggregatedField(
  field: Field,
  fields: readonly Field[],
  parameters?: readonly Parameter[],
): boolean {
  if (!isCalculatedField(field)) return false;
  try {
    return compileFormula(field.formula, fields, {
      fieldId: field.id,
      ...(parameters ? { parameters: parameterBindings({ parameters }) } : {}),
    }).aggregated;
  } catch (err) {
    // Callers that only have `fields` (without the data source's parameters) still need to recognise
    // aggregated formulas that reference a parameter.
    if (parameters === undefined && err instanceof FormulaError && err.message.startsWith("Unknown parameter ")) {
      try {
        return astHasAggregateCall(parseFormula(field.formula), fields, new Set([field.id]));
      } catch {
        return false;
      }
    }
    return false;
  }
}

/** A label the editor can resolve back to the same field. */
export function formulaReferenceName(field: Field, fields: readonly Field[]): string {
  if (!field.name || fields.some((other) => other.id !== field.id && (other.id === field.name || other.name === field.name))) {
    return field.id;
  }
  return field.name;
}

export function formulaParameterName(
  parameter: Pick<Parameter, "id" | "name">,
  parameters: readonly Pick<Parameter, "id" | "name">[],
): string {
  const needle = parameter.name.trim().toLowerCase();
  if (
    !needle ||
    parameters.some(
      (other) =>
        other.id !== parameter.id &&
        (other.id === parameter.name || other.name.trim().toLowerCase() === needle),
    )
  ) {
    return parameter.id;
  }
  return parameter.name;
}

export function displayFormula(
  formula: string,
  fields: readonly Field[],
  parameters: readonly Pick<Parameter, "id" | "name">[] = [],
): string {
  return mapFormulaReferences(
    formula,
    parseFormula(formula),
    (reference) => {
      const field = fields.find((candidate) => candidate.id === reference.name);
      return field ? formulaReferenceName(field, fields) : reference.name;
    },
    (reference) => {
      const param = parameters.find((candidate) => candidate.id === reference.name);
      return param ? formulaParameterName(param, parameters) : reference.name;
    },
  );
}
