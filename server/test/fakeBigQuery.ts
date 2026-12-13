/** Runs the planner's real GoogleSQL, translated to SQLite, against in-memory tables. */
import { Database } from "bun:sqlite";
import type { QueryResult } from "../../src/query/result";
import { BigQueryError, MAX_PREVIEW_ROWS, type BigQueryApi, type BigQueryQueryOptions, type BigQueryTableRef } from "../bigquery/client";
import { fieldsFromBigQuerySchema, type BigQuerySchemaField } from "../bigquery/schema";
import { BIGQUERY_READONLY_SCOPE, GoogleError, hasScope } from "../google/google";

export type FakeBigQueryTable = {
  ref: BigQueryTableRef;
  tableType?: string;
  location?: string | null;
  rowCount?: number | null;
  schema: BigQuerySchemaField[];
  rows: unknown[][];
};

export type RecordedQuery = {
  sql: string;
  billingProjectId: string;
  location: string | null;
  maxBytesBilled: number | null;
  accessToken: string;
};

type PendingFakeJob = {
  jobId: string;
  billingProjectId: string;
  location: string | null;
  sql: string;
  ready: boolean;
  cancelled: boolean;
  error?: Error;
  result?: QueryResult;
};

export type FakeBigQuery = {
  api: BigQueryApi;
  setTable(table: FakeBigQueryTable): void;
  deleteTable(ref: BigQueryTableRef): void;
  makeNextQueryPending(): void;
  completeJob(jobId: string): void;
  failJob(jobId: string, error: Error): void;
  failNextQuery(error: Error): void;
  failNextTableGet(error: Error): void;
  setCustomQueryHandler(fn: ((sql: string, opts: BigQueryQueryOptions) => QueryResult | null) | null): void;
  queries: RecordedQuery[];
  tableGets: { ref: BigQueryTableRef; accessToken: string }[];
  previews: { ref: BigQueryTableRef; maxResults: number; accessToken: string }[];
  polls: { jobId: string; billingProjectId: string }[];
  cancelledJobs: { jobId: string; billingProjectId: string }[];
  waitForCancel(jobId: string): Promise<void>;
  resetLogs(): void;
  close(): void;
};

const tableKey = (ref: BigQueryTableRef) => `${ref.projectId}.${ref.datasetId}.${ref.tableId}`;
const sqliteTableName = (key: string) => `bq_${key.replace(/[^A-Za-z0-9_]/g, "_")}`;

function sqliteColType(bqType: string): string {
  switch (bqType.toUpperCase()) {
    case "INTEGER":
    case "INT64":
    case "BOOLEAN":
    case "BOOL":
      return "INTEGER";
    case "FLOAT":
    case "FLOAT64":
    case "NUMERIC":
    case "BIGNUMERIC":
      return "REAL";
    default:
      return "TEXT";
  }
}

/** GoogleSQL escapes with backslashes; SQLite doubles quotes and takes backslashes literally. */
function translateStringLiterals(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "`") {
      const end = sql.indexOf("`", i + 1);
      const stop = end < 0 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch !== "'") {
      out += ch;
      i++;
      continue;
    }
    let text = "";
    i++;
    while (i < sql.length && sql[i] !== "'") {
      if (sql[i] === "\\" && i + 1 < sql.length) {
        const next = sql[i + 1]!;
        text += next === "n" ? "\n" : next === "t" ? "\t" : next;
        i += 2;
      } else {
        text += sql[i];
        i++;
      }
    }
    i++;
    out += `'${text.replaceAll("'", "''")}'`;
  }
  return out;
}

