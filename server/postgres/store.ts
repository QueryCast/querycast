import { randomBytes, randomInt } from "node:crypto";
import type { ExpressionBuilder } from "kysely";
import { DEFAULT_BIGQUERY_FRESHNESS_SECONDS } from "../../src/data/bigquery";
import { postgresConnectionLabel, validatePostgresConnection, type PostgresConnectionInput } from "../../src/data/postgres";
import type { Db, PostgresBindingsTable, Schema } from "../db/schema";
import type { Cipher } from "../google/credentials";
import type { LiveCacheTables } from "../live/cache";

export const POSTGRES_CACHE: LiveCacheTables = { cache: "postgres_query_cache", bindings: "postgres_bindings" };

/** Bound to the owner and the row, so a sealed secret copied onto another row or owner doesn't open. */
const connectionAad = (owner: string, id: string) => `querycast-postgres:${owner.length}:${owner}:${id}`;

export type StoredPostgresConnection = {
  id: string;
  owner: string;
  connection: PostgresConnectionInput;
  /** Changes whenever the details do, so a pool keyed by it never outlives them. */
  poolKey: string;
  createdAt: string;
};

/** What the owner's browser sees: never the password. */
export type PostgresConnectionView = {
  id: string;
  label: string;
  host: string;
  port: number;
  database: string;
  user: string;
  sslmode: PostgresConnectionInput["sslmode"];
};

export function connectionViewOf(stored: StoredPostgresConnection): PostgresConnectionView {
  const { host, port, database, user, sslmode } = stored.connection;
  return { id: stored.id, label: postgresConnectionLabel(stored.connection), host, port, database, user, sslmode };
}

function open(cipher: Cipher, row: { id: string; owner: string; secret: string; created_at: string; updated_at: string }): StoredPostgresConnection | null {
  try {
    const parsed = validatePostgresConnection(JSON.parse(cipher.decrypt(row.secret, connectionAad(row.owner, row.id))) as Record<string, unknown>);
    if (!parsed.ok) return null;
    return { id: row.id, owner: row.owner, connection: parsed.connection, poolKey: `${row.id}:${row.updated_at}`, createdAt: row.created_at };
  } catch {
    return null;
  }
}

export async function listPostgresConnections(db: Db, cipher: Cipher, owner: string): Promise<StoredPostgresConnection[]> {
  const rows = await db.selectFrom("postgres_connections").selectAll().where("owner", "=", owner).orderBy("created_at").execute();
  return rows.map((row) => open(cipher, row)).filter((c): c is StoredPostgresConnection => c !== null);
}

/** Null when it doesn't exist, or can't be opened with this server's key. */
export async function getPostgresConnection(db: Db, cipher: Cipher, id: string): Promise<StoredPostgresConnection | null> {
  const row = await db.selectFrom("postgres_connections").selectAll().where("id", "=", id).executeTakeFirst();
  return row ? open(cipher, row) : null;
}

export async function createPostgresConnection(
  db: Db,
  cipher: Cipher,
  owner: string,
  connection: PostgresConnectionInput,
  now: Date,
): Promise<StoredPostgresConnection> {
  const id = randomBytes(12).toString("base64url");
  const at = now.toISOString();
  await db
    .insertInto("postgres_connections")
    .values({ id, owner, secret: cipher.encrypt(JSON.stringify(connection), connectionAad(owner, id)), created_at: at, updated_at: at })
    .execute();
  return { id, owner, connection, poolKey: `${id}:${at}`, createdAt: at };
}

/** Every binding on it starts a new revision, so rows cached from the old details stop being served. */
export async function updatePostgresConnection(
  db: Db,
  cipher: Cipher,
  existing: StoredPostgresConnection,
  connection: PostgresConnectionInput,
  now: Date,
): Promise<StoredPostgresConnection> {
  const at = now.toISOString();
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("postgres_connections")
      .set({ secret: cipher.encrypt(JSON.stringify(connection), connectionAad(existing.owner, existing.id)), updated_at: at })
      .where("id", "=", existing.id)
      .execute();
    await trx
      .updateTable("postgres_bindings")
      .set((eb) => ({ revision: nextRevision(eb), last_error_reason: null, last_error_at: null, updated_at: at }))
      .where("connection_id", "=", existing.id)
      .execute();
  });
  return { ...existing, connection, poolKey: `${existing.id}:${at}` };
}

/** Its bindings and their cached results go with it, through foreign keys. */
export async function deletePostgresConnection(db: Db, id: string): Promise<void> {
  await db.deleteFrom("postgres_connections").where("id", "=", id).execute();
}

/** Someone leaving a workspace leaves their bindings there; someone deleting their account takes their connections. */
export async function deletePostgresSourcesOf(trx: Db, owner: string, opts: { workspaceId?: string } = {}): Promise<void> {
  if (opts.workspaceId === undefined) {
    await trx.deleteFrom("postgres_connections").where("owner", "=", owner).execute();
    return;
  }
  await trx
    .deleteFrom("postgres_bindings")
    .where("credential_owner", "=", owner)
    .where("report_id", "in", trx.selectFrom("reports").select("id").where("workspace_id", "=", opts.workspaceId))
    .execute();
}

const nextRevision = (eb: ExpressionBuilder<Schema, "postgres_bindings">) => eb("revision", "+", 1);

export type PostgresBinding = {
  reportId: string;
  dataSourceId: string;
  connectionId: string;
  credentialOwner: string;
  schema: string;
  table: string;
  freshnessSeconds: number;
  revision: number;
  lastSyncedAt: string | null;
  lastErrorReason: string | null;
  lastErrorAt: string | null;
};

