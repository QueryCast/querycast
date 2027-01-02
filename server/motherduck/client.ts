/**
 * Talks to MotherDuck through its PostgreSQL endpoint, which takes DuckDB SQL. It has no cursors and no statement
 * timeout, so the row cap is part of the query and this side stops a statement that takes too long.
 */
import type pg from "pg";
import type { LiveRelation, SkippedColumn } from "../../src/data/liveSources";
import type { MotherduckConnectionInput } from "../../src/data/motherduck";
import type { Field, FieldType, LiveTableRef } from "../../src/document/types";
import { motherduckTablePath } from "../../src/query/motherduckDialect";
import { sqlLiteral } from "../../src/query/sqlValues";
import { ConnectionError } from "../live/connectionError";
import { createPgPools, MAX_ROWS, readRows, type PgPools, type PgServer, type PoolOptions, type PostgresSession } from "../postgres/client";

export type MotherduckPools = PgPools<MotherduckConnectionInput>;

function mapError(error: unknown): ConnectionError {
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e?.code === "string" ? e.code : "";
  const detail = typeof e?.message === "string" ? e.message : String(error);
  const failed = (kind: ConnectionError["kind"], message: string) => new ConnectionError(kind, message, detail);
  if (/^(?:catalog|binder) error: (?:table|view|schema|catalog|database)\b.*does not exist/is.test(detail)) {
    return failed("not_found", "The table or view could not be found. A read scaling token sees only databases and shares its account has attached.");
  }
  if (code === "42501" || /^permission error/i.test(detail)) return failed("no_access", "This access token isn't allowed to read this table.");
  if (code === "57014" || /^interrupt error/i.test(detail)) return failed("cancelled", "The query was cancelled.");
  if (/^out of memory error/i.test(detail)) return failed("invalid_query", "This query needs more memory than your MotherDuck compute has. Narrow your filters or show fewer rows.");
  if (/^(?:binder|parser|catalog|conversion|out of range|transactioncontext) error/i.test(detail)) return failed("invalid_query", "MotherDuck couldn't run this query.");
  if (/trial has ended/i.test(detail)) return failed("auth_failed", "MotherDuck blocks this organization, as its trial has ended. An admin must choose a plan first.");
  // A connection's own errors carry no DuckDB error class.
  if (/timeout exceeded when trying to connect/i.test(detail)) return failed("busy", "MotherDuck is busy with other queries from this connection. Try again in a moment.");
  if (/self[-_ ]signed|unable[_ ]to[_ ](?:verify|get)|altname|does not support SSL|certificate/i.test(`${code} ${detail}`)) {
    return failed("ssl", "The encrypted connection to MotherDuck couldn't be verified.");
  }
  if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|connection terminated|timeout expired/i.test(`${code} ${detail}`)) {
    return failed("unreachable", "Couldn't reach MotherDuck. Check the host, and that this server can connect to it on port 5432.");
  }
  if (code === "28P01" || code === "28000" || /\b(?:jwt|token)\b|authenticat/i.test(detail)) {
    return failed("auth_failed", "MotherDuck refused the access token. Check that it hasn't expired, and that the host is your organization's region.");
  }
  if (/^invalid input error/i.test(detail) || code.startsWith("42") || code.startsWith("22")) return failed("invalid_query", "MotherDuck couldn't run this query.");
  return failed("error", "MotherDuck couldn't complete this request.");
}

/** Midnight UTC in winter and summer, as text: any zone but UTC writes at least one of them differently. */
const ZONE_PROBE = "SELECT CAST(TIMESTAMPTZ '2024-01-01 00:00:00+00' AS VARCHAR) || CAST(TIMESTAMPTZ '2024-07-01 00:00:00+00' AS VARCHAR)";
const IN_UTC = "2024-01-01 00:00:00+002024-07-01 00:00:00+00";

const sessionsInUtc = new WeakSet<pg.PoolClient>();

/** The dialect reads a TIMESTAMPTZ in the session's zone. Checked instead of set, as the endpoint restricts SET. */
async function requireUtc(client: pg.PoolClient): Promise<void> {
  if (sessionsInUtc.has(client)) return;
  const zone = (await readRows(client, ZONE_PROBE)).rows[0]?.[0];
  if (zone !== IN_UTC) throw new ConnectionError("error", "MotherDuck's session isn't in UTC, so its dates would be wrong.", `Time zone probe: ${String(zone)}`);
  sessionsInUtc.add(client);
}

const PORT = 5432;
/** How the endpoint numbers TIMESTAMP_NS, which PostgreSQL lacks. There it could be any type a user made. */
export const TIMESTAMP_NS_TYPE = 17009;

/** `port` and `ca`: for tests, which stand in for MotherDuck. */
export type MotherduckPoolOptions = PoolOptions & { port?: number; ca?: string };

