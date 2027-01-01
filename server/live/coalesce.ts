/**
 * Coalesces simple single-table aggregate statements in a live batch into fewer warehouse scans and splits each
 * result back to its original columns. Anything with CTEs, joins, HAVING, LIMIT, windows, QUALIFY or subqueries passes through.
 */
import type { QueryResult } from "../../src/query/result";

export type CoalesceOptions = {
  /** True for GoogleSQL and ClickHouse (backslash escapes in single-quoted strings); false for standard SQL / PostgreSQL. */
  backslashEscapes?: boolean;
};

export type CoalescedPlan = {
  /** Combined SQL statement to execute against the warehouse. */
  sql: string;
  /** Original SQL statements whose results are reconstructed from this execution. */
  originals: readonly string[];
  /** Reconstructs each original SQL's exact `QueryResult` (keyed by original SQL). */
  split(result: QueryResult): Map<string, QueryResult>;
};

type SelectItem = {
  expr: string;
  alias: string;
};

type SimpleAggregate = {
  sql: string;
  items: SelectItem[];
  from: string;
  where: string | null;
  groupBy: string[];
  orderBy: string | null;
};

const AGG_HEAD_RE = /^(SUM|AVG|MIN|MAX|COUNT|COUNTIF)\s*\(/i;
const DISTINCT_PREFIX_RE = /^DISTINCT\s+([\s\S]+)$/i;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Advances from an opening quote at `start` to the index of its closing quote (respecting dialect escape rules). */
function skipQuoted(sql: string, start: number, backslashEscapes: boolean): number {
  const quote = sql[start]!;
  const allowBackslash = quote === "`" || (quote === "'" && backslashEscapes);
  let i = start + 1;
  while (i < sql.length) {
    const c = sql[i]!;
    if (allowBackslash && c === "\\" && i + 1 < sql.length) {
      i += 2;
      continue;
    }
    if (c === quote) {
      if (!allowBackslash && sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i;
    }
    i++;
  }
  return sql.length - 1;
}

/** Scans SQL at paren depth 0, skipping quoted literals/identifiers, invoking `visit` on unquoted characters. */
function scanTopLevel(sql: string, backslashEscapes: boolean, visit: (index: number, ch: string) => boolean | void): void {
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(sql, i, backslashEscapes);
      continue;
    }
    if (ch === "(") {
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && visit(i, ch) === true) return;
  }
}

function findMatchingParen(sql: string, openIdx: number, backslashEscapes: boolean): number {
  if (sql[openIdx] !== "(") return -1;
  let depth = 0;
  for (let i = openIdx; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(sql, i, backslashEscapes);
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isWordBoundary(sql: string, start: number, end: number): boolean {
  const before = start === 0 ? " " : sql[start - 1]!;
  const after = end >= sql.length ? " " : sql[end]!;
  return !/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after);
}

function matchKeywordAt(sql: string, index: number, keyword: string): boolean {
  const end = index + keyword.length;
  if (end > sql.length) return false;
  if (sql.slice(index, end).toUpperCase() !== keyword) return false;
  return isWordBoundary(sql, index, end);
}

function findTopLevelKeyword(sql: string, keyword: string, backslashEscapes: boolean): number {
  let found = -1;
  scanTopLevel(sql, backslashEscapes, (i, ch) => {
    if ((ch === keyword[0] || ch === keyword[0]!.toLowerCase()) && matchKeywordAt(sql, i, keyword)) {
      found = i;
      return true;
    }
  });
  return found;
}

/** Rejects any nested SELECT subquery (even inside parentheses). */
function hasSubquery(sql: string, backslashEscapes: boolean): boolean {
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(sql, i, backslashEscapes);
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth > 0 && (ch === "S" || ch === "s") && matchKeywordAt(sql, i, "SELECT")) return true;
  }
  return false;
}

