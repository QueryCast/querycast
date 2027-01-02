import type { FieldType } from "../../document/types";
import type { SqlDialect } from "../dialect";
import { FormulaError, type FormulaExpression } from "./parser";

/** Calculated fields are written out where they are used, so a few that use each other twice could grow without end. */
export const MAX_SQL_LENGTH = 50_000;

export type ExpressionType = FieldType | "null";
export type CompiledExpression = {
  sql: string;
  type: ExpressionType;
  aggregate?: boolean;
  /** Position of the first row-level field reference outside any aggregate function. */
  row?: number;
  /** The value of a number known while compiling: a written number, a parameter, or arithmetic on them. */
  constant?: number;
};
export type Call = Extract<FormulaExpression, { kind: "call" }>;
export type CompileExpression = (node: FormulaExpression) => CompiledExpression;
export type CompileCall = (node: Call, compile: CompileExpression, dialect: SqlDialect) => CompiledExpression;

export function requireType(actual: ExpressionType, expected: ExpressionType, position: number): void {
  if (actual !== "null" && expected !== "null" && actual !== expected) {
    throw new FormulaError(`Expected ${expected}, found ${actual}`, position);
  }
}

/** `expression` where SQL needs a value: a boolean is a condition, which some engines can't compare or return. */
export const valueOf = ({ sql, type }: CompiledExpression, { booleans, asBoolean }: SqlDialect): string =>
  type === "boolean" && booleans && asBoolean ? asBoolean(sql) : sql;

/** `expression`, a boolean or NULL, where SQL needs a condition. */
export const conditionOf = ({ sql, type }: CompiledExpression, { booleans }: SqlDialect): string =>
  type === "null" && booleans ? booleans.condition(sql) : sql;

type Parameter = FieldType | "any" | "integer";

function sqlType(type: FieldType, dialect: SqlDialect): string {
  switch (type) {
    case "boolean":
      return dialect.types.boolean;
    case "date":
      return dialect.types.timestamp;
    case "number":
      return dialect.types.double;
    case "text":
      return dialect.types.text;
  }
}

export function checkArity(node: Call, min: number, max = min): void {
  if (node.args.length < min || node.args.length > max) {
    const count = min === max ? min : max === Infinity ? `at least ${min}` : `${min} to ${max}`;
    throw new FormulaError(`${node.name} expects ${count} argument(s)`, node.position);
  }
}

/** `whole` holds the value of each integer argument known while compiling. */
export function scalar(
  type: FieldType,
  required: readonly Parameter[],
  sql: (args: string[], node: Call, dialect: SqlDialect, whole: readonly (number | undefined)[], aggregated: boolean) => string,
  optional: readonly Parameter[] = [],
): CompileCall {
  const params = [...required, ...optional];
  return (node, compile, dialect) => {
    checkArity(node, required.length, params.length);
    let aggregated = false;
    const whole: (number | undefined)[] = [];
    const args = params.flatMap((expected, i) => {
      const expression = node.args[i];
      if (!expression) return [];
      const value = compile(expression);
      aggregated ||= value.aggregate === true;
      if (expected === "any") return value.sql;
      if (expected === "integer") {
        requireType(value.type, "number", expression.position);
        whole[i] = value.constant === undefined ? undefined : Math.trunc(value.constant);
        return `CAST(${dialect.formula.truncate(`CAST(${value.sql} AS ${dialect.types.double})`)} AS ${dialect.types.bigint})`;
      }
      requireType(value.type, expected, expression.position);
      return value.type === "null" ? `CAST(${value.sql} AS ${sqlType(expected, dialect)})` : value.sql;
    });
    return { sql: sql(args, node, dialect, whole, aggregated), type };
  };
}

export function builtin(name: string, type: FieldType, required: readonly Parameter[], optional?: readonly Parameter[]): CompileCall {
  return scalar(type, required, (args) => `${name}(${args.join(", ")})`, optional);
}

export function sameType(name: string, min: number, max = Infinity): CompileCall {
  return (node, compile, dialect) => {
    checkArity(node, min, max);
    let type: ExpressionType = "null";
    const args = node.args.map((expression) => {
      const value = compile(expression);
      requireType(value.type, type, expression.position);
      if (type === "null") type = value.type;
      return dialect.formula.commonType?.(value.sql, value.type) ?? value.sql;
    });
    return { sql: `${name}(${args.join(", ")})`, type };
  };
}

const DATE_UNITS = new Set(["year", "quarter", "month", "week", "day", "hour", "minute", "second", "millisecond", "microsecond"]);

/**
 * Rounds half away from zero. Positive digits known while compiling round x * 10^digits, as DuckDB 1 did: 2.675 gives
 * 2.68, where DuckDB 2's own round gives 2.67. Past 22 digits 10^digits isn't exact, so they count as 22. Other digits
 * keep each engine's own rounding, which agrees for known digits of 0 or less. x is written once, as the SQL nests.
 */
