import type { ScalarValue } from "../../document/types";

export class FormulaError extends Error {
  constructor(message: string, readonly position: number) {
    super(`${message} at character ${position + 1}`);
    this.name = "FormulaError";
  }
}

export type FormulaReference = {
  kind: "reference";
  name: string;
  position: number;
  end: number;
};

export type FormulaParameterReference = {
  kind: "parameter";
  name: string;
  position: number;
  end: number;
};

export type FormulaExpression =
  | FormulaReference
  | FormulaParameterReference
  | { kind: "literal"; value: ScalarValue; position: number }
  | { kind: "unary"; operator: "+" | "-" | "not"; operand: FormulaExpression; position: number }
  | { kind: "binary"; operator: string; left: FormulaExpression; right: FormulaExpression; position: number }
  | { kind: "membership"; operand: FormulaExpression; values: FormulaExpression[]; negated: boolean; position: number }
  | { kind: "call"; name: string; args: FormulaExpression[]; position: number };

type Token = { text: string; position: number };

// Sticky matching rejects unexpected input instead of skipping over it.
const TOKEN = /\[(?:[^\]]|\]\])*\]|"(?:[^"]|"")*"|'(?:[^']|'')*'|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z_][a-z_0-9]*|<=|>=|!=|<>|[(),+*/%=<>-]/iy;
const SPACE = /\s*/y;
const PRECEDENCE = new Map([
  ["or", 1], ["and", 2],
  ["=", 3], ["!=", 3], ["<>", 3], ["<", 3], ["<=", 3], [">", 3], [">=", 3], ["in", 3], ["not", 3],
  ["+", 4], ["-", 4], ["*", 5], ["/", 5], ["%", 5],
]);

export function parseFormula(source: string): FormulaExpression {
  let offset = 0;
  function next(): Token {
    SPACE.lastIndex = offset;
    SPACE.exec(source);
    offset = SPACE.lastIndex;
    if (offset === source.length) return { text: "", position: offset };
    TOKEN.lastIndex = offset;
    const match = TOKEN.exec(source);
    if (!match || match[0].includes("\0")) throw new FormulaError("Invalid formula token", offset);
    const token = { text: match[0], position: offset };
    offset = TOKEN.lastIndex;
    return token;
  }

  let lookahead = next();
  function take(): Token {
    const token = lookahead;
    lookahead = next();
    return token;
  }

  function accept(text: string): boolean {
    if (lookahead.text.toLowerCase() !== text) return false;
    take();
    return true;
  }

  function expect(text: string) {
    if (!accept(text)) throw new FormulaError(`Expected ${text}`, lookahead.position);
  }

  function expression(minimum = 1): FormulaExpression {
    let left = primary();
    for (;;) {
      const operator = lookahead.text.toLowerCase();
      const precedence = PRECEDENCE.get(operator);
      if (precedence === undefined || precedence < minimum) return left;
      const { position } = take();
      if (operator === "in" || operator === "not") {
        if (operator === "not") expect("in");
        expect("(");
        const values: FormulaExpression[] = [];
        do values.push(expression()); while (accept(","));
        expect(")");
        left = { kind: "membership", operand: left, values, negated: operator === "not", position };
        continue;
      }
      left = { kind: "binary", operator, position, left, right: expression(precedence + 1) };
    }
  }

  function primary(): FormulaExpression {
    const { text, position } = take();
    if (text === "(") {
      const inner = expression();
      expect(")");
      return inner;
    }
    if (text === "+" || text === "-") {
      return { kind: "unary", operator: text, operand: primary(), position };
    }
    if (text.startsWith("[")) {
      const inner = text.slice(1, -1).replaceAll("]]", "]");
      if (inner.startsWith("@")) {
        return { kind: "parameter", name: inner.slice(1), position, end: position + text.length };
      }
      return { kind: "reference", name: inner, position, end: position + text.length };
    }
    if (text.startsWith('"') || text.startsWith("'")) {
      const quote = text.charAt(0);
      return { kind: "literal", value: text.slice(1, -1).replaceAll(quote + quote, quote), position };
    }
    if (/^[\d.]/.test(text)) {
      const value = Number(text);
      if (!Number.isFinite(value)) throw new FormulaError("Number is out of range", position);
      return { kind: "literal", value, position };
    }

    const name = text.toLowerCase();
    if (name === "not") {
      return { kind: "unary", operator: "not", operand: expression(3), position };
    }
    if (name === "true" || name === "false" || name === "null") {
      return { kind: "literal", value: name === "null" ? null : name === "true", position };
    }
    if (!/^[a-z_]/.test(name)) throw new FormulaError("Expected an expression", position);
    const args: FormulaExpression[] = [];
    if (name === "case" && accept("when")) {
      do {
        args.push(expression());
        expect("then");
        args.push(expression());
      } while (accept("when"));
      if (accept("else")) args.push(expression());
      expect("end");
    } else {
      expect("(");
      if (!accept(")")) {
        do args.push(expression()); while (accept(","));
        expect(")");
      }
    }
    return { kind: "call", name, args, position };
  }

  const ast = expression();
  if (lookahead.text !== "") throw new FormulaError("Unexpected token", lookahead.position);
  return ast;
}