export function createMotherduckPools({ port = PORT, ca, ...options }: MotherduckPoolOptions): MotherduckPools {
  const server: PgServer<MotherduckConnectionInput> = {
    host: ({ host }) => host,
    config: ({ host, token }) => ({
      port,
      // Every database and share the account has attached.
      database: "md:",
      user: "postgres",
      password: token,
      // The address is pinned, so the certificate is checked against MotherDuck's name.
      ssl: { rejectUnauthorized: true, servername: host, ...(ca !== undefined && { ca }) },
      // Read scaling sends connections with one name to one instance, instead of starting (and billing) one for each.
      options: "--session_name=querycast",
    }),
    async begin(client) {
      await client.query("BEGIN TRANSACTION READ ONLY");
      await requireUtc(client);
    },
    // In a subquery DuckDB refuses a second statement and anything that writes. It keeps the subquery's order.
    read: (client, sql) => readRows(client, `SELECT * FROM (${sql}) LIMIT ${MAX_ROWS + 1}`, { timestampType: TIMESTAMP_NS_TYPE }),
    mapError,
    stopsHere: true,
    timestampType: TIMESTAMP_NS_TYPE,
  };
  return createPgPools(options, server);
}

/** Tables and views in every database and share the account has attached. */
export async function listRelations(session: PostgresSession): Promise<LiveRelation[]> {
  const { rows } = await session.query(
    "SELECT database_name, schema_name, table_name AS name, 'table' AS kind FROM duckdb_tables() WHERE NOT internal AND NOT temporary " +
      "UNION ALL SELECT database_name, schema_name, view_name, 'view' FROM duckdb_views() WHERE NOT internal AND NOT temporary " +
      "ORDER BY database_name, schema_name, name LIMIT 2000",
  );
  return rows.flatMap(([catalog, schema, name, kind]) =>
    catalog === "md_information_schema" ? [] : [{ catalog: String(catalog), schema: String(schema), name: String(name), kind: kind === "view" ? "view" : "table" } as const],
  );
}

const NUMBER_TYPE = /^(?:U?(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)|FLOAT|DOUBLE|DECIMAL\(\d+,\d+\))$/;
const DATE_TYPE = /^(?:DATE|TIMESTAMP(?:_S|_MS|_NS| WITH TIME ZONE)?)$/;
const TEXT_TYPE = /^(?:VARCHAR|UUID|JSON|BIT|INTERVAL|TIME(?:_NS| WITH TIME ZONE)?|ENUM\(.*\))$/s;

/** `type` as DuckDB's DESCRIBE writes it. Null: nested, binary and other values QueryCast can't chart. */
function fieldTypeOf(type: string): FieldType | null {
  // An array of an ENUM starts and ends as an ENUM's own name does, apart from its brackets.
  if (type.endsWith("]")) return null;
  if (NUMBER_TYPE.test(type)) return "number";
  if (DATE_TYPE.test(type)) return "date";
  if (type === "BOOLEAN") return "boolean";
  return TEXT_TYPE.test(type) ? "text" : null;
}

export type MotherduckColumns = { fields: Field[]; skipped: SkippedColumn[]; rowEstimate: number | null };

export async function describeRelation(session: PostgresSession, ref: LiveTableRef): Promise<MotherduckColumns> {
  const columns = await session.query(`SELECT column_name, column_type FROM (DESCRIBE ${motherduckTablePath(ref)})`);
  const named = `database_name = ${sqlLiteral(ref.catalog!)} AND schema_name = ${sqlLiteral(ref.schema)} AND table_name = ${sqlLiteral(ref.table)}`;
  const comments = new Map((await session.query(`SELECT column_name, comment FROM duckdb_columns() WHERE ${named}`)).rows.map(([name, comment]) => [name, comment]));
  const size = (await session.query(`SELECT estimated_size FROM duckdb_tables() WHERE ${named}`)).rows[0]?.[0];
  const fields: Field[] = [];
  const skipped: SkippedColumn[] = [];
  for (const [rawName, rawType] of columns.rows) {
    const name = String(rawName);
    const nativeType = String(rawType);
    const type = fieldTypeOf(nativeType);
    if (!type) {
      skipped.push({ name, type: nativeType });
      continue;
    }
    const comment = comments.get(name);
    fields.push({
      id: name,
      sourceName: name,
      name,
      type,
      role: type === "number" ? "metric" : "dimension",
      // An ENUM's own type lists every value.
      nativeType: nativeType.startsWith("ENUM(") ? "ENUM" : nativeType,
      ...(type === "number" && { defaultAgg: "sum" as const }),
      ...(typeof comment === "string" && comment && { description: comment.slice(0, 500) }),
    });
  }
  return { fields, skipped, rowEstimate: size === null || size === undefined || !Number.isFinite(Number(size)) ? null : Number(size) };
}