export function roundHalfAway(halfAway: (value: string, places?: string) => string): CompileCall {
  return scalar("number", ["number"], ([value, digits], _node, dialect, [, places]) => {
    if (places !== undefined && places > 0) {
      const scale = `CAST(1e${Math.min(places, 22)} AS ${dialect.types.double})`;
      return `(${halfAway(`${value} * ${scale}`)} / ${scale})`;
    }
    return halfAway(value!, digits && `CAST(${digits} AS ${dialect.types.integer})`);
  }, ["integer"]);
}

export function dateUnit(node: Call, index: number): string {
  const argument = node.args[index];
  if (argument?.kind === "literal" && typeof argument.value === "string") {
    const unit = argument.value.toLowerCase();
    if (DATE_UNITS.has(unit)) return unit;
  }
  throw new FormulaError(`Expected a quoted date unit (${[...DATE_UNITS].join(", ")})`, argument?.position ?? node.position);
}

export function textOf(from: Partial<Record<ExpressionType, (value: string) => string>> = {}): CompileCall {
  return (node, compile, dialect) => {
    checkArity(node, 1);
    const value = compile(node.args[0]!);
    return { sql: from[value.type]?.(value.sql) ?? dialect.castText(value.sql), type: "text" };
  };
}

export function extract(part: string): CompileCall {
  return scalar("number", ["date"], ([value]) => `EXTRACT(${part} FROM ${value})`);
}

/** number() of true or false gives 1 or 0, as DuckDB's TRY_CAST does. */
export function numberFrom(tryCast: (value: string) => string): CompileCall {
  return (node, compile, dialect) => {
    checkArity(node, 1);
    const value = compile(node.args[0]!);
    const sql = value.type === "boolean" ? `CAST(CAST(${value.sql} AS ${dialect.types.integer}) AS ${dialect.types.double})` : tryCast(value.sql);
    return { sql, type: "number" };
  };
}

/** How one dialect's formulas differ from DuckDB's. */
export type FormulaDialect = {
  /** By lower-cased function name. A string is a function this engine's sources can't use yet, with the reason. */
  readonly functions: ReadonlyMap<string, CompileCall | string>;
  /** A number column as formulas read it. */
  numberColumn(column: string, nativeType: string | undefined): string;
  /** A number in a type that also holds its negation. */
  negatable(value: string): string;
  /** The left side of `+ - * /`: whole numbers must divide and overflow as doubles do. */
  leftOperand(value: string): string;
  /** The right one, where the engine can't combine every pair of number types. Absent = as it is. */
  rightOperand?(value: string): string;
  /** A number without its fraction. */
  truncate(value: string): string;
  /** NULL when `right` is 0. */
  remainder(left: string, right: string): string;
  /** One of several values that give one result, such as `if`'s, where the engine can't settle on their type itself. */
  commonType?(value: string, type: ExpressionType): string;
};

export const truncate = (value: string) => `TRUNC(${value})`;

/**
 * For an engine whose GREATEST / LEAST return NULL when any argument is NULL; DuckDB's skip NULLs. Each argument falls
 * back to the first non-NULL of the others, which never beats the extreme of the non-NULL values, so the result matches
 * DuckDB's. Each argument appears once per argument, so a non-deterministic one like RAND() would be drawn several times.
 */
export function extremum(name: "GREATEST" | "LEAST"): CompileCall {
  return (node, compile, dialect) => {
    checkArity(node, 1, Infinity);
    let type: ExpressionType = "null";
    const args = node.args.map((expression) => {
      const value = compile(expression);
      requireType(value.type, type, expression.position);
      if (type === "null") type = value.type;
      return value.sql;
    });
    if (args.length === 1) return { sql: `(${args[0]})`, type };
    // Checked before building it: the written-out SQL grows with the square of the arguments.
    if (args.reduce((length, arg) => length + arg.length + 2, 0) * args.length > MAX_SQL_LENGTH) {
      throw new FormulaError(`This formula is too long once it is written out for ${dialect.label}`, node.position);
    }
    const fallbacks = args.map((arg, i) => `COALESCE(${[arg, ...args.filter((_, j) => j !== i)].join(", ")})`);
    return { sql: `${name}(${fallbacks.join(", ")})`, type };
  };
}

/** For an engine whose CONCAT returns NULL when any argument is NULL; DuckDB's skips NULLs. */
export const concatSkippingNulls: CompileCall = (node, compile) => {
  checkArity(node, 1, Infinity);
  const args = node.args.map((expression) => {
    const value = compile(expression);
    requireType(value.type, "text", expression.position);
    return `COALESCE(${value.sql}, '')`;
  });
  return { sql: `CONCAT(${args.join(", ")})`, type: "text" };
};

export function functionsByName(functions: Record<string, CompileCall | string>): FormulaDialect["functions"] {
  return new Map(Object.entries(functions).map(([name, compile]) => [name.toLowerCase(), compile]));
}