/** Preserves whitespace, literals and spelling outside the references. */
export function mapFormulaReferences(
  formula: string,
  ast: FormulaExpression,
  map: (reference: FormulaReference) => string,
  mapParameter?: (reference: FormulaParameterReference) => string,
): string {
  let output = "";
  let offset = 0;
  function visit(node: FormulaExpression): void {
    switch (node.kind) {
      case "reference":
        output += formula.slice(offset, node.position) + `[${map(node).replaceAll("]", "]]")}]`;
        offset = node.end;
        break;
      case "parameter":
        if (mapParameter) {
          output += formula.slice(offset, node.position) + `[@${mapParameter(node).replaceAll("]", "]]")}]`;
          offset = node.end;
        }
        break;
      case "binary":
        visit(node.left);
        visit(node.right);
        break;
      case "unary":
        visit(node.operand);
        break;
      case "membership":
        visit(node.operand);
        node.values.forEach(visit);
        break;
      case "call":
        node.args.forEach(visit);
        break;
      case "literal":
        break;
    }
  }
  visit(ast);
  return output + formula.slice(offset);
}

export function collectFormulaParameters(ast: FormulaExpression): Set<string> {
  const out = new Set<string>();
  function visit(node: FormulaExpression): void {
    switch (node.kind) {
      case "parameter":
        out.add(node.name);
        break;
      case "binary":
        visit(node.left);
        visit(node.right);
        break;
      case "unary":
        visit(node.operand);
        break;
      case "membership":
        visit(node.operand);
        node.values.forEach(visit);
        break;
      case "call":
        node.args.forEach(visit);
        break;
      case "reference":
      case "literal":
        break;
    }
  }
  visit(ast);
  return out;
}

/** Includes an unfinished bracketed reference. */
export function formulaCompletionToken(source: string, caret: number) {
  const tokens = new RegExp(TOKEN.source, TOKEN.flags);
  for (let start = 0; start < caret;) {
    tokens.lastIndex = start;
    const match = tokens.exec(source);
    const first = source.charAt(start);
    if (first === "[") {
      const end = match ? tokens.lastIndex : caret;
      if (caret < end || !match) {
        const inner = source.slice(start + 1, caret).replaceAll("]]", "]");
        if (inner.startsWith("@")) {
          return { kind: "parameter" as const, start, end, prefix: inner.slice(1) };
        }
        return { kind: "reference" as const, start, end, prefix: inner };
      }
    } else if (match && /^[a-z_]/i.test(first) && caret <= tokens.lastIndex) {
      return { kind: "function" as const, start, end: tokens.lastIndex, prefix: source.slice(start, caret) };
    } else if (!match && (first === "'" || first === '"')) {
      return undefined;
    }
    start = match ? tokens.lastIndex : start + 1;
  }
}