/** Only the GoogleSQL subset `src/query` produces. */
function translateGoogleSqlToSqlite(sql: string, tableMap: ReadonlyMap<string, string>): string {
  let out = translateStringLiterals(sql);

  for (const [bqPath, sqlName] of tableMap) {
    out = out.replaceAll(`\`${bqPath}\``, `"${sqlName}"`);
  }

  out = out.replace(/`([^`]+)`/g, (_, ident: string) => `"${ident.replaceAll('"', '""')}"`);

  out = out.replace(/\b(?:DATE|DATETIME|TIMESTAMP)\s+'([^']*)'/gi, "'$1'");

  out = out.replace(/\bAS\s+STRING\b/gi, "AS TEXT");
  out = out.replace(/\bAS\s+FLOAT64\b/gi, "AS REAL");
  out = out.replace(/\bAS\s+INT64\b/gi, "AS INTEGER");
  out = out.replace(/\bAS\s+BOOL\b/gi, "AS INTEGER");

  out = out.replace(/\bDATE_TRUNC\(\s*([^,()]+(?:\([^)]*\))?)\s*,\s*YEAR\s*\)/gi, "strftime('%Y-01-01', $1)");
  out = out.replace(/\bDATE_TRUNC\(\s*([^,()]+(?:\([^)]*\))?)\s*,\s*MONTH\s*\)/gi, "strftime('%Y-%m-01', $1)");
  out = out.replace(/\bDATE_TRUNC\(\s*([^,()]+(?:\([^)]*\))?)\s*,\s*DAY\s*\)/gi, "strftime('%Y-%m-%d', $1)");
  out = out.replace(/\bDATE_TRUNC\(\s*([^,()]+(?:\([^)]*\))?)\s*,\s*WEEK\([^)]*\)\s*\)/gi, "strftime('%Y-%m-%d', $1)");
  out = out.replace(
    /\bDATE_TRUNC\(\s*([^,()]+(?:\([^)]*\))?)\s*,\s*QUARTER\s*\)/gi,
    "strftime('%Y-', $1) || printf('%02d', ((CAST(strftime('%m', $1) AS INTEGER) - 1) / 3) * 3 + 1) || '-01'",
  );

  out = out.replace(/\bDATE\(([^()]+)\)/gi, "substr($1, 1, 10)");

  // Assumes COUNTIF's condition has no nested parentheses.
  out = out.replace(/\bCOUNTIF\(/gi, "SUM(CASE WHEN ");
  out = out.replace(/\bIF\(/gi, "IIF(");

  // GoogleSQL's LIKE escapes with backslash; SQLite needs an explicit ESCAPE.
  out = out.replace(/\bLIKE\s+('(?:''|[^'])*')/gi, "LIKE $1 ESCAPE '\\'");

  return out;
}

export function createFakeBigQuery(options: {
  scopesOfAccessToken?: (token: string) => string[] | undefined;
} = {}): FakeBigQuery {
  const sqlite = new Database(":memory:");
  const tables = new Map<string, FakeBigQueryTable>();
  const tableNameMap = new Map<string, string>();
  const jobs = new Map<string, PendingFakeJob>();
  let jobCounter = 0;
  let pendingCount = 0;
  let nextQueryError: Error | null = null;
  let nextTableGetError: Error | null = null;
  let customHandler: ((sql: string, opts: BigQueryQueryOptions) => QueryResult | null) | null = null;

  function checkToken(accessToken: string): void {
    if (!options.scopesOfAccessToken) return;
    const scopes = options.scopesOfAccessToken(accessToken);
    if (!scopes) throw new GoogleError("unauthorized");
    if (!hasScope(scopes, BIGQUERY_READONLY_SCOPE)) {
      throw new BigQueryError("no_access", "Insufficient authentication scopes.", 403, "accessDenied");
    }
  }

  function syncSqliteTable(table: FakeBigQueryTable): void {
    const key = tableKey(table.ref);
    const sqlName = sqliteTableName(key);
    tableNameMap.set(key, sqlName);
    sqlite.exec(`DROP TABLE IF EXISTS "${sqlName}"`);
    const { fields } = fieldsFromBigQuerySchema(table.schema);
    const colDefs = fields.map((f) => `"${f.id}" ${sqliteColType(f.nativeType ?? "STRING")}`).join(", ");
    if (!colDefs) return;
    sqlite.exec(`CREATE TABLE "${sqlName}" (${colDefs})`);
    if (table.rows.length === 0) return;

    const supportedIndices = table.schema
      .map((col, idx) => (fields.some((f) => f.id === col.name) ? idx : -1))
      .filter((i) => i >= 0);
    const placeholders = supportedIndices.map(() => "?").join(", ");
    const insert = sqlite.prepare(`INSERT INTO "${sqlName}" VALUES (${placeholders})`);
    for (const row of table.rows) {
      const values = supportedIndices.map((idx) => {
        const val = row[idx];
        if (val === undefined || val === null) return null;
        if (typeof val === "boolean") return val ? 1 : 0;
        return val as string | number;
      });
      insert.run(...values);
    }
  }

  function runSql(sql: string, opts: BigQueryQueryOptions): QueryResult {
    if (customHandler) {
      const handled = customHandler(sql, opts);
      if (handled) return handled;
    }
    const translated = translateGoogleSqlToSqlite(sql, tableNameMap);
    try {
      const stmt = sqlite.prepare(translated);
      const rawRows = stmt.values() as unknown[][];
      const columns = stmt.columnNames;
      const limit = opts.maxResults ?? 10_000;
      return { columns, rows: rawRows.slice(0, limit) };
    } catch (err) {
      throw new BigQueryError(
        "invalid_query",
        `FakeBigQuery SQL error: ${err instanceof Error ? err.message : String(err)} (SQL: ${translated})`,
        400,
        "invalidQuery",
      );
    }
  }

  const cancelWaiters = new Map<string, (() => void)[]>();

  const fake: FakeBigQuery = {
    queries: [],
    tableGets: [],
    previews: [],
    polls: [],
    cancelledJobs: [],
    waitForCancel(jobId) {
      if (fake.cancelledJobs.some((c) => c.jobId === jobId)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const list = cancelWaiters.get(jobId) ?? [];
        list.push(resolve);
        cancelWaiters.set(jobId, list);
      });
    },

    setTable(table) {
      const key = tableKey(table.ref);
      tables.set(key, table);
      syncSqliteTable(table);
    },

    deleteTable(ref) {
      const key = tableKey(ref);
      tables.delete(key);
      const sqlName = tableNameMap.get(key);
      if (sqlName) {
        sqlite.exec(`DROP TABLE IF EXISTS "${sqlName}"`);
        tableNameMap.delete(key);
      }
    },

    makeNextQueryPending() {
      pendingCount++;
    },

    completeJob(jobId) {
      const job = jobs.get(jobId);
      if (job) job.ready = true;
    },

    failJob(jobId, error) {
      const job = jobs.get(jobId);
      if (job) job.error = error;
    },

    failNextQuery(error) {
      nextQueryError = error;
    },

    failNextTableGet(error) {
      nextTableGetError = error;
    },

    setCustomQueryHandler(fn) {
      customHandler = fn;
    },

    resetLogs() {
      fake.queries.length = 0;
      fake.tableGets.length = 0;
      fake.previews.length = 0;
      fake.polls.length = 0;
      fake.cancelledJobs.length = 0;
      cancelWaiters.clear();
    },

    close() {
      sqlite.close();
    },

    api: {
      async getTable(accessToken, ref) {
        fake.tableGets.push({ ref, accessToken });
        checkToken(accessToken);
        if (nextTableGetError) {
          const err = nextTableGetError;
          nextTableGetError = null;
          throw err;
        }
        const table = tables.get(tableKey(ref));
        if (!table) {
          throw new BigQueryError("not_found", `Not found: Table ${tableKey(ref)}`, 404, "notFound");
        }
        const tableType = (table.tableType ?? "TABLE").toUpperCase();
        const { fields, skipped } = fieldsFromBigQuerySchema(table.schema);
        return {
          projectId: ref.projectId,
          datasetId: ref.datasetId,
          tableId: ref.tableId,
          tableType,
          location: table.location ?? "US",
          rowCount: table.rowCount !== undefined ? table.rowCount : table.rows.length,
          fields,
          schemaFields: table.schema,
          skipped,
        };
      },

      async listTableData(accessToken, ref, schemaFields, maxResults = MAX_PREVIEW_ROWS) {
        const limit = Math.max(1, Math.min(Math.floor(maxResults), MAX_PREVIEW_ROWS));
        fake.previews.push({ ref, maxResults: limit, accessToken });
        checkToken(accessToken);
        const table = tables.get(tableKey(ref));
        if (!table) {
          throw new BigQueryError("not_found", `Not found: Table ${tableKey(ref)}`, 404, "notFound");
        }
        const { fields } = fieldsFromBigQuerySchema(schemaFields);
        const supported = new Set(fields.map((f) => f.id));
        const indices = schemaFields
          .map((col, i) => (supported.has(col.name) ? i : -1))
          .filter((i) => i >= 0);
        const columns = indices.map((i) => schemaFields[i]!.name);
        const rows = table.rows.slice(0, limit).map((row) => indices.map((i) => (row[i] === undefined ? null : row[i])));
        return { columns, rows };
      },

      async startQuery(accessToken, billingProjectId, opts) {
        fake.queries.push({
          sql: opts.sql,
          billingProjectId,
          location: opts.location ?? null,
          maxBytesBilled: opts.maxBytesBilled ?? null,
          accessToken,
        });
        checkToken(accessToken);
        if (nextQueryError) {
          const err = nextQueryError;
          nextQueryError = null;
          throw err;
        }
        if (pendingCount > 0) {
          pendingCount--;
          const jobId = `fake-bq-job-${++jobCounter}`;
          const location = opts.location ?? "US";
          jobs.set(jobId, {
            jobId,
            billingProjectId,
            location,
            sql: opts.sql,
            ready: false,
            cancelled: false,
            result: runSql(opts.sql, opts),
          });
          return { status: "pending", jobId, location };
        }
        const result = runSql(opts.sql, opts);
        return { status: "ready", result, bytesProcessed: 4096, location: opts.location ?? "US" };
      },

      async pollQueryJob(accessToken, billingProjectId, jobId) {
        fake.polls.push({ jobId, billingProjectId });
        checkToken(accessToken);
        const job = jobs.get(jobId);
        if (!job) throw new BigQueryError("job_not_found", `Not found: Job ${jobId}`, 404, "notFound");
        if (job.error) throw job.error;
        if (!job.ready) return { status: "pending" };
        return { status: "ready", result: job.result ?? { columns: [], rows: [] }, bytesProcessed: 4096 };
      },

      async cancelQueryJob(accessToken, billingProjectId, jobId) {
        fake.cancelledJobs.push({ jobId, billingProjectId });
        const waiting = cancelWaiters.get(jobId);
        if (waiting) {
          cancelWaiters.delete(jobId);
          for (const resolve of waiting) resolve();
        }
        checkToken(accessToken);
        const job = jobs.get(jobId);
        if (job) job.cancelled = true;
      },
    },
  };

  return fake;
}