function splitTopLevelCommas(text: string, backslashEscapes: boolean): string[] {
  const parts: string[] = [];
  let start = 0;
  scanTopLevel(text, backslashEscapes, (i, ch) => {
    if (ch === ",") {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  });
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

/** Splits a WHERE expression into top-level AND conjuncts. Never splits inside OR, strings, or parentheses. */
function splitTopLevelAnd(where: string, backslashEscapes: boolean): string[] | null {
  let hasTopOr = false;
  const cuts: number[] = [];
  scanTopLevel(where, backslashEscapes, (i, ch) => {
    if ((ch === "O" || ch === "o") && matchKeywordAt(where, i, "OR")) {
      hasTopOr = true;
      return true;
    }
    if ((ch === "A" || ch === "a") && matchKeywordAt(where, i, "AND")) {
      cuts.push(i);
    }
  });
  if (hasTopOr) return null;
  const parts: string[] = [];
  let start = 0;
  for (const cut of cuts) {
    parts.push(where.slice(start, cut).trim());
    start = cut + 3;
  }
  parts.push(where.slice(start).trim());
  return parts.filter(Boolean);
}

/** Finds the last top-level ` AS <alias>` in a SELECT projection item. */
function parseSelectItem(raw: string, backslashEscapes: boolean): SelectItem | null {
  let asPos = -1;
  scanTopLevel(raw, backslashEscapes, (i, ch) => {
    if ((ch === "A" || ch === "a") && matchKeywordAt(raw, i, "AS")) asPos = i;
  });
  if (asPos < 0) return null;
  const expr = raw.slice(0, asPos).trim();
  const alias = raw.slice(asPos + 2).trim();
  if (!expr || !IDENT_RE.test(alias)) return null;
  return { expr, alias };
}

const DISALLOWED_KEYWORDS = [
  "HAVING",
  "LIMIT",
  "OFFSET",
  "QUALIFY",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "JOIN",
  "WINDOW",
  "OVER",
  "FETCH",
];

/**
 * Parses a simple single-table aggregate query of the shape:
 *   SELECT <expr> AS <alias>, ... FROM <table> [WHERE ...] [GROUP BY ...] [ORDER BY ...]
 */
export function parseSimpleAggregate(sql: string, opts: CoalesceOptions = {}): SimpleAggregate | null {
  const bs = opts.backslashEscapes === true;
  const trimmed = sql.trim();
  if (!/^SELECT\b/i.test(trimmed)) return null;
  if (/^SELECT\s+DISTINCT\b/i.test(trimmed)) return null;
  if (hasSubquery(trimmed, bs)) return null;

  let fromPos = -1;
  let wherePos = -1;
  let groupPos = -1;
  let orderPos = -1;
  let rejected = false;

  scanTopLevel(trimmed, bs, (i, ch) => {
    if (ch === ";") {
      rejected = true;
      return true;
    }
    for (const kw of DISALLOWED_KEYWORDS) {
      if ((ch === kw[0] || ch === kw[0]!.toLowerCase()) && matchKeywordAt(trimmed, i, kw)) {
        rejected = true;
        return true;
      }
    }
    if ((ch === "F" || ch === "f") && matchKeywordAt(trimmed, i, "FROM")) {
      if (fromPos >= 0) {
        rejected = true;
        return true;
      }
      fromPos = i;
    } else if ((ch === "W" || ch === "w") && matchKeywordAt(trimmed, i, "WHERE")) {
      if (wherePos >= 0 || fromPos < 0 || groupPos >= 0 || orderPos >= 0) {
        rejected = true;
        return true;
      }
      wherePos = i;
    } else if ((ch === "G" || ch === "g") && matchKeywordAt(trimmed, i, "GROUP")) {
      if (/^\s+BY\b/i.test(trimmed.slice(i + 5))) {
        if (groupPos >= 0 || fromPos < 0 || orderPos >= 0) {
          rejected = true;
          return true;
        }
        groupPos = i;
      }
    } else if ((ch === "O" || ch === "o") && matchKeywordAt(trimmed, i, "ORDER")) {
      if (/^\s+BY\b/i.test(trimmed.slice(i + 5))) {
        if (orderPos >= 0 || fromPos < 0) {
          rejected = true;
          return true;
        }
        orderPos = i;
      }
    }
  });

  if (rejected || fromPos < 0) return null;

  const selectPart = trimmed.slice(6, fromPos).trim();
  const fromEnd = wherePos >= 0 ? wherePos : groupPos >= 0 ? groupPos : orderPos >= 0 ? orderPos : trimmed.length;
  const from = trimmed.slice(fromPos + 4, fromEnd).trim();
  if (!from || splitTopLevelCommas(from, bs).length !== 1 || /\s/.test(from)) return null;

  const whereEnd = groupPos >= 0 ? groupPos : orderPos >= 0 ? orderPos : trimmed.length;
  const where = wherePos >= 0 ? trimmed.slice(wherePos + 5, whereEnd).trim() : null;

  let groupBy: string[] = [];
  if (groupPos >= 0) {
    const groupEnd = orderPos >= 0 ? orderPos : trimmed.length;
    groupBy = splitTopLevelCommas(trimmed.slice(groupPos, groupEnd).replace(/^GROUP\s+BY\s+/i, ""), bs);
    if (groupBy.length === 0) return null;
  }

  let orderBy: string | null = null;
  if (orderPos >= 0) {
    orderBy = trimmed.slice(orderPos).replace(/^ORDER\s+BY\s+/i, "").trim();
  }

  const rawItems = splitTopLevelCommas(selectPart, bs);
  if (rawItems.length === 0) return null;
  const items: SelectItem[] = [];
  for (const raw of rawItems) {
    const parsed = parseSelectItem(raw, bs);
    if (!parsed) return null;
    items.push(parsed);
  }

  const groupSet = new Set(groupBy);
  const projectedExprs = new Set(items.map((it) => it.expr));
  for (const g of groupBy) {
    if (!projectedExprs.has(g)) return null;
  }
  const hasMetric = items.some((it) => !groupSet.has(it.expr));
  if (!hasMetric) return null;
  for (const it of items) {
    if (!groupSet.has(it.expr) && !it.expr.includes("(")) return null;
  }

  if (groupBy.length > 0 && orderBy !== null) {
    // Merging selects a repeated dimension under its first alias only.
    const dimAliases = new Set(groupBy.map((expr) => items.find((it) => it.expr === expr)!.alias));
    for (const term of splitTopLevelCommas(orderBy, bs)) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+(?:ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?$/i.exec(term);
      if (!m || !dimAliases.has(m[1]!)) return null;
    }
  }

  return { sql, items, from, where, groupBy, orderBy };
}

type ParsedSimpleAgg =
  | { fn: "SUM" | "AVG" | "MIN" | "MAX" | "COUNT" | "COUNTIF"; distinct: boolean; inner: string };

/** Matches ONLY a standalone aggregate call whose outer `(...)` spans the entire expression (never `SUM(a) + (1)`). */
function parseStandaloneAggregate(expr: string, backslashEscapes: boolean): ParsedSimpleAgg | null {
  const trimmed = expr.trim();
  const m = AGG_HEAD_RE.exec(trimmed);
  if (!m) return null;
  const openIdx = m[0].length - 1;
  if (findMatchingParen(trimmed, openIdx, backslashEscapes) !== trimmed.length - 1) return null;
  const fn = m[1]!.toUpperCase() as ParsedSimpleAgg["fn"];
  const rawInner = trimmed.slice(openIdx + 1, -1).trim();
  if (!rawInner) return null;
  if (fn === "COUNT") {
    const dm = DISTINCT_PREFIX_RE.exec(rawInner);
    if (dm) return { fn, distinct: true, inner: dm[1]!.trim() };
  }
  return { fn, distinct: false, inner: rawInner };
}

function hasNestedAggregate(expr: string): boolean {
  return /\b(SUM|AVG|MIN|MAX|COUNT|COUNTIF)\s*\(/i.test(expr);
}

/** Rewrites a standalone aggregate expression to filter rows with `predicate` inside CASE WHEN. */
function conditionalizeAggregate(expr: string, predicate: string, backslashEscapes: boolean): string | null {
  const parsed = parseStandaloneAggregate(expr, backslashEscapes);
  if (!parsed) return null;
  if (parsed.fn === "COUNTIF") {
    return `COUNTIF((${predicate}) AND (${parsed.inner}))`;
  }
  if (parsed.inner === "*") {
    return parsed.fn === "COUNT" && !parsed.distinct ? `COUNT(CASE WHEN (${predicate}) THEN 1 END)` : null;
  }
  if (hasNestedAggregate(parsed.inner)) return null;
  if (splitTopLevelCommas(parsed.inner, backslashEscapes).length !== 1) return null;
  if (parsed.distinct) {
    return `COUNT(DISTINCT CASE WHEN (${predicate}) THEN (${parsed.inner}) END)`;
  }
  return `${parsed.fn}(CASE WHEN (${predicate}) THEN (${parsed.inner}) END)`;
}

type SameWhereGroup = {
  from: string;
  where: string | null;
  groupBy: string[];
  orderBy: string | null;
  members: SimpleAggregate[];
  exprs: string[];
  exprIndex: Map<string, number>;
};

function buildSameWhereGroup(members: SimpleAggregate[]): SameWhereGroup {
  const first = members[0]!;
  const exprs: string[] = [];
  const exprIndex = new Map<string, number>();
  const addExpr = (expr: string) => {
    if (!exprIndex.has(expr)) {
      exprIndex.set(expr, exprs.length);
      exprs.push(expr);
    }
  };
  for (const g of first.groupBy) addExpr(g);
  for (const member of members) {
    for (const item of member.items) addExpr(item.expr);
  }
  return {
    from: first.from,
    where: first.where,
    groupBy: first.groupBy,
    orderBy: first.orderBy,
    members,
    exprs,
    exprIndex,
  };
}

function emitSameWherePlan(group: SameWhereGroup): CoalescedPlan {
  if (group.members.length === 1) {
    const only = group.members[0]!;
    return {
      sql: only.sql,
      originals: [only.sql],
      split: (res) => new Map([[only.sql, res]]),
    };
  }
  const first = group.members[0]!;
  const groupSet = new Set(group.groupBy);
  const dimAliasByExpr = new Map<string, string>();
  for (const item of first.items) {
    if (groupSet.has(item.expr) && !dimAliasByExpr.has(item.expr)) dimAliasByExpr.set(item.expr, item.alias);
  }
  let metricCounter = 0;
  const selectSql = group.exprs
    .map((expr) => {
      const dimAlias = dimAliasByExpr.get(expr);
      return `${expr} AS ${dimAlias ?? `__c${metricCounter++}`}`;
    })
    .join(", ");
  const parts = [`SELECT ${selectSql}`, `FROM ${group.from}`];
  if (group.where) parts.push(`WHERE ${group.where}`);
  if (group.groupBy.length > 0) parts.push(`GROUP BY ${group.groupBy.join(", ")}`);
  if (group.orderBy) parts.push(`ORDER BY ${group.orderBy}`);
  const mergedSql = parts.join(" ");

  return {
    sql: mergedSql,
    originals: group.members.map((m) => m.sql),
    split(result) {
      const out = new Map<string, QueryResult>();
      for (const member of group.members) {
        const columns = member.items.map((it) => it.alias);
        const indices = member.items.map((it) => group.exprIndex.get(it.expr)!);
        const rows = result.rows.map((row) => indices.map((idx) => row[idx]));
        out.set(member.sql, { columns, rows, ...(result.truncated && { truncated: true }) });
      }
      return out;
    },
  };
}

/**
 * Rewrites non-date-aligned grouped comparison tables into a single-scan conditional-aggregation query, avoiding
 * BigQuery's non-equi `IS NOT DISTINCT FROM` join across two full table scans.
 */
export function rewriteComparisonTable(sql: string, opts: CoalesceOptions = {}): string | null {
  const bs = opts.backslashEscapes === true;
  const trimmed = sql.trim();
  if (!trimmed.startsWith("WITH __cur AS (")) return null;
  const curOpen = "WITH __cur AS ".length;
  const curEnd = findMatchingParen(trimmed, curOpen, bs);
  if (curEnd < 0) return null;
  const prevPrefix = ", __prev AS (";
  if (!trimmed.slice(curEnd + 1).startsWith(prevPrefix)) return null;
  const prevOpen = curEnd + 1 + prevPrefix.length - 1;
  const prevEnd = findMatchingParen(trimmed, prevOpen, bs);
  if (prevEnd < 0) return null;

  const rest = trimmed.slice(prevEnd + 1).trim();
  if (!rest.startsWith("SELECT ") || rest.includes("__shown")) return null;
  const fromJoinMarker = " FROM __cur LEFT JOIN __prev ON ";
  const joinIdx = rest.indexOf(fromJoinMarker);
  if (joinIdx < 0) return null;

  const outerSelectRaw = rest.slice("SELECT ".length, joinIdx).trim();
  const afterOn = rest.slice(joinIdx + fromJoinMarker.length);
  const orderIdx = findTopLevelKeyword(afterOn, "ORDER", bs);
  const limitIdx = findTopLevelKeyword(afterOn, "LIMIT", bs);
  const tailStart =
    orderIdx >= 0 && limitIdx >= 0 ? Math.min(orderIdx, limitIdx) : orderIdx >= 0 ? orderIdx : limitIdx;
  const onClause = (tailStart >= 0 ? afterOn.slice(0, tailStart) : afterOn).trim();
  const tail = tailStart >= 0 ? afterOn.slice(tailStart).trim() : "";

  let curSql = trimmed.slice(curOpen + 1, curEnd).trim();
  const prevSql = trimmed.slice(prevOpen + 1, prevEnd).trim();
  const rowCountSuffix = ", COUNT(*) OVER () AS __rows";
  const hasRowCount = curSql.includes(rowCountSuffix);
  if (hasRowCount) curSql = curSql.replace(rowCountSuffix, "");

  const cur = parseSimpleAggregate(curSql, opts);
  const prev = parseSimpleAggregate(prevSql, opts);
  if (!cur || !prev) return null;
  if (cur.groupBy.length === 0 || prev.groupBy.length === 0) return null;
  if (cur.from !== prev.from || cur.where === null || prev.where === null) return null;
  if (cur.groupBy.join("\u0001") !== prev.groupBy.join("\u0001")) return null;
  if (cur.items.length !== prev.items.length) return null;

  const groupSet = new Set(cur.groupBy);
  const dims: SelectItem[] = [];
  const metrics: SelectItem[] = [];
  for (let i = 0; i < cur.items.length; i++) {
    const ci = cur.items[i]!;
    const pi = prev.items[i]!;
    if (ci.expr !== pi.expr || ci.alias !== pi.alias) return null;
    if (groupSet.has(ci.expr)) dims.push(ci);
    else metrics.push(ci);
  }
  if (dims.length === 0 || metrics.length === 0) return null;

  const expectedOn = dims.map((d) => `__cur.${d.alias} IS NOT DISTINCT FROM __prev.${d.alias}`).join(" AND ");
  if (onClause !== expectedOn) return null;

  const curParts = splitTopLevelAnd(cur.where, bs);
  const prevParts = splitTopLevelAnd(prev.where, bs);
  if (!curParts || !prevParts || curParts.length === 0 || prevParts.length === 0) return null;

  const prevSet = new Set(prevParts);
  const common = curParts.filter((p) => prevSet.has(p));
  const commonSet = new Set(common);
  const curDiff = curParts.filter((p) => !commonSet.has(p));
  const prevDiff = prevParts.filter((p) => !commonSet.has(p));
  if (curDiff.length === 0 || prevDiff.length === 0) return null;

  const curPred = curDiff.join(" AND ");
  const prevPred = prevDiff.join(" AND ");

  const aggSelects: string[] = dims.map((d) => `${d.expr} AS ${d.alias}`);
  for (const m of metrics) {
    const parsed = parseStandaloneAggregate(m.expr, bs);
    const cExpr = conditionalizeAggregate(m.expr, curPred, bs);
    const pExpr = conditionalizeAggregate(m.expr, prevPred, bs);
    if (!parsed || !cExpr || !pExpr) return null;
    aggSelects.push(`${cExpr} AS ${m.alias}`);
    if (parsed.fn === "COUNT" || parsed.fn === "COUNTIF") {
      aggSelects.push(`CASE WHEN COUNT(CASE WHEN (${prevPred}) THEN 1 END) > 0 THEN ${pExpr} ELSE NULL END AS ${m.alias}_prev`);
    } else {
      aggSelects.push(`${pExpr} AS ${m.alias}_prev`);
    }
  }

  let rewrittenOuter = outerSelectRaw;
  for (const d of dims) rewrittenOuter = rewrittenOuter.replaceAll(`__cur.${d.alias}`, d.alias);
  for (const m of metrics) {
    rewrittenOuter = rewrittenOuter.replaceAll(`__prev.${m.alias}`, `${m.alias}_prev`);
    rewrittenOuter = rewrittenOuter.replaceAll(`__cur.${m.alias}`, m.alias);
  }
  if (hasRowCount) rewrittenOuter = rewrittenOuter.replaceAll("__cur.__rows", "COUNT(*) OVER ()");
  if (rewrittenOuter.includes("__cur.") || rewrittenOuter.includes("__prev.")) return null;

  const orClause = `(${curPred}) OR (${prevPred})`;
  const whereSql = common.length > 0 ? `${common.join(" AND ")} AND (${orClause})` : orClause;
  const aggCte = `SELECT ${aggSelects.join(", ")} FROM ${cur.from} WHERE ${whereSql} GROUP BY ${cur.groupBy.join(", ")} HAVING COUNT(CASE WHEN (${curPred}) THEN 1 END) > 0`;
  return [`WITH __agg AS (${aggCte})`, `SELECT ${rewrittenOuter} FROM __agg`, ...(tail ? [tail] : [])].join(" ");
}

/** Returns a minimal list of `CoalescedPlan` executions that reconstruct every original SQL's exact `QueryResult`. */
export function coalesceLiveSql(statements: readonly string[], opts: CoalesceOptions = {}): CoalescedPlan[] {
  const unique = [...new Set(statements)];
  if (unique.length === 0) return [];
  if (unique.length === 1) {
    const only = unique[0]!;
    const rewritten = rewriteComparisonTable(only, opts);
    return [{ sql: rewritten ?? only, originals: [only], split: (res) => new Map([[only, res]]) }];
  }

  const plans: CoalescedPlan[] = [];
  const byKey = new Map<string, SimpleAggregate[]>();

  for (const sql of unique) {
    const simple = parseSimpleAggregate(sql, opts);
    if (simple) {
      const key = [simple.from, simple.where ?? "", simple.groupBy.join("\u0001"), simple.orderBy ?? ""].join("\u0000");
      const bucket = byKey.get(key);
      if (bucket) bucket.push(simple);
      else byKey.set(key, [simple]);
      continue;
    }
    const rewrittenTable = rewriteComparisonTable(sql, opts);
    plans.push({ sql: rewrittenTable ?? sql, originals: [sql], split: (res) => new Map([[sql, res]]) });
  }

  for (const members of byKey.values()) {
    plans.push(emitSameWherePlan(buildSameWhereGroup(members)));
  }

  return plans;
}
