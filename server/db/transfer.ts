/**
 * Copies every row between two databases at the same migration, either dialect to either. Backups are always SQLite,
 * so this is how Postgres is backed up and how a backup is restored into Postgres.
 */

import { PostgresAdapter, type Kysely } from "kysely";

/** Parents before children, so foreign keys hold while rows go in. Each table's key orders its rows for paging. */
export type TableSpec = readonly [string, readonly string[]];

const TABLES: readonly TableSpec[] = [
  ["gc_schedule", ["id"]],
  ["workspaces", ["id"]],
  ["users", ["id"]],
  ["suspensions", ["user_id"]],
  ["auth_sessions", ["id"]],
  ["auth_accounts", ["id"]],
  ["auth_verifications", ["id"]],
  ["auth_rate_limits", ["id"]],
  ["oauth_signing_keys", ["id"]],
  ["oauth_clients", ["id"]],
  ["oauth_resources", ["id"]],
  ["oauth_client_resources", ["id"]],
  ["oauth_refresh_tokens", ["id"]],
  ["oauth_access_tokens", ["id"]],
  ["oauth_consents", ["id"]],
  ["oauth_client_assertions", ["id"]],
  ["ai_tokens", ["id"]],
  ["memberships", ["workspace_id", "user_id"]],
  ["reports", ["id"]],
  ["blobs", ["workspace_id", "sha256"]],
  ["report_blobs", ["report_id", "sha256"]],
  ["pending_uploads", ["id"]],
  ["report_files", ["report_id", "file_id"]],
  ["report_versions", ["id"]],
  ["blob_refs", ["workspace_id", "owner_kind", "owner_id", "sha256"]],
  ["ai_changes", ["id"]],
  ["share_links", ["id"]],
  ["report_grants", ["report_id", "user_id"]],
  ["google_credentials", ["user_id"]],
  ["google_pending_credentials", ["user_id"]],
  ["sheet_bindings", ["id"]],
  ["live_connections", ["id"]],
  ["live_bindings", ["report_id", "data_source_id"]],
  ["live_query_cache", ["report_id", "data_source_id", "binding_revision", "sql_hash"]],
  ["saved_source_links", ["report_id", "data_source_id"]],
];

const BATCH = 50;

export type RowCounts = Record<string, number>;

const isPostgres = (db: Kysely<any>) => db.getExecutor().adapter instanceof PostgresAdapter;

/** A migration that adds a table adds it to `TABLES` too, or backups leave it out. A test checks they agree. */
export const TABLE_NAMES = TABLES.map(([name]) => name);

export async function countRows(db: Kysely<any>, extraTables: readonly TableSpec[] = []): Promise<RowCounts> {
  const all = [...TABLES, ...extraTables];
  const counts: RowCounts = {};
  for (const [table] of all) {
    const row = await db.selectFrom(table).select((eb) => eb.fn.countAll().as("n")).executeTakeFirstOrThrow();
    counts[table] = Number(row.n);
  }
  return counts;
}

/** Postgres answers dates, booleans and JSON where SQLite stores ISO strings, 0/1 and text; Postgres parses those back itself. */
function toSqlite(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) out[key] = value.toISOString();
    else if (typeof value === "boolean") out[key] = value ? 1 : 0;
    else out[key] = value !== null && typeof value === "object" && !ArrayBuffer.isView(value) ? JSON.stringify(value) : value;
  }
  return out;
}

/**
 * Replaces everything in `target` with `source`'s rows and returns the counts, after checking `target` holds exactly
 * them. Run it inside a transaction on `target`, so a failure leaves it as it was.
 */
export async function copyAllRows(source: Kysely<any>, target: Kysely<any>, extraTables: readonly TableSpec[] = []): Promise<RowCounts> {
  const all = [...TABLES, ...extraTables];
  const convert = isPostgres(target) ? (row: Record<string, unknown>) => row : toSqlite;
  for (const [table] of [...all].reverse()) await target.deleteFrom(table).execute();
  for (const [table, key] of all) {
    for (let offset = 0; ; offset += BATCH) {
      const query = key.reduce((q, column) => q.orderBy(column), source.selectFrom(table).selectAll());
      const rows = await query.limit(BATCH).offset(offset).execute();
      if (rows.length > 0) await target.insertInto(table).values(rows.map(convert)).execute();
      if (rows.length < BATCH) break;
    }
  }
  const expected = await countRows(source, extraTables);
  const copied = await countRows(target, extraTables);
  const wrong = all.map(([table]) => table).filter((table) => expected[table] !== copied[table]);
  if (wrong.length > 0) {
    throw new Error(`Copied the wrong number of rows into ${wrong.map((t) => `${t} (${copied[t]} of ${expected[t]})`).join(", ")}.`);
  }
  return copied;
}
