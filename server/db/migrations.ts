/**
 * Migrations are code, not files, so they travel inside the compiled binary. Names sort in the order they run. Use
 * Kysely's schema builder so one migration serves SQLite and Postgres; where a column type differs, branch on dialect.
 */

import { PostgresAdapter, PostgresDialect, sql, type ColumnDefinitionBuilder, type Kysely } from "kysely";
import { Migrator, type Migration, type MigrationProvider } from "kysely/migration";
import { referencesOf, writeRefs } from "../blobs/refs";
import { DEFAULT_WORKSPACE_ID } from "./schema";

const binaryColumn = (db: Kysely<any>) => (db.getExecutor().adapter instanceof PostgresAdapter ? "bytea" : "blob");

const migrations: Record<string, Migration> = {
  "001_library": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("workspaces")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("name", "text", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .execute();

      await db.schema
        .createTable("reports")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id"))
        .addColumn("name", "text", (col) => col.notNull())
        .addColumn("owner", "text")
        .addColumn("rev", "integer", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("updated_at", "text", (col) => col.notNull())
        .addColumn("json", "text", (col) => col.notNull())
        .execute();
      await db.schema.createIndex("reports_by_workspace").on("reports").columns(["workspace_id", "updated_at"]).execute();

      await db.schema
        .createTable("report_files")
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id"))
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("file_id", "text", (col) => col.notNull())
        .addColumn("name", "text", (col) => col.notNull())
        .addColumn("type", "text", (col) => col.notNull())
        .addColumn("size", "integer", (col) => col.notNull())
        .addColumn("data", binaryColumn(db), (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("report_files_pk", ["report_id", "file_id"])
        .execute();

      await db
        .insertInto("workspaces")
        .values({ id: DEFAULT_WORKSPACE_ID, name: "Default", created_at: new Date().toISOString() })
        .execute();
    },
  },
  /** `report_files.data` held unreleased test data only, so it is dropped with its rows rather than copied to disk. */
  "002_blobs": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("blobs")
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id"))
        .addColumn("sha256", "text", (col) => col.notNull())
        .addColumn("size", "bigint", (col) => col.notNull())
        .addColumn("kind", "text", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("blobs_pk", ["workspace_id", "sha256"])
        .execute();

      await db.schema.dropTable("report_files").execute();
      await db.schema
        .createTable("report_files")
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id"))
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("file_id", "text", (col) => col.notNull())
        .addColumn("name", "text", (col) => col.notNull())
        .addColumn("type", "text", (col) => col.notNull())
        .addColumn("size", "bigint", (col) => col.notNull())
        .addColumn("sha256", "text", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("report_files_pk", ["report_id", "file_id"])
        .addForeignKeyConstraint("report_files_blob", ["workspace_id", "sha256"], "blobs", ["workspace_id", "sha256"])
        .execute();
    },
  },

  "003_report_versions": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("report_versions")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id"))
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("rev", "integer", (col) => col.notNull())
        .addColumn("kind", "text", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("json", "text", (col) => col.notNull())
        .execute();
      await db.schema.createIndex("report_versions_by_report").on("report_versions").columns(["report_id", "created_at"]).execute();
    },
  },

  /** Backfilled once from report JSON, so an upgrade does not make every snapshot look unreferenced to gc. */
  "004_blob_refs": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("blob_refs")
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id"))
        .addColumn("owner_kind", "text", (col) => col.notNull())
        .addColumn("owner_id", "text", (col) => col.notNull())
        .addColumn("sha256", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("blob_refs_pk", ["workspace_id", "owner_kind", "owner_id", "sha256"])
        .execute();
      await db.schema.createIndex("blob_refs_by_blob").on("blob_refs").columns(["workspace_id", "sha256"]).execute();

      const files = await db.selectFrom("report_files").select(["workspace_id", "report_id", "file_id", "sha256"]).execute();
      const shaOf = (reportId: string, fileId: string) => files.find((f) => f.report_id === reportId && f.file_id === fileId)?.sha256;
      const refs = new Map<string, { workspace_id: string; owner_kind: string; owner_id: string; sha256: string }>();
      const add = (workspace_id: string, owner_kind: string, owner_id: string, reportId: string, json: string) => {
        const { hashes, fileIds } = referencesOf(json);
        const shas = [...hashes, ...fileIds.map((id) => shaOf(reportId, id)).filter((s): s is string => Boolean(s))];
        for (const sha256 of shas) refs.set(`${workspace_id}/${owner_kind}/${owner_id}/${sha256}`, { workspace_id, owner_kind, owner_id, sha256 });
      };
      for (const r of await db.selectFrom("reports").select(["workspace_id", "id", "json"]).execute()) add(r.workspace_id, "report", r.id, r.id, r.json);
      for (const v of await db.selectFrom("report_versions").select(["workspace_id", "id", "report_id", "json"]).execute()) add(v.workspace_id, "version", v.id, v.report_id, v.json);
      const rows = [...refs.values()];
      for (let i = 0; i < rows.length; i += 200) await db.insertInto("blob_refs").values(rows.slice(i, i + 200)).execute();
    },
  },

  /**
   * `users` and the `auth_*` tables are Better Auth's (`server/auth.ts`), in its own column types: timestamps and
   * booleans differ by dialect. A test checks Better Auth finds nothing missing.
   */
  "005_users_memberships": {
    async up(db: Kysely<any>) {
      const postgres = db.getExecutor().adapter instanceof PostgresAdapter;
      const time = postgres ? "timestamptz" : "date";
      // defaultTo() with a string writes a quoted literal; the column default must be the CURRENT_TIMESTAMP keyword.
      const now = (col: ColumnDefinitionBuilder) => (postgres ? col.defaultTo(sql`CURRENT_TIMESTAMP`) : col);
      await db.schema
        .createTable("users")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("name", "text", (col) => col.notNull())
        .addColumn("email", "text", (col) => col.notNull().unique())
        .addColumn("email_verified", postgres ? "boolean" : "integer", (col) => col.notNull())
        .addColumn("image", "text")
        .addColumn("created_at", time, (col) => now(col).notNull())
        .addColumn("updated_at", time, (col) => now(col).notNull())
        .execute();
      await db.schema
        .createTable("auth_sessions")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("expires_at", time, (col) => col.notNull())
        .addColumn("token", "text", (col) => col.notNull().unique())
        .addColumn("created_at", time, (col) => now(col).notNull())
        .addColumn("updated_at", time, (col) => col.notNull())
        .addColumn("ip_address", "text")
        .addColumn("user_agent", "text")
        .addColumn("user_id", "text", (col) => col.notNull().references("users.id").onDelete("cascade"))
        .execute();
      await db.schema.createIndex("auth_sessions_user_id_idx").on("auth_sessions").column("user_id").execute();
      await db.schema
        .createTable("auth_accounts")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("account_id", "text", (col) => col.notNull())
        .addColumn("provider_id", "text", (col) => col.notNull())
        .addColumn("user_id", "text", (col) => col.notNull().references("users.id").onDelete("cascade"))
        .addColumn("access_token", "text")
        .addColumn("refresh_token", "text")
        .addColumn("id_token", "text")
        .addColumn("access_token_expires_at", time)
        .addColumn("refresh_token_expires_at", time)
        .addColumn("scope", "text")
        .addColumn("password", "text")
        .addColumn("created_at", time, (col) => now(col).notNull())
        .addColumn("updated_at", time, (col) => col.notNull())
        .execute();
      await db.schema.createIndex("auth_accounts_user_id_idx").on("auth_accounts").column("user_id").execute();
      await db.schema
        .createTable("auth_verifications")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("identifier", "text", (col) => col.notNull())
        .addColumn("value", "text", (col) => col.notNull())
        .addColumn("expires_at", time, (col) => col.notNull())
        .addColumn("created_at", time, (col) => now(col).notNull())
        .addColumn("updated_at", time, (col) => now(col).notNull())
        .execute();
      await db.schema.createIndex("auth_verifications_identifier_idx").on("auth_verifications").column("identifier").execute();
      await db.schema
        .createTable("auth_rate_limits")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("key", "text", (col) => col.notNull().unique())
        .addColumn("count", "integer", (col) => col.notNull())
        .addColumn("last_request", "bigint", (col) => col.notNull())
        .execute();

      await db.schema
        .createTable("memberships")
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id").onDelete("cascade"))
        .addColumn("user_id", "text", (col) => col.notNull().references("users.id").onDelete("cascade"))
        .addColumn("role", "text", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("memberships_pk", ["workspace_id", "user_id"])
        .execute();
      await db.schema.createIndex("memberships_by_user").on("memberships").column("user_id").execute();
    },
  },

  "006_share_links": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("share_links")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id"))
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("label", "text", (col) => col.notNull())
        .addColumn("role", "text", (col) => col.notNull())
        .addColumn("token_hash", "text", (col) => col.notNull())
        .addColumn("expires_at", "text")
        .addColumn("created_by", "text")
        .addColumn("created_at", "text", (col) => col.notNull())
        .execute();
      await db.schema.createIndex("share_links_by_token_hash").on("share_links").column("token_hash").unique().execute();
      await db.schema.createIndex("share_links_by_report").on("share_links").columns(["report_id", "created_at"]).execute();
    },
  },

  /** Resetting a link deletes its grants in code; the foreign keys cover the rest. */
  "007_report_grants": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("report_grants")
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("user_id", "text", (col) => col.notNull().references("users.id").onDelete("cascade"))
        .addColumn("link_id", "text", (col) => col.notNull().references("share_links.id").onDelete("cascade"))
        .addColumn("created_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("report_grants_pk", ["report_id", "user_id"])
        .execute();
      await db.schema.createIndex("report_grants_by_user").on("report_grants").column("user_id").execute();
      await db.schema.createIndex("report_grants_by_link").on("report_grants").column("link_id").execute();
      await db.schema.alterTable("reports").addColumn("updated_by", "text").execute();
      await db.schema.alterTable("report_files").addColumn("created_by", "text").execute();
    },
  },

  /** Stored so the owner can copy a link from any browser. Lookups still go by `token_hash`. */
  "008_share_link_tokens": {
    async up(db: Kysely<any>) {
      await db.schema.alterTable("share_links").addColumn("token", "text").execute();
    },
  },

  /** No foreign key to `users`: `server` owns the shared connection. Deleting an account deletes its row in code. */
  "009_google_credentials": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("google_credentials")
        .addColumn("user_id", "text", (col) => col.primaryKey())
        .addColumn("google_sub", "text", (col) => col.notNull())
        .addColumn("google_email", "text", (col) => col.notNull())
        .addColumn("ciphertext", "text", (col) => col.notNull())
        .addColumn("revision", "integer", (col) => col.notNull())
        .addColumn("status", "text", (col) => col.notNull())
        .addColumn("connected_at", "text", (col) => col.notNull())
        .addColumn("last_used_at", "text")
        .execute();
    },
  },

  "010_sheet_bindings": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("sheet_bindings")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id"))
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("data_source_id", "text", (col) => col.notNull())
        .addColumn("credential_user_id", "text", (col) => col.notNull())
        .addColumn("file_id", "text", (col) => col.notNull())
        .addColumn("sheet_id", "integer", (col) => col.notNull())
        .addColumn("start_row_index", "integer")
        .addColumn("end_row_index", "integer")
        .addColumn("start_column_index", "integer")
        .addColumn("end_column_index", "integer")
        .addColumn("revision", "integer", (col) => col.notNull())
        .addColumn("freshness_seconds", "integer")
        .addColumn("snapshot_hash", "text")
        .addColumn("row_count", "integer")
        .addColumn("last_checked_at", "text")
        .addColumn("lock_token", "text")
        .addColumn("lock_until", "text")
        .addColumn("refresh_requested_at", "text")
        .addColumn("backoff_until", "text")
        .addColumn("status", "text", (col) => col.notNull())
        .addColumn("broken_reason", "text")
        .addColumn("failure_count", "integer", (col) => col.notNull().defaultTo(0))
        .addColumn("last_failure_at", "text")
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("updated_at", "text", (col) => col.notNull())
        .addUniqueConstraint("sheet_bindings_source", ["report_id", "data_source_id"])
        .execute();
      await db.schema.createIndex("sheet_bindings_by_snapshot").on("sheet_bindings").columns(["workspace_id", "snapshot_hash"]).execute();
      await db.schema.createIndex("sheet_bindings_by_credential").on("sheet_bindings").column("credential_user_id").execute();
    },
  },

  "011_google_pending_credentials": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("google_pending_credentials")
        .addColumn("user_id", "text", (col) => col.primaryKey())
        .addColumn("google_sub", "text", (col) => col.notNull())
        .addColumn("google_email", "text", (col) => col.notNull())
        .addColumn("ciphertext", "text", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .execute();
    },
  },

  /** Existing rows came from the Sheets-only flow, so they are backfilled with `drive.file` and `openid`. */
  "012_google_credential_scopes": {
    async up(db: Kysely<any>) {
      const backfill = "https://www.googleapis.com/auth/drive.file openid";
      await db.schema
        .alterTable("google_credentials")
        .addColumn("scopes", "text", (col) => col.notNull().defaultTo(backfill))
        .execute();
      await db.schema
        .alterTable("google_pending_credentials")
        .addColumn("scopes", "text", (col) => col.notNull().defaultTo(backfill))
        .execute();
    },
  },

  "013_bigquery_bindings_and_cache": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("bigquery_bindings")
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("data_source_id", "text", (col) => col.notNull())
        .addColumn("credential_owner", "text", (col) => col.notNull())
        .addColumn("project_id", "text", (col) => col.notNull())
        .addColumn("dataset_id", "text", (col) => col.notNull())
        .addColumn("table_id", "text", (col) => col.notNull())
        .addColumn("billing_project_id", "text")
        .addColumn("location", "text")
        .addColumn("max_bytes_billed", "bigint", (col) => col.defaultTo(10_737_418_240))
        .addColumn("freshness_seconds", "integer", (col) => col.notNull().defaultTo(900))
        .addColumn("revision", "integer", (col) => col.notNull().defaultTo(1))
        .addColumn("last_synced_at", "text")
        .addColumn("last_error_reason", "text")
        .addColumn("last_error_at", "text")
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("updated_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("bigquery_bindings_pk", ["report_id", "data_source_id"])
        .execute();
      await db.schema.createIndex("bigquery_bindings_by_credential").on("bigquery_bindings").column("credential_owner").execute();

      await db.schema
        .createTable("bigquery_query_cache")
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("data_source_id", "text", (col) => col.notNull())
        .addColumn("binding_revision", "integer", (col) => col.notNull())
        .addColumn("sql_hash", "text", (col) => col.notNull())
        .addColumn("result_json", "text", (col) => col.notNull())
        .addColumn("bytes_processed", "bigint")
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("expires_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("bigquery_query_cache_pk", ["report_id", "data_source_id", "binding_revision", "sql_hash"])
        .addForeignKeyConstraint(
          "bigquery_query_cache_binding",
          ["report_id", "data_source_id"],
          "bigquery_bindings",
          ["report_id", "data_source_id"],
          (cb) => cb.onDelete("cascade"),
        )
        .execute();
      await db.schema.createIndex("bigquery_query_cache_by_expires").on("bigquery_query_cache").column("expires_at").execute();
    },
  },
  "014_suspensions_and_takedowns": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("suspensions")
        .addColumn("user_id", "text", (col) => col.primaryKey())
        .addColumn("created_at", "text", (col) => col.notNull())
        .execute();
      await db.schema.alterTable("reports").addColumn("taken_down_at", "text").execute();
    },
  },
  "015_report_version_authors": {
    async up(db: Kysely<any>) {
      await db.schema.alterTable("report_versions").addColumn("updated_by", "text").execute();
    },
  },
  "016_postgres_sources": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("postgres_connections")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("owner", "text", (col) => col.notNull())
        .addColumn("secret", "text", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("updated_at", "text", (col) => col.notNull())
        .execute();
      await db.schema.createIndex("postgres_connections_by_owner").on("postgres_connections").column("owner").execute();

      await db.schema
        .createTable("postgres_bindings")
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("data_source_id", "text", (col) => col.notNull())
        .addColumn("connection_id", "text", (col) => col.notNull().references("postgres_connections.id").onDelete("cascade"))
        .addColumn("credential_owner", "text", (col) => col.notNull())
        .addColumn("schema_name", "text", (col) => col.notNull())
        .addColumn("table_name", "text", (col) => col.notNull())
        .addColumn("freshness_seconds", "integer", (col) => col.notNull().defaultTo(900))
        .addColumn("revision", "integer", (col) => col.notNull().defaultTo(1))
        .addColumn("last_synced_at", "text")
        .addColumn("last_error_reason", "text")
        .addColumn("last_error_at", "text")
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("updated_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("postgres_bindings_pk", ["report_id", "data_source_id"])
        .execute();
      await db.schema.createIndex("postgres_bindings_by_connection").on("postgres_bindings").column("connection_id").execute();
      await db.schema.createIndex("postgres_bindings_by_credential").on("postgres_bindings").column("credential_owner").execute();

      await db.schema
        .createTable("postgres_query_cache")
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("data_source_id", "text", (col) => col.notNull())
        .addColumn("binding_revision", "integer", (col) => col.notNull())
        .addColumn("sql_hash", "text", (col) => col.notNull())
        .addColumn("result_json", "text", (col) => col.notNull())
        .addColumn("bytes_processed", "bigint")
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("expires_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("postgres_query_cache_pk", ["report_id", "data_source_id", "binding_revision", "sql_hash"])
        .addForeignKeyConstraint(
          "postgres_query_cache_binding",
          ["report_id", "data_source_id"],
          "postgres_bindings",
          ["report_id", "data_source_id"],
          (cb) => cb.onDelete("cascade"),
        )
        .execute();
      await db.schema.createIndex("postgres_query_cache_by_expires").on("postgres_query_cache").column("expires_at").execute();
    },
  },

  /** Backfilled from what each report and its versions reference, the only record of it so far. */
  "017_report_blobs": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("report_blobs")
        .addColumn("workspace_id", "text", (col) => col.notNull())
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("sha256", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("report_blobs_pk", ["report_id", "sha256"])
        .addForeignKeyConstraint("report_blobs_blob", ["workspace_id", "sha256"], "blobs", ["workspace_id", "sha256"], (cb) => cb.onDelete("cascade"))
        .execute();
      await db.schema.createIndex("report_blobs_by_blob").on("report_blobs").columns(["workspace_id", "sha256"]).execute();

      const known = (eb: any, table: string, column: string) =>
        eb.exists(eb.selectFrom("blobs").select("blobs.sha256").whereRef("blobs.workspace_id", "=", `${table}.workspace_id`).whereRef("blobs.sha256", "=", `${table}.${column}`));
      const reports = db
        .selectFrom("blob_refs")
        .innerJoin("reports", "reports.id", "blob_refs.owner_id")
        .select(["blob_refs.workspace_id", "reports.id as report_id", "blob_refs.sha256"])
        .where("blob_refs.owner_kind", "=", "report")
        .where((eb) => known(eb, "blob_refs", "sha256"));
      const versions = db
        .selectFrom("blob_refs")
        .innerJoin("report_versions", "report_versions.id", "blob_refs.owner_id")
        .select(["blob_refs.workspace_id", "report_versions.report_id", "blob_refs.sha256"])
        .where("blob_refs.owner_kind", "=", "version")
        .where((eb) => known(eb, "blob_refs", "sha256"));
      const files = db.selectFrom("report_files").select(["workspace_id", "report_id", "sha256"]);
      const sheets = db
        .selectFrom("sheet_bindings")
        .select(["workspace_id", "report_id", "snapshot_hash as sha256"])
        .where("snapshot_hash", "is not", null)
        .where((eb) => known(eb, "sheet_bindings", "snapshot_hash"));
      await db
        .insertInto("report_blobs")
        .columns(["workspace_id", "report_id", "sha256"])
        .expression(reports.union(versions).union(files).union(sheets))
        .execute();
    },
  },

  "018_storage_counts": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("pending_uploads")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id").onDelete("cascade"))
        .addColumn("sha256", "text", (col) => col.notNull())
        .addColumn("size", "bigint", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .execute();
      await db.schema.createIndex("pending_uploads_by_blob").on("pending_uploads").columns(["workspace_id", "sha256"]).execute();

      // Remove stale uploaded copies (preserving any file_id an image widget uses) and advisory report refs for
      // already-bound sheets so each sheet counts once.
      const bound = await db
        .selectFrom("sheet_bindings")
        .select(["workspace_id", "report_id", "data_source_id"])
        .where("snapshot_hash", "is not", null)
        .execute();
      const reportIds = [...new Set(bound.map((row: { report_id: string }) => row.report_id))];
      const reports = reportIds.length > 0 ? await db.selectFrom("reports").select(["id", "workspace_id", "json"]).where("id", "in", reportIds).execute() : [];
      const imageIdsByReport = new Map<string, Set<string>>(reports.map((report: { id: string; json: string }) => [report.id, new Set(referencesOf(report.json).imageFileIds)]));
      for (const row of bound) {
        if (imageIdsByReport.get(row.report_id)?.has(row.data_source_id)) continue;
        await db
          .deleteFrom("report_files")
          .where("workspace_id", "=", row.workspace_id)
          .where("report_id", "=", row.report_id)
          .where("file_id", "=", row.data_source_id)
          .execute();
      }
      for (const report of reports) {
        await writeRefs(db, report.workspace_id, report.id, { kind: "report", id: report.id }, report.json, new Map());
      }
    },
  },
  "019_gc_schedule": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("gc_schedule")
        .addColumn("id", "integer", (col) => col.primaryKey())
        .addColumn("next_run", "text", (col) => col.notNull())
        .execute();
    },
  },
  "020_share_link_embed": {
    async up(db: Kysely<any>) {
      await db.schema.alterTable("share_links").addColumn("embed", "integer", (col) => col.notNull().defaultTo(0)).execute();
    },
  },
  /** One set of tables for every live connector. Cached results are left behind: they are only a cache. */
  "021_live_connectors": {
    async up(db: Kysely<any>) {
      await db.schema
        .createTable("live_connections")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("connector", "text", (col) => col.notNull())
        .addColumn("owner", "text", (col) => col.notNull())
        .addColumn("secret", "text", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("updated_at", "text", (col) => col.notNull())
        .execute();
      await db.schema.createIndex("live_connections_by_owner").on("live_connections").columns(["owner", "connector"]).execute();

      await db.schema
        .createTable("live_bindings")
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("data_source_id", "text", (col) => col.notNull())
        .addColumn("connector", "text", (col) => col.notNull())
        .addColumn("connection_id", "text", (col) => col.references("live_connections.id").onDelete("cascade"))
        .addColumn("credential_owner", "text", (col) => col.notNull())
        .addColumn("target", "text", (col) => col.notNull())
        .addColumn("freshness_seconds", "integer", (col) => col.notNull())
        .addColumn("revision", "integer", (col) => col.notNull())
        .addColumn("last_synced_at", "text")
        .addColumn("last_error_reason", "text")
        .addColumn("last_error_at", "text")
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("updated_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("live_bindings_pk", ["report_id", "data_source_id"])
        .execute();
      await db.schema.createIndex("live_bindings_by_connection").on("live_bindings").column("connection_id").execute();
      await db.schema.createIndex("live_bindings_by_credential").on("live_bindings").column("credential_owner").execute();

      await db.schema
        .createTable("live_query_cache")
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("data_source_id", "text", (col) => col.notNull())
        .addColumn("binding_revision", "integer", (col) => col.notNull())
        .addColumn("sql_hash", "text", (col) => col.notNull())
        .addColumn("result_json", "text", (col) => col.notNull())
        .addColumn("bytes_processed", "bigint")
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("expires_at", "text", (col) => col.notNull())
        .addPrimaryKeyConstraint("live_query_cache_pk", ["report_id", "data_source_id", "binding_revision", "sql_hash"])
        .addForeignKeyConstraint("live_query_cache_binding", ["report_id", "data_source_id"], "live_bindings", ["report_id", "data_source_id"], (cb) =>
          cb.onDelete("cascade"),
        )
        .execute();
      await db.schema.createIndex("live_query_cache_by_expires").on("live_query_cache").column("expires_at").execute();

      const connections = await db.selectFrom("postgres_connections").selectAll().execute();
      for (const row of connections) await db.insertInto("live_connections").values({ ...row, connector: "postgres" }).execute();

      const shared = (row: any) => ({
        report_id: row.report_id,
        data_source_id: row.data_source_id,
        credential_owner: row.credential_owner,
        freshness_seconds: row.freshness_seconds,
        revision: row.revision,
        last_synced_at: row.last_synced_at,
        last_error_reason: row.last_error_reason,
        last_error_at: row.last_error_at,
        created_at: row.created_at,
        updated_at: row.updated_at,
      });
      const bigquery = await db.selectFrom("bigquery_bindings").selectAll().execute();
      const postgres = await db.selectFrom("postgres_bindings").selectAll().execute();
      const bindings = [
        ...bigquery.map((row) => ({
          ...shared(row),
          connector: "bigquery",
          connection_id: null,
          target: JSON.stringify({
            projectId: row.project_id,
            datasetId: row.dataset_id,
            tableId: row.table_id,
            billingProjectId: row.billing_project_id,
            location: row.location,
            // Postgres answers a bigint as text.
            maxBytesBilled: row.max_bytes_billed === null ? null : Number(row.max_bytes_billed),
          }),
        })),
        ...postgres.map((row) => ({
          ...shared(row),
          connector: "postgres",
          connection_id: row.connection_id,
          target: JSON.stringify({ schema: row.schema_name, table: row.table_name }),
        })),
      ];
      for (const row of bindings) {
        await db
          .insertInto("live_bindings")
          .values(row)
          .onConflict((oc) => oc.columns(["report_id", "data_source_id"]).doNothing())
          .execute();
      }

      for (const table of ["bigquery_query_cache", "postgres_query_cache", "bigquery_bindings", "postgres_bindings", "postgres_connections"]) {
        await db.schema.dropTable(table).execute();
      }
    },
  },
  /**
   * AI tools: the OAuth tables are Better Auth's, as `users` is, in the types it expects. `ai_tokens` and `ai_changes`
   * are ours, as is `oauth_consents.last_used_at`.
   */
  "022_ai_connections": {
    async up(db: Kysely<any>) {
      const postgres = db.getExecutor().adapter instanceof PostgresAdapter;
      const time = postgres ? "timestamptz" : "date";
      const flag = postgres ? "boolean" : "integer";
      const list = postgres ? "jsonb" : "text";
      const index = (table: string, column: string) => db.schema.createIndex(`${table}_${column}_idx`).on(table).column(column).execute();

      await db.schema
        .createTable("oauth_signing_keys")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("public_key", "text", (col) => col.notNull())
        .addColumn("private_key", "text", (col) => col.notNull())
        .addColumn("created_at", time, (col) => col.notNull())
        .addColumn("expires_at", time)
        .addColumn("alg", "text")
        .addColumn("crv", "text")
        .execute();
      await db.schema
        .createTable("oauth_clients")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("client_id", "text", (col) => col.notNull().unique())
        .addColumn("client_secret", "text")
        .addColumn("client_discovery_id", "text")
        .addColumn("disabled", flag)
        .addColumn("skip_consent", flag)
        .addColumn("enable_end_session", flag)
        .addColumn("subject_type", "text")
        .addColumn("scopes", list)
        .addColumn("client_credentials_scopes", list)
        .addColumn("user_id", "text", (col) => col.references("users.id").onDelete("cascade"))
        .addColumn("created_at", time)
        .addColumn("updated_at", time)
        .addColumn("name", "text")
        .addColumn("uri", "text")
        .addColumn("icon", "text")
        .addColumn("contacts", list)
        .addColumn("tos", "text")
        .addColumn("policy", "text")
        .addColumn("software_id", "text")
        .addColumn("software_version", "text")
        .addColumn("software_statement", "text")
        .addColumn("redirect_uris", list, (col) => col.notNull())
        .addColumn("post_logout_redirect_uris", list)
        .addColumn("backchannel_logout_uri", "text")
        .addColumn("backchannel_logout_session_required", flag)
        .addColumn("token_endpoint_auth_method", "text")
        .addColumn("application_type", "text")
        .addColumn("jwks", "text")
        .addColumn("jwks_uri", "text")
        .addColumn("grant_types", list)
        .addColumn("response_types", list)
        .addColumn("require_pkce", flag)
        .addColumn("dpop_bound_access_tokens", flag)
        .addColumn("reference_id", "text")
        .addColumn("metadata", list)
        .execute();
      await index("oauth_clients", "user_id");
      await db.schema
        .createTable("oauth_resources")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("identifier", "text", (col) => col.notNull().unique())
        .addColumn("name", "text", (col) => col.notNull())
        .addColumn("access_token_ttl", "integer")
        .addColumn("refresh_token_ttl", "integer")
        .addColumn("signing_algorithm", "text")
        .addColumn("signing_key_id", "text")
        .addColumn("allowed_scopes", list)
        .addColumn("custom_claims", list)
        .addColumn("dpop_bound_access_tokens_required", flag)
        .addColumn("disabled", flag)
        .addColumn("created_at", time)
        .addColumn("updated_at", time)
        .addColumn("policy_version", "integer")
        .addColumn("metadata", list)
        .execute();
      await db.schema
        .createTable("oauth_client_resources")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("client_id", "text", (col) => col.notNull().references("oauth_clients.client_id").onDelete("cascade"))
        .addColumn("resource_id", "text", (col) => col.notNull().references("oauth_resources.identifier").onDelete("cascade"))
        .addColumn("metadata", list)
        .addColumn("created_at", time)
        .execute();
      await index("oauth_client_resources", "client_id");
      await index("oauth_client_resources", "resource_id");
      await db.schema
        .createIndex("oauth_client_resources_client_id_resource_id_uidx")
        .on("oauth_client_resources")
        .columns(["client_id", "resource_id"])
        .unique()
        .execute();
      await db.schema
        .createTable("oauth_refresh_tokens")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("token", "text", (col) => col.notNull().unique())
        .addColumn("client_id", "text", (col) => col.notNull().references("oauth_clients.client_id").onDelete("cascade"))
        .addColumn("session_id", "text", (col) => col.references("auth_sessions.id").onDelete("set null"))
        .addColumn("user_id", "text", (col) => col.notNull().references("users.id").onDelete("cascade"))
        .addColumn("reference_id", "text")
        .addColumn("authorization_code_id", "text")
        .addColumn("resources", list)
        .addColumn("requested_user_info_claims", list)
        .addColumn("expires_at", time, (col) => col.notNull())
        .addColumn("created_at", time, (col) => col.notNull())
        .addColumn("revoked", time)
        .addColumn("rotated_at", time)
        .addColumn("rotation_replay_response", "text")
        .addColumn("rotation_replay_expires_at", time)
        .addColumn("auth_time", time)
        .addColumn("confirmation", list)
        .addColumn("scopes", list, (col) => col.notNull())
        .execute();
      for (const column of ["client_id", "session_id", "user_id", "authorization_code_id"]) await index("oauth_refresh_tokens", column);
      await db.schema
        .createTable("oauth_access_tokens")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("token", "text", (col) => col.notNull().unique())
        .addColumn("client_id", "text", (col) => col.notNull().references("oauth_clients.client_id").onDelete("cascade"))
        .addColumn("session_id", "text", (col) => col.references("auth_sessions.id").onDelete("set null"))
        .addColumn("user_id", "text", (col) => col.references("users.id").onDelete("cascade"))
        .addColumn("reference_id", "text")
        .addColumn("authorization_code_id", "text")
        .addColumn("resources", list)
        .addColumn("requested_user_info_claims", list)
        .addColumn("refresh_id", "text", (col) => col.references("oauth_refresh_tokens.id").onDelete("cascade"))
        .addColumn("expires_at", time, (col) => col.notNull())
        .addColumn("created_at", time, (col) => col.notNull())
        .addColumn("revoked", time)
        .addColumn("confirmation", list)
        .addColumn("scopes", list, (col) => col.notNull())
        .execute();
      for (const column of ["client_id", "session_id", "user_id", "authorization_code_id", "refresh_id"]) await index("oauth_access_tokens", column);
      await db.schema
        .createTable("oauth_consents")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("client_id", "text", (col) => col.notNull().references("oauth_clients.client_id").onDelete("cascade"))
        .addColumn("user_id", "text", (col) => col.references("users.id").onDelete("cascade"))
        .addColumn("reference_id", "text")
        .addColumn("resources", list)
        .addColumn("requested_user_info_claims", list)
        .addColumn("scopes", list, (col) => col.notNull())
        .addColumn("created_at", time, (col) => col.notNull())
        .addColumn("updated_at", time, (col) => col.notNull())
        .addColumn("last_used_at", "text")
        .execute();
      await index("oauth_consents", "client_id");
      await index("oauth_consents", "user_id");
      await db.schema
        .createTable("oauth_client_assertions")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("expires_at", time, (col) => col.notNull())
        .execute();

      await db.schema
        .createTable("ai_tokens")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("owner", "text", (col) => col.notNull())
        .addColumn("name", "text", (col) => col.notNull())
        .addColumn("token_hash", "text", (col) => col.notNull().unique())
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("expires_at", "text", (col) => col.notNull())
        .addColumn("last_used_at", "text")
        .execute();
      await index("ai_tokens", "owner");

      await db.schema
        .createTable("ai_changes")
        .addColumn("id", "text", (col) => col.primaryKey())
        .addColumn("workspace_id", "text", (col) => col.notNull().references("workspaces.id"))
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("owner", "text", (col) => col.notNull())
        .addColumn("tool", "text", (col) => col.notNull())
        .addColumn("request_hash", "text", (col) => col.notNull())
        .addColumn("status", "text", (col) => col.notNull())
        .addColumn("summary", "text", (col) => col.notNull())
        .addColumn("rev_before", "integer", (col) => col.notNull())
        .addColumn("rev_after", "integer")
        .addColumn("before_json", "text")
        .addColumn("after_json", "text", (col) => col.notNull())
        .addColumn("created_at", "text", (col) => col.notNull())
        .execute();
      await db.schema.createIndex("ai_changes_by_report").on("ai_changes").columns(["report_id", "created_at"]).execute();
      await db.schema.createIndex("ai_changes_by_request").on("ai_changes").columns(["owner", "request_hash"]).execute();

      for (const table of ["sheet_bindings", "live_bindings"]) await db.schema.alterTable(table).addColumn("removed_at", "text").execute();
    },
  },
  "023_saved_sources": {
    async up(db: Kysely<any>) {
      await db.schema.alterTable("reports").addColumn("kind", "text", (col) => col.notNull().defaultTo("report")).execute();
      await db.schema.alterTable("reports").addColumn("shared", "integer", (col) => col.notNull().defaultTo(0)).execute();
      await db.schema
        .createTable("saved_source_links")
        .addColumn("report_id", "text", (col) => col.notNull().references("reports.id").onDelete("cascade"))
        .addColumn("data_source_id", "text", (col) => col.notNull())
        .addColumn("saved_id", "text", (col) => col.references("reports.id").onDelete("set null"))
        .addColumn("linked_by", "text")
        .addColumn("created_at", "text", (col) => col.notNull())
        .addColumn("updated_at", "text", (col) => col.notNull())
        .addColumn("removed_at", "text")
        .addPrimaryKeyConstraint("saved_source_links_pk", ["report_id", "data_source_id"])
        .execute();
      await db.schema.createIndex("saved_source_links_by_saved").on("saved_source_links").column("saved_id").execute();
      await db.schema.alterTable("sheet_bindings").addColumn("bound_by", "text").execute();
      await db.schema.alterTable("ai_changes").addColumn("sources", "text").execute();
    },
  },
};

const provider: MigrationProvider = {
  async getMigrations() {
    return migrations;
  },
};

const MIGRATION_LOCK_KEY = 4_206_712_398;

/**
 * Kysely's own Postgres lock is session-scoped. Through a transaction-mode pooler its unlock can land on another
 * connection, leaving the lock held for whoever gets that connection next. `migrateToLatest` locks instead.
 */
class PostgresAdapterWithoutMigrationLock extends PostgresAdapter {
  override async acquireMigrationLock(): Promise<void> {}
  override async releaseMigrationLock(): Promise<void> {}
}

export class MigrationSafePostgresDialect extends PostgresDialect {
  override createAdapter() {
    return new PostgresAdapterWithoutMigrationLock();
  }
}

/** `upTo` is inclusive; tests use it to start from an older schema. */
export async function migrateToLatest(db: Kysely<any>, upTo?: string): Promise<string[]> {
  if (!(db.getExecutor().adapter instanceof PostgresAdapter)) return runMigrator(db, upTo);
  return db.transaction().execute(async (trx) => {
    // Advisory locks are a function call the query builder can't express. A transaction-mode pooler keeps one
    // transaction on one connection, so this lock holds; taken before Kysely creates its tables, it keeps servers that
    // start together from colliding.
    await sql`select pg_advisory_xact_lock(${sql.lit(MIGRATION_LOCK_KEY)})`.execute(trx);
    return runMigrator(trx, upTo);
  });
}

export async function migrationStatus(db: Kysely<any>): Promise<{ pending: string[]; applied: number }> {
  const migrations = await new Migrator({ db, provider }).getMigrations();
  const pending = migrations.filter((m) => m.executedAt === undefined).map((m) => m.name);
  return { pending, applied: migrations.length - pending.length };
}

async function runMigrator(db: Kysely<any>, upTo?: string): Promise<string[]> {
  const migrator = new Migrator({ db, provider });
  const { error, results } = upTo ? await migrator.migrateTo(upTo) : await migrator.migrateToLatest();
  if (error) throw error instanceof Error ? error : new Error(String(error));
  return (results ?? []).filter((r) => r.status === "Success").map((r) => r.migrationName);
}

/** The last migration the database has. Refuses a database a newer QueryCast upgraded: this build can't read it. */
export async function lastMigration(db: Kysely<any>): Promise<string> {
  const rows = await db.selectFrom("kysely_migration").select("name").orderBy("name").execute();
  const names: string[] = rows.map((row) => row.name);
  const unknown = names.filter((name) => !(name in migrations));
  if (unknown.length > 0) {
    throw new Error(`The database has migrations this version of QueryCast does not know (${unknown.join(", ")}): a newer version upgraded it. Use that version or newer.`);
  }
  const last = names.at(-1);
  if (!last) throw new Error("The database has no migrations applied.");
  return last;
}
