/**
 * Coalesces simple single-table aggregate statements in a live batch into fewer warehouse scans and splits each
 * result back to its original columns. Anything with CTEs, joins, HAVING, LIMIT, windows, QUALIFY or subqueries passes through.
 */
import type { QueryResult } from "../../src/query/result";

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

type ComparisonTotals = {
  sql: string;
  cur: SimpleAggregate;
  prev: SimpleAggregate;
  metricCount: number;
};

const SIMPLE_AGG_RE = /^(SUM|AVG|MIN|MAX|COUNT)\s*\(([\s\S]+)\)$/i;
const COUNT_DISTINCT_RE = /^COUNT\s*\(\s*DISTINCT\s+([\s\S]+)\)$/i;
const COUNTIF_RE = /^COUNTIF\s*\(([\s\S]+)\)$/i;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_MULTI_WHERE_GROUPS = 4;

/** Scans SQL at paren depth 0, skipping quoted literals/identifiers, invoking `visit` on unquoted characters. */
function scanTopLevel(sql: string, visit: (index: number, ch: string) => boolean | void): void {
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < sql.length) {
        const c = sql[i]!;
        if (c === "\\" && quote !== '"' && i + 1 < sql.length) {
          i += 2;
          continue;
        }
        if (c === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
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
    if (depth === 0) {
      if (visit(i, ch) === true) return;
    }
  }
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

/** Rejects any nested SELECT subquery (even inside parentheses). */
function hasSubquery(sql: string): boolean {
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < sql.length) {
        const c = sql[i]!;
        if (c === "\\" && quote !== '"' && i + 1 < sql.length) {
          i += 2;
          continue;
        }
        if (c === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth > 0 && (ch === "S" || ch === "s") && matchKeywordAt(sql, i, "SELECT")) return true;
  }
  return false;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  scanTopLevel(text, (i, ch) => {
    if (ch === ",") {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  });
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

/** Splits a WHERE expression into top-level AND conjuncts. Never splits inside OR or parentheses. */
function splitTopLevelAnd(where: string): string[] | null {
  let hasTopOr = false;
  const cuts: number[] = [];
  scanTopLevel(where, (i, ch) => {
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
function parseSelectItem(raw: string): SelectItem | null {
  let asPos = -1;
  scanTopLevel(raw, (i, ch) => {
    if ((ch === "A" || ch === "a") && matchKeywordAt(raw, i, "AS")) {
      asPos = i;
    }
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
 * Returns null for anything complex or ambiguous.
 */
export function parseSimpleAggregate(sql: string): SimpleAggregate | null {
  const trimmed = sql.trim();
  if (!/^SELECT\b/i.test(trimmed)) return null;
  if (/^SELECT\s+DISTINCT\b/i.test(trimmed)) return null;
  if (hasSubquery(trimmed)) return null;

  let fromPos = -1;
  let wherePos = -1;
  let groupPos = -1;
  let orderPos = -1;
  let rejected = false;

  scanTopLevel(trimmed, (i, ch) => {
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
      const rest = trimmed.slice(i + 5);
      if (/^\s+BY\b/i.test(rest)) {
        if (groupPos >= 0 || fromPos < 0 || orderPos >= 0) {
          rejected = true;
          return true;
        }
        groupPos = i;
      }
    } else if ((ch === "O" || ch === "o") && matchKeywordAt(trimmed, i, "ORDER")) {
      const rest = trimmed.slice(i + 5);
      if (/^\s+BY\b/i.test(rest)) {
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
  // Reject multi-table FROM (`FROM a, b`) or aliased/expression FROMs with spaces
  if (!from || splitTopLevelCommas(from).length !== 1 || /\s/.test(from)) return null;

  const whereEnd = groupPos >= 0 ? groupPos : orderPos >= 0 ? orderPos : trimmed.length;
  const where = wherePos >= 0 ? trimmed.slice(wherePos + 5, whereEnd).trim() : null;

  let groupBy: string[] = [];
  if (groupPos >= 0) {
    const groupEnd = orderPos >= 0 ? orderPos : trimmed.length;
    groupBy = splitTopLevelCommas(trimmed.slice(groupPos, groupEnd).replace(/^GROUP\s+BY\s+/i, ""));
    if (groupBy.length === 0) return null;
  }

  let orderBy: string | null = null;
  if (orderPos >= 0) {
    orderBy = trimmed.slice(orderPos).replace(/^ORDER\s+BY\s+/i, "").trim();
  }

  const rawItems = splitTopLevelCommas(selectPart);
  if (rawItems.length === 0) return null;
  const items: SelectItem[] = [];
  for (const raw of rawItems) {
    const parsed = parseSelectItem(raw);
    if (!parsed) return null;
    items.push(parsed);
  }

  // Every GROUP BY expression must be projected (so merged rows carry all grouping keys).
  // And non-group items must look like aggregate calls (not bare columns or arbitrary constants).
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

  // If grouped + ordered, only fold when ORDER BY references projected group aliases (so row order is identical for all).
  if (groupBy.length > 0 && orderBy !== null) {
    const dimAliases = new Set(items.filter((it) => groupSet.has(it.expr)).map((it) => it.alias));
    const orderTerms = splitTopLevelCommas(orderBy);
    for (const term of orderTerms) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+(?:ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?$/i.exec(term);
      if (!m || !dimAliases.has(m[1]!)) return null;
    }
  }

  return { sql, items, from, where, groupBy, orderBy };
}

/**
 * Recognises QueryCast's `buildTableComparisonQuery` scalar totals shape:
 *   WITH __cur AS (<simple ungrouped>), __prev AS (<simple ungrouped>) SELECT ... FROM __cur CROSS JOIN __prev
 * so table totals can share the same coalesced scalar scan as sibling scorecards.
 */
function parseComparisonTotals(sql: string): ComparisonTotals | null {
  const trimmed = sql.trim();
  if (!trimmed.startsWith("WITH __cur AS (")) return null;
  const curStart = "WITH __cur AS (".length;
  let depth = 1;
  let curEnd = -1;
  for (let i = curStart; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < trimmed.length) {
        const c = trimmed[i]!;
        if (c === "\\" && q !== '"' && i + 1 < trimmed.length) {
          i += 2;
          continue;
        }
        if (c === q) {
          if (trimmed[i + 1] === q) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        curEnd = i;
        break;
      }
    }
  }
  if (curEnd < 0) return null;
  const afterCur = trimmed.slice(curEnd + 1);
  const prevPrefix = ", __prev AS (";
  if (!afterCur.startsWith(prevPrefix)) return null;
  const prevStart = curEnd + 1 + prevPrefix.length;
  depth = 1;
  let prevEnd = -1;
  for (let i = prevStart; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < trimmed.length) {
        const c = trimmed[i]!;
        if (c === "\\" && q !== '"' && i + 1 < trimmed.length) {
          i += 2;
          continue;
        }
        if (c === q) {
          if (trimmed[i + 1] === q) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) {
        prevEnd = i;
        break;
      }
    }
  }
  if (prevEnd < 0) return null;
  const rest = trimmed.slice(prevEnd + 1).trim();
  if (!rest.endsWith("FROM __cur CROSS JOIN __prev")) return null;

  const cur = parseSimpleAggregate(trimmed.slice(curStart, curEnd));
  const prev = parseSimpleAggregate(trimmed.slice(prevStart, prevEnd));
  if (!cur || !prev) return null;
  if (cur.groupBy.length > 0 || prev.groupBy.length > 0) return null;
  if (cur.from !== prev.from || cur.items.length !== prev.items.length) return null;
  for (let i = 0; i < cur.items.length; i++) {
    if (cur.items[i]!.alias !== `m${i}` || prev.items[i]!.alias !== `m${i}`) return null;
  }
  // Confirm outer select matches the standard 4-column-per-metric comparison layout without showAs or ORDER/LIMIT.
  const expectedPrefix = `SELECT ${cur.items
    .map(
      (_, i) =>
        `__cur.m${i} AS m${i}, __prev.m${i} AS m${i}_prev,`,
    )
    .join(" ")}`;
  if (!rest.startsWith(expectedPrefix.slice(0, expectedPrefix.indexOf(",") + 1))) return null;
  if (rest.includes("__shown")) return null;

  return { sql, cur, prev, metricCount: cur.items.length };
}

function buildComparisonTotalsRow(curRow: readonly unknown[], prevRow: readonly unknown[], metricCount: number): QueryResult {
  const columns: string[] = [];
  const row: unknown[] = [];
  for (let i = 0; i < metricCount; i++) {
    const rawCur = curRow[i] ?? null;
    const rawPrev = prevRow[i] ?? null;
    const c = rawCur === null ? null : Number(rawCur);
    const p = rawPrev === null ? null : Number(rawPrev);
    const delta = c === null || p === null ? null : c - p;
    const pct = c === null || p === null || p === 0 ? null : (c - p) / Math.abs(p);
    columns.push(`m${i}`, `m${i}_prev`, `m${i}_delta`, `m${i}_pct`);
    row.push(rawCur, rawPrev, delta, pct);
  }
  return { columns, rows: [row] };
}

/** Rewrites a standard aggregate expression to filter rows with `predicate` inside CASE WHEN. */
function conditionalizeAggregate(expr: string, predicate: string): string | null {
  const trimmed = expr.trim();
  const countIf = COUNTIF_RE.exec(trimmed);
  if (countIf) {
    return `COUNTIF((${predicate}) AND (${countIf[1]!.trim()}))`;
  }
  const cd = COUNT_DISTINCT_RE.exec(trimmed);
  if (cd) {
    const inner = cd[1]!.trim();
    if (hasNestedAggregate(inner)) return null;
    return `COUNT(DISTINCT CASE WHEN (${predicate}) THEN (${inner}) END)`;
  }
  const m = SIMPLE_AGG_RE.exec(trimmed);
  if (!m) return null;
  const fn = m[1]!.toUpperCase();
  const inner = m[2]!.trim();
  if (inner === "*") {
    return fn === "COUNT" ? `COUNT(CASE WHEN (${predicate}) THEN 1 END)` : null;
  }
  if (hasNestedAggregate(inner)) return null;
  // Reject comma-separated multi-arg calls just in case.
  if (splitTopLevelCommas(inner).length !== 1) return null;
  return `${fn}(CASE WHEN (${predicate}) THEN (${inner}) END)`;
}

function hasNestedAggregate(expr: string): boolean {
  return /\b(SUM|AVG|MIN|MAX|COUNT|COUNTIF)\s*\(/i.test(expr);
}

type SameWhereGroup = {
  from: string;
  where: string | null;
  groupBy: string[];
  orderBy: string | null;
  members: SimpleAggregate[];
  /** Deduplicated projected expressions (dims first, then metrics). */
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

function emitSameWherePlan(group: SameWhereGroup, virtualOriginals?: Set<string>): CoalescedPlan {
  // Single member and no virtual originals: keep exact original SQL untouched.
  if (group.members.length === 1 && (!virtualOriginals || !virtualOriginals.has(group.members[0]!.sql))) {
    const only = group.members[0]!;
    return {
      sql: only.sql,
      originals: [only.sql],
      split: (res) => new Map([[only.sql, res]]),
    };
  }
  const first = group.members[0]!;
  const groupSet = new Set(group.groupBy);
  // Preserve dimension aliases from the first member so ORDER BY aliases remain valid.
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
 * Merges 2..MAX_MULTI_WHERE_GROUPS ungrouped scalar groups targeting the same table into one conditional-aggregation
 * scan, factoring out common AND conjuncts so partition pruning and clustering stay intact.
 */
function tryMergeMultiWhereScalar(groups: SameWhereGroup[]): CoalescedPlan | null {
  if (groups.length < 2 || groups.length > MAX_MULTI_WHERE_GROUPS) return null;
  // Never mix unfiltered queries with filtered queries (an unfiltered scan shouldn't slow down a 30-day filtered card).
  if (groups.some((g) => g.where === null)) return null;

  const conjunctLists: string[][] = [];
  for (const g of groups) {
    const parts = splitTopLevelAnd(g.where!);
    if (!parts || parts.length === 0) return null;
    conjunctLists.push(parts);
  }

  // Common conjuncts present in every group's WHERE.
  const commonSet = new Set(conjunctLists[0]!);
  for (let i = 1; i < conjunctLists.length; i++) {
    const next = new Set(conjunctLists[i]!);
    for (const c of commonSet) {
      if (!next.has(c)) commonSet.delete(c);
    }
  }
  const common = conjunctLists[0]!.filter((c) => commonSet.has(c));
  const diffs = conjunctLists.map((list) => list.filter((c) => !commonSet.has(c)));
  // If any group had NO diff (it's a strict superset of others), skip so we don't widen a narrow query.
  if (diffs.some((d) => d.length === 0)) return null;

  const diffPreds = diffs.map((d) => d.join(" AND "));
  const selectParts: string[] = [];
  const memberSlices: { member: SimpleAggregate; indices: number[] }[] = [];
  const exprKeyToIndex = new Map<string, number>();

  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx]!;
    const pred = diffPreds[gIdx]!;
    for (const member of group.members) {
      const indices: number[] = [];
      for (const item of member.items) {
        const condExpr = conditionalizeAggregate(item.expr, pred);
        if (!condExpr) return null;
        let idx = exprKeyToIndex.get(condExpr);
        if (idx === undefined) {
          idx = selectParts.length;
          exprKeyToIndex.set(condExpr, idx);
          selectParts.push(`${condExpr} AS __c${idx}`);
        }
        indices.push(idx);
      }
      memberSlices.push({ member, indices });
    }
  }

  const orClause = diffPreds.map((p) => `(${p})`).join(" OR ");
  const whereSql = common.length > 0 ? `${common.join(" AND ")} AND (${orClause})` : orClause;
  const mergedSql = `SELECT ${selectParts.join(", ")} FROM ${groups[0]!.from} WHERE ${whereSql}`;

  return {
    sql: mergedSql,
    originals: memberSlices.map((m) => m.member.sql),
    split(result) {
      const row = result.rows[0] ?? [];
      const out = new Map<string, QueryResult>();
      for (const { member, indices } of memberSlices) {
        out.set(member.sql, {
          columns: member.items.map((it) => it.alias),
          rows: [indices.map((idx) => row[idx] ?? null)],
        });
      }
      return out;
    },
  };
}

/**
 * Rewrites QueryCast's grouped table comparison query (`WITH __cur AS (... GROUP BY ...), __prev AS (... GROUP BY ...)
 * SELECT ... FROM __cur LEFT JOIN __prev ON __cur.d0 IS NOT DISTINCT FROM __prev.d0 ...`) into a single-scan
 * conditional-aggregation query when there is no date-alignment shift or window calculation. Avoids BigQuery's
 * non-equi `IS NOT DISTINCT FROM` nested-loop join and cuts two full scans down to one.
 */
export function rewriteComparisonTable(sql: string): string | null {
  const trimmed = sql.trim();
  if (!trimmed.startsWith("WITH __cur AS (")) return null;
  const curStart = "WITH __cur AS (".length;
  const curEnd = findMatchingParen(trimmed, curStart - 1);
  if (curEnd < 0) return null;
  const afterCur = trimmed.slice(curEnd + 1);
  const prevPrefix = ", __prev AS (";
  if (!afterCur.startsWith(prevPrefix)) return null;
  const prevStart = curEnd + 1 + prevPrefix.length;
  const prevEnd = findMatchingParen(trimmed, prevStart - 1);
  if (prevEnd < 0) return null;

  const rest = trimmed.slice(prevEnd + 1).trim();
  if (rest.includes("__shown")) return null;
  const fromJoinMarker = " FROM __cur LEFT JOIN __prev ON ";
  const joinIdx = rest.indexOf(fromJoinMarker);
  if (joinIdx < 0) return null;

  const outerSelectRaw = rest.slice("SELECT ".length, joinIdx).trim();
  if (!rest.startsWith("SELECT ")) return null;
  const afterOn = rest.slice(joinIdx + fromJoinMarker.length);
  const orderIdx = findTopLevelKeyword(afterOn, "ORDER");
  const limitIdx = findTopLevelKeyword(afterOn, "LIMIT");
  const tailStart =
    orderIdx >= 0 && limitIdx >= 0 ? Math.min(orderIdx, limitIdx) : orderIdx >= 0 ? orderIdx : limitIdx;
  const onClause = (tailStart >= 0 ? afterOn.slice(0, tailStart) : afterOn).trim();
  const tail = tailStart >= 0 ? afterOn.slice(tailStart).trim() : "";

  let curSql = trimmed.slice(curStart, curEnd).trim();
  const prevSql = trimmed.slice(prevStart, prevEnd).trim();

  // Strip the optional `, COUNT(*) OVER () AS __rows` from `__cur` before parsing as a simple aggregate.
  const rowCountSuffix = ", COUNT(*) OVER () AS __rows";
  const hasRowCount = curSql.includes(rowCountSuffix);
  if (hasRowCount) curSql = curSql.replace(rowCountSuffix, "");

  const cur = parseSimpleAggregate(curSql);
  const prev = parseSimpleAggregate(prevSql);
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

  // Require exact non-shifted dimension join (`__cur.d0 IS NOT DISTINCT FROM __prev.d0 AND ...`).
  const expectedOn = dims.map((d) => `__cur.${d.alias} IS NOT DISTINCT FROM __prev.${d.alias}`).join(" AND ");
  if (onClause !== expectedOn) return null;

  const curParts = splitTopLevelAnd(cur.where);
  const prevParts = splitTopLevelAnd(prev.where);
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
    const cExpr = conditionalizeAggregate(m.expr, curPred);
    const pExpr = conditionalizeAggregate(m.expr, prevPred);
    if (!cExpr || !pExpr) return null;
    aggSelects.push(`${cExpr} AS ${m.alias}`);
    if (isZeroOnEmptyAggregate(m.expr)) {
      aggSelects.push(`CASE WHEN COUNT(CASE WHEN (${prevPred}) THEN 1 END) > 0 THEN ${pExpr} ELSE NULL END AS ${m.alias}_prev`);
    } else {
      aggSelects.push(`${pExpr} AS ${m.alias}_prev`);
    }
  }

  // Rewrite outer SELECT references from `__cur.<col>` / `__prev.<m>` to `__agg` columns and push `__rows` window out.
  let rewrittenOuter = outerSelectRaw;
  for (const d of dims) {
    rewrittenOuter = rewrittenOuter.replaceAll(`__cur.${d.alias}`, d.alias);
  }
  for (const m of metrics) {
    rewrittenOuter = rewrittenOuter.replaceAll(`__prev.${m.alias}`, `${m.alias}_prev`);
    rewrittenOuter = rewrittenOuter.replaceAll(`__cur.${m.alias}`, m.alias);
  }
  if (hasRowCount) {
    rewrittenOuter = rewrittenOuter.replaceAll("__cur.__rows", "COUNT(*) OVER ()");
  }
  // Safety check: no leftover `__cur.` or `__prev.` references.
  if (rewrittenOuter.includes("__cur.") || rewrittenOuter.includes("__prev.")) return null;

  const orClause = `(${curPred}) OR (${prevPred})`;
  const whereSql = common.length > 0 ? `${common.join(" AND ")} AND (${orClause})` : orClause;
  const aggCte = `SELECT ${aggSelects.join(", ")} FROM ${cur.from} WHERE ${whereSql} GROUP BY ${cur.groupBy.join(", ")} HAVING COUNT(CASE WHEN (${curPred}) THEN 1 END) > 0`;
  return [`WITH __agg AS (${aggCte})`, `SELECT ${rewrittenOuter} FROM __agg`, ...(tail ? [tail] : [])].join(" ");
}

function isZeroOnEmptyAggregate(expr: string): boolean {
  const t = expr.trim();
  return /^COUNT\s*\(/i.test(t) || /^COUNTIF\s*\(/i.test(t);
}

function findMatchingParen(sql: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < sql.length; i++) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < sql.length) {
        const c = sql[i]!;
        if (c === "\\" && q !== '"' && i + 1 < sql.length) {
          i += 2;
          continue;
        }
        if (c === q) {
          if (sql[i + 1] === q) {
            i += 2;
            continue;
          }
          break;
        }
        i++;
      }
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

function findTopLevelKeyword(sql: string, keyword: string): number {
  let found = -1;
  scanTopLevel(sql, (i, ch) => {
    if ((ch === keyword[0] || ch === keyword[0]!.toLowerCase()) && matchKeywordAt(sql, i, keyword)) {
      found = i;
      return true;
    }
  });
  return found;
}

/**
 * Given a list of deduplicated cache-missed SQL statements for the same source target, returns a minimal list of
 * `CoalescedPlan` executions that reconstruct every original SQL's exact `QueryResult`.
 */
export function coalesceLiveSql(statements: readonly string[]): CoalescedPlan[] {
  const unique = [...new Set(statements)];
  if (unique.length === 0) return [];
  if (unique.length === 1) {
    const only = unique[0]!;
    const rewritten = rewriteComparisonTable(only);
    return [
      {
        sql: rewritten ?? only,
        originals: [only],
        split: (res) => new Map([[only, res]]),
      },
    ];
  }

  const passthrough: CoalescedPlan[] = [];
  const simpleBySql = new Map<string, SimpleAggregate>();
  const totalsList: ComparisonTotals[] = [];
  const virtualOriginals = new Set<string>();

  for (const sql of unique) {
    const simple = parseSimpleAggregate(sql);
    if (simple) {
      simpleBySql.set(sql, simple);
      continue;
    }
    const totals = parseComparisonTotals(sql);
    if (totals) {
      totalsList.push(totals);
      continue;
    }
    const rewrittenTable = rewriteComparisonTable(sql);
    passthrough.push({
      sql: rewrittenTable ?? sql,
      originals: [sql],
      split: (res) => new Map([[sql, res]]),
    });
  }

  // Only decompose a comparison-totals CROSS JOIN if its table also has another scalar query to ride with,
  // or if we can merge its own __cur + __prev into one scan (which is already a 2x scan win!).
  const decomposedTotals: ComparisonTotals[] = [];
  for (const totals of totalsList) {
    const curSql = totals.cur.sql;
    const prevSql = totals.prev.sql;
    if (!simpleBySql.has(curSql)) {
      simpleBySql.set(curSql, totals.cur);
      virtualOriginals.add(curSql);
    }
    if (!simpleBySql.has(prevSql)) {
      simpleBySql.set(prevSql, totals.prev);
      virtualOriginals.add(prevSql);
    }
    decomposedTotals.push(totals);
  }

  // Pass 1: group by exact (from, where, groupBy, orderBy).
  const byKey = new Map<string, SimpleAggregate[]>();
  for (const simple of simpleBySql.values()) {
    const key = [
      simple.from,
      simple.where ?? "",
      simple.groupBy.join("\u0001"),
      simple.orderBy ?? "",
    ].join("\u0000");
    const bucket = byKey.get(key);
    if (bucket) bucket.push(simple);
    else byKey.set(key, [simple]);
  }

  const grouped: SameWhereGroup[] = [];
  const scalarByFrom = new Map<string, SameWhereGroup[]>();
  for (const members of byKey.values()) {
    const group = buildSameWhereGroup(members);
    if (group.groupBy.length === 0) {
      const list = scalarByFrom.get(group.from) ?? [];
      list.push(group);
      scalarByFrom.set(group.from, list);
    } else {
      grouped.push(group);
    }
  }

  const plans: CoalescedPlan[] = [...passthrough];
  for (const group of grouped) {
    plans.push(emitSameWherePlan(group));
  }

  // Pass 2: merge ungrouped scalar groups on the same table into conditional-aggregation scans.
  // Keep multi-period COUNT(DISTINCT) queries separate per period so each period's distinct hash runs in parallel
  // instead of serializing two high-cardinality distinct sets through one global reducer.
  const hasCountDistinct = (s: SimpleAggregate) => s.items.some((it) => COUNT_DISTINCT_RE.test(it.expr.trim()));
  const scalarPlans: CoalescedPlan[] = [];
  for (const groups of scalarByFrom.values()) {
    const filtered = groups.filter((g) => g.where !== null);
    const unfiltered = groups.filter((g) => g.where === null);
    for (const g of unfiltered) scalarPlans.push(emitSameWherePlan(g, virtualOriginals));

    const multiDistinctPeriods = filtered.filter((g) => g.members.some(hasCountDistinct)).length > 1;
    const mergeableFiltered: SameWhereGroup[] = [];
    if (multiDistinctPeriods) {
      for (const g of filtered) {
        const distinctMembers = g.members.filter(hasCountDistinct);
        const regularMembers = g.members.filter((m) => !hasCountDistinct(m));
        if (distinctMembers.length > 0) {
          scalarPlans.push(emitSameWherePlan(buildSameWhereGroup(distinctMembers), virtualOriginals));
        }
        if (regularMembers.length > 0) {
          mergeableFiltered.push(buildSameWhereGroup(regularMembers));
        }
      }
    } else {
      mergeableFiltered.push(...filtered);
    }

    for (let i = 0; i < mergeableFiltered.length; i += MAX_MULTI_WHERE_GROUPS) {
      const chunk = mergeableFiltered.slice(i, i + MAX_MULTI_WHERE_GROUPS);
      const merged = tryMergeMultiWhereScalar(chunk);
      if (merged) {
        scalarPlans.push(merged);
      } else {
        for (const g of chunk) scalarPlans.push(emitSameWherePlan(g, virtualOriginals));
      }
    }
  }

  // Attach decomposed comparison-totals reconstructions onto whichever plan owns their cur & prev.
  if (decomposedTotals.length === 0) {
    return [...plans, ...scalarPlans];
  }

  // Check if each decomposedTotals's cur and prev landed in the same scalarPlan (usual case via Pass 2!).
  const planBySql = new Map<string, CoalescedPlan>();
  for (const p of scalarPlans) {
    for (const orig of p.originals) planBySql.set(orig, p);
  }

  const extrasByPlan = new Map<CoalescedPlan, ComparisonTotals[]>();
  for (const totals of decomposedTotals) {
    const pCur = planBySql.get(totals.cur.sql);
    const pPrev = planBySql.get(totals.prev.sql);
    if (pCur && pCur === pPrev) {
      const list = extrasByPlan.get(pCur) ?? [];
      list.push(totals);
      extrasByPlan.set(pCur, list);
    } else {
      // Fallback: run the original totals SQL directly if cur and prev couldn't merge into one plan.
      plans.push({
        sql: totals.sql,
        originals: [totals.sql],
        split: (res) => new Map([[totals.sql, res]]),
      });
    }
  }

  for (const p of scalarPlans) {
    const extras = extrasByPlan.get(p);
    if (!extras) {
      const realOriginals = p.originals.filter((s) => !virtualOriginals.has(s));
      if (realOriginals.length > 0) {
        plans.push({
          sql: p.sql,
          originals: realOriginals,
          split(res) {
            const full = p.split(res);
            const out = new Map<string, QueryResult>();
            for (const s of realOriginals) {
              const v = full.get(s);
              if (v) out.set(s, v);
            }
            return out;
          },
        });
      }
      continue;
    }
    const realOriginals = [
      ...p.originals.filter((s) => !virtualOriginals.has(s)),
      ...extras.map((e) => e.sql),
    ];
    plans.push({
      sql: p.sql,
      originals: realOriginals,
      split(res) {
        const full = p.split(res);
        const out = new Map<string, QueryResult>();
        for (const s of p.originals) {
          if (!virtualOriginals.has(s)) {
            const v = full.get(s);
            if (v) out.set(s, v);
          }
        }
        for (const e of extras) {
          const curRes = full.get(e.cur.sql);
          const prevRes = full.get(e.prev.sql);
          if (curRes && prevRes) {
            out.set(e.sql, buildComparisonTotalsRow(curRes.rows[0] ?? [], prevRes.rows[0] ?? [], e.metricCount));
          }
        }
        return out;
      },
    });
  }

  return plans;
}
