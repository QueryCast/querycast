import type { ScalarValue } from "../document/types";

/** Quote a DuckDB SQL identifier, escaping embedded double quotes. */
export function quoteIdent(name: string): string {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("SQL identifier must be a non-empty string");
  }
  if (name.includes("\0")) {
    throw new Error("SQL identifier must not contain NUL bytes");
  }
  return `"${name.replace(/"/g, '""')}"`;
}

/** Escape LIKE wildcards so user text is matched literally (escape char is backslash). */
export function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Format a scalar value as a safe DuckDB SQL literal. */
export function sqlLiteral(v: ScalarValue | string | number): string {
  if (v === null) {
    return "NULL";
  }
  if (typeof v === "boolean") {
    return v ? "TRUE" : "FALSE";
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) {
      throw new Error(`SQL numeric literal must be finite, got: ${String(v)}`);
    }
    return Object.is(v, -0) ? "0" : String(v);
  }
  if (typeof v === "string") {
    if (v.includes("\0")) {
      throw new Error("SQL string literal must not contain NUL bytes");
    }
    return `'${v.replace(/'/g, "''")}'`;
  }
  throw new Error(`Unsupported SQL literal type: ${typeof v}`);
}