function bindingOf(row: PostgresBindingsTable): PostgresBinding {
  return {
    reportId: row.report_id,
    dataSourceId: row.data_source_id,
    connectionId: row.connection_id,
    credentialOwner: row.credential_owner,
    schema: row.schema_name,
    table: row.table_name,
    freshnessSeconds: Number(row.freshness_seconds),
    revision: Number(row.revision),
    lastSyncedAt: row.last_synced_at,
    lastErrorReason: row.last_error_reason,
    lastErrorAt: row.last_error_at,
  };
}

export async function getPostgresBinding(db: Db, reportId: string, dataSourceId: string): Promise<PostgresBinding | null> {
  const row = await db
    .selectFrom("postgres_bindings")
    .selectAll()
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .executeTakeFirst();
  return row ? bindingOf(row) : null;
}

export async function listPostgresBindings(db: Db, reportId: string): Promise<PostgresBinding[]> {
  const rows = await db.selectFrom("postgres_bindings").selectAll().where("report_id", "=", reportId).orderBy("created_at").execute();
  return rows.map(bindingOf);
}

export type UpsertPostgresBindingInput = {
  reportId: string;
  dataSourceId: string;
  connectionId: string;
  credentialOwner: string;
  schema: string;
  table: string;
  freshnessSeconds?: number;
};

export async function upsertPostgresBinding(db: Db, input: UpsertPostgresBindingInput, now: Date): Promise<PostgresBinding> {
  const at = now.toISOString();
  const existing = await getPostgresBinding(db, input.reportId, input.dataSourceId);
  if (existing) {
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("postgres_bindings")
        .set((eb) => ({
          connection_id: input.connectionId,
          credential_owner: input.credentialOwner,
          schema_name: input.schema,
          table_name: input.table,
          ...(input.freshnessSeconds !== undefined && { freshness_seconds: input.freshnessSeconds }),
          revision: nextRevision(eb),
          last_synced_at: at,
          last_error_reason: null,
          last_error_at: null,
          updated_at: at,
        }))
        .where("report_id", "=", input.reportId)
        .where("data_source_id", "=", input.dataSourceId)
        .execute();
      await trx
        .deleteFrom("postgres_query_cache")
        .where("report_id", "=", input.reportId)
        .where("data_source_id", "=", input.dataSourceId)
        .execute();
    });
  } else {
    await db
      .insertInto("postgres_bindings")
      .values({
        report_id: input.reportId,
        data_source_id: input.dataSourceId,
        connection_id: input.connectionId,
        credential_owner: input.credentialOwner,
        schema_name: input.schema,
        table_name: input.table,
        freshness_seconds: input.freshnessSeconds ?? DEFAULT_BIGQUERY_FRESHNESS_SECONDS,
        // Random, so a statement still running for a deleted binding of the same source can't cache rows a re-created
        // binding would read as its own.
        revision: randomInt(1, 2 ** 30),
        last_synced_at: at,
        last_error_reason: null,
        last_error_at: null,
        created_at: at,
        updated_at: at,
      })
      .execute();
  }
  return (await getPostgresBinding(db, input.reportId, input.dataSourceId))!;
}

export async function setPostgresBindingFreshness(
  db: Db,
  reportId: string,
  dataSourceId: string,
  freshnessSeconds: number,
  now: Date,
): Promise<PostgresBinding | null> {
  await db
    .updateTable("postgres_bindings")
    .set({ freshness_seconds: freshnessSeconds, updated_at: now.toISOString() })
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .execute();
  return getPostgresBinding(db, reportId, dataSourceId);
}

/** "Refresh now": cached rows stop counting, and later statements read the table afresh. */
export async function refreshPostgresBindingRevision(db: Db, reportId: string, dataSourceId: string, now: Date): Promise<PostgresBinding | null> {
  const at = now.toISOString();
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("postgres_bindings")
      .set((eb) => ({ revision: nextRevision(eb), last_synced_at: at, last_error_reason: null, last_error_at: null, updated_at: at }))
      .where("report_id", "=", reportId)
      .where("data_source_id", "=", dataSourceId)
      .execute();
    await trx.deleteFrom("postgres_query_cache").where("report_id", "=", reportId).where("data_source_id", "=", dataSourceId).execute();
  });
  return getPostgresBinding(db, reportId, dataSourceId);
}

export async function recordPostgresBindingError(db: Db, reportId: string, dataSourceId: string, reason: string, now: Date): Promise<void> {
  const at = now.toISOString();
  await db
    .updateTable("postgres_bindings")
    .set({ last_error_reason: reason, last_error_at: at, updated_at: at })
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .execute();
}

export async function clearPostgresBindingError(db: Db, reportId: string, dataSourceId: string, now: Date): Promise<void> {
  await db
    .updateTable("postgres_bindings")
    .set({ last_error_reason: null, last_error_at: null, updated_at: now.toISOString() })
    .where("report_id", "=", reportId)
    .where("data_source_id", "=", dataSourceId)
    .where("last_error_reason", "in", ["no_access", "not_found", "not_editor"])
    .execute();
}

export async function deletePostgresBinding(db: Db, reportId: string, dataSourceId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom("postgres_query_cache").where("report_id", "=", reportId).where("data_source_id", "=", dataSourceId).execute();
    await trx.deleteFrom("postgres_bindings").where("report_id", "=", reportId).where("data_source_id", "=", dataSourceId).execute();
  });
}
