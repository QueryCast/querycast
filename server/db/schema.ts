/**
 * So every query runs on SQLite and Postgres: ids are text, timestamps ISO-8601 strings, booleans 0/1 integers, and
 * nothing queries inside the report JSON. See docs/internals/04_server.md.
 */

import type { Kysely } from "kysely";

export const DEFAULT_WORKSPACE_ID = "00000000-0000-7000-8000-000000000000";

export interface WorkspacesTable {
  id: string;
  name: string;
  created_at: string;
}

export interface ReportsTable {
  id: string;
  workspace_id: string;
  name: string;
  /** Of a saved source: who alone may use it until `shared`. `null`: everyone in the workspace. Nothing reads a report's. */
  owner: string | null;
  rev: number;
  /** `null` for the implicit user and rows from before migration 007. */
  updated_by?: string | null;
  created_at: string;
  updated_at: string;
  json: string;
  /** Set by the operator: links and grants stop opening it, and only its workspace's members still can. */
  taken_down_at?: string | null;
  /** `data`: a saved source, which is a document with one data source and nothing on its page. Absent: `report`. */
  kind?: ReportKind;
  /** 1: its owner lets the whole workspace use this saved source. */
  shared?: number;
}

export type ReportKind = "report" | "data";

/**
 * Where a report's data source keeps its data and connection: in the saved source `saved_id`, under the same data source
 * id. Without a row the report keeps them itself. See docs/internals/03_data-sources.md.
 */
export interface SavedSourceLinksTable {
  report_id: string;
  data_source_id: string;
  /** `null` once that saved source is deleted. */
  saved_id: string | null;
  /** Who brought it into the report: the owner's own reports keep an unshared source. `null` for the implicit user. */
  linked_by: string | null;
  created_at: string;
  updated_at: string;
  /** When a save last took the source out of the report. */
  removed_at: string | null;
}

export interface ReportFilesTable {
  workspace_id: string;
  report_id: string;
  file_id: string;
  name: string;
  type: string;
  size: number;
  sha256: string;
  created_at: string;
  created_by?: string | null;
}

export type BlobKind = "snapshot" | "image" | "file";

export interface BlobsTable {
  workspace_id: string;
  sha256: string;
  size: number;
  kind: BlobKind;
  created_at: string;
}

export interface ReportVersionsTable {
  id: string;
  workspace_id: string;
  report_id: string;
  rev: number;
  /** `edit`: at most one per 10 minutes while editing; `close`: when the editor closes; `restore`: an older version restored. */
  kind: "edit" | "close" | "restore";
  created_at: string;
  json: string;
  /** Who saved this content: the report's `updated_by` when it was copied. `null` for the implicit user and older rows. */
  updated_by?: string | null;
}

/**
 * Bytes a report may read: it was given them (`holdBlobs`). Report JSON can name any hash, so it never decides this.
 * Not a reference: it goes with the blob when gc collects it.
 */
export interface ReportBlobsTable {
  workspace_id: string;
  report_id: string;
  sha256: string;
}

/**
 * Client upload reservations (`upload:<ws>:<sha>`, counted by `storageUsed`), server-side in-flight stages
 * (`stage:<uuid>`, protecting writers without inflating guard baselines), and short-lived deletion locks
 * (`deleting:<ws>:<sha>`, keeping blob-store deletes out of DB transactions without racing concurrent uploads).
 */
export interface PendingUploadsTable {
  id: string;
  workspace_id: string;
  sha256: string;
  size: number;
  created_at: string;
}

/**
 * gc deletes only blobs with no row here and no `report_files` row. Owner ids are not foreign keys: a report's refs and
 * its versions' are deleted with it in code.
 */
export interface BlobRefsTable {
  workspace_id: string;
  owner_kind: "report" | "version" | "ai_change";
  owner_id: string;
  sha256: string;
}

/**
 * Better Auth's table, as are `auth_sessions`, `auth_accounts` (how each user signs in), `auth_verifications` and
 * `auth_rate_limits`: only Better Auth writes them. Memberships tie users to workspaces.
 */
export interface UsersTable {
  id: string;
  name: string;
  email: string;
  email_verified: number | boolean;
}

export type MembershipRole = "owner" | "editor";

export interface MembershipsTable {
  workspace_id: string;
  user_id: string;
  role: MembershipRole;
  created_at: string;
}

export type ShareLinkRole = "view" | "edit";

/**
 * Lookups go by `token_hash`. `token` is kept so the owner can copy the link again; it is `null` for links created
 * before it was kept, until they are reset.
 */
export interface ShareLinksTable {
  id: string;
  workspace_id: string;
  report_id: string;
  label: string;
  role: ShareLinkRole;
  token_hash: string;
  token: string | null;
  expires_at: string | null;
  created_by: string | null;
  created_at: string;
  /** 1: other sites may frame the link's embed page. Only ever set on a view link. */
  embed: number;
}

/** Not membership: the grantee can save and upload, but not rename, delete, duplicate in place or manage links. */
export interface ReportGrantsTable {
  report_id: string;
  user_id: string;
  /** Revoking or resetting this link removes the grant. */
  link_id: string;
  created_at: string;
}

export type GoogleCredentialStatus = "active" | "broken";

/**
 * `user_id` is `server` for the one connection a `none` server shares, so no foreign key to `users`. Only
 * `server/google/credentials.ts` reads `ciphertext`.
 */
export interface GoogleCredentialsTable {
  user_id: string;
  /** Part of the ciphertext's associated data. */
  google_sub: string;
  google_email: string;
  ciphertext: string;
  /** Bumped on every stored token or scope expansion; failure updates apply only to the revision they used. */
  revision: number;
  status: GoogleCredentialStatus;
  /** Sorted, space-separated. */
  scopes: string;
  connected_at: string;
  last_used_at: string | null;
}

/** A different Google account waiting for the owner to confirm it replaces theirs. Its associated data marks it pending. */
export interface GooglePendingCredentialsTable {
  user_id: string;
  google_sub: string;
  google_email: string;
  ciphertext: string;
  scopes: string;
  created_at: string;
}

export type SheetBindingStatus = "active" | "broken";

/** A refresh trusts nothing in the report JSON. `snapshot_hash` is the data snapshot; the JSON's reference is advisory. */
export interface SheetBindingsTable {
  id: string;
  workspace_id: string;
  report_id: string;
  data_source_id: string;
  credential_user_id: string;
  /** Who added the sheet. `null` for the implicit user and older rows. */
  bound_by: string | null;
  file_id: string;
  /** The tab's sheet id (never its title) and zero-based, end-exclusive grid indices; `null` = to the edge of the tab. */
  sheet_id: number;
  start_row_index: number | null;
  end_row_index: number | null;
  start_column_index: number | null;
  end_column_index: number | null;
  /** Bumped whenever the file, range or credential changes: a refresh publishes only onto the revision it read. */
  revision: number;
  /** `null` = manual only. */
  freshness_seconds: number | null;
  snapshot_hash: string | null;
  row_count: number | null;
  /** The snapshot's "as of" time: the last successful read, changed or not. */
  last_checked_at: string | null;
  lock_token: string | null;
  lock_until: string | null;
  refresh_requested_at: string | null;
  backoff_until: string | null;
  status: SheetBindingStatus;
  broken_reason: string | null;
  failure_count: number;
  last_failure_at: string | null;
  created_at: string;
  updated_at: string;
  /** When a save last took the source out of the report. */
  removed_at: string | null;
}

/** A server someone connected with their own login. Its address, user and password are sealed in `secret`. */
export interface LiveConnectionsTable {
  id: string;
  connector: string;
  /** The user id, or `server` with `none`: like Google credentials, a connection belongs to a person. */
  owner: string;
  secret: string;
  created_at: string;
  updated_at: string;
}

/** The authoritative table a live source reads, whichever connector it uses. Freshness `0` = live, no cache. */
export interface LiveBindingsTable {
  report_id: string;
  data_source_id: string;
  connector: string;
  /** `null` for a connector that runs on its owner's Google account. */
  connection_id: string | null;
  /** With a connection, its owner, kept here for the edit-access checks. */
  credential_owner: string;
  /** JSON only its connector reads: the table, and settings such as a byte cap. */
  target: string;
  freshness_seconds: number;
  revision: number;
  last_synced_at: string | null;
  last_error_reason: string | null;
  last_error_at: string | null;
  created_at: string;
  updated_at: string;
  /** When a save last took the source out of the report. */
  removed_at: string | null;
}

export interface LiveQueryCacheTable {
  report_id: string;
  data_source_id: string;
  binding_revision: number;
  sql_hash: string;
  result_json: string;
  bytes_processed: number | null;
  created_at: string;
  expires_at: string;
}

/**
 * Better Auth's table, as are the other `oauth_*` ones: an AI tool a person let in. Only `last_used_at` is ours.
 * Without a row here a tool's token opens nothing.
 */
export interface OauthConsentsTable {
  id: string;
  client_id: string;
  user_id: string;
  /** A `Date` on Postgres. */
  created_at: string | Date;
  last_used_at: string | null;
}

export interface OauthClientsTable {
  client_id: string;
  name: string | null;
}

export interface OauthTokensTable {
  client_id: string;
  user_id: string;
}

/** For tools that take a key rather than signing in. `owner`: the user id, or `server` with `none`. */
export interface AiTokensTable {
  id: string;
  owner: string;
  name: string;
  token_hash: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
}

/**
 * What an AI tool changed in a report. `applied` rows let an editor undo it; the one `proposed` row each person may have
 * per report waits for them to apply it.
 */
export interface AiChangesTable {
  id: string;
  workspace_id: string;
  report_id: string;
  owner: string;
  tool: string;
  /** Of what was asked for, so a tool that retries after losing the answer changes nothing twice. */
  request_hash: string;
  status: "applied" | "proposed";
  summary: string;
  rev_before: number;
  rev_after: number | null;
  /** `null`: the tool made the report. */
  before_json: string | null;
  after_json: string;
  /** JSON, source id to saved source id: saved data a proposal adds, which the report gets only once it is applied. */
  sources: string | null;
  created_at: string;
}

export interface GcScheduleTable {
  id: number;
  next_run: string;
}

export interface Schema {
  workspaces: WorkspacesTable;
  reports: ReportsTable;
  report_files: ReportFilesTable;
  blobs: BlobsTable;
  report_versions: ReportVersionsTable;
  blob_refs: BlobRefsTable;
  report_blobs: ReportBlobsTable;
  pending_uploads: PendingUploadsTable;
  users: UsersTable;
  memberships: MembershipsTable;
  share_links: ShareLinksTable;
  report_grants: ReportGrantsTable;
  google_credentials: GoogleCredentialsTable;
  google_pending_credentials: GooglePendingCredentialsTable;
  sheet_bindings: SheetBindingsTable;
  live_connections: LiveConnectionsTable;
  live_bindings: LiveBindingsTable;
  live_query_cache: LiveQueryCacheTable;
  saved_source_links: SavedSourceLinksTable;
  oauth_consents: OauthConsentsTable;
  oauth_clients: OauthClientsTable;
  oauth_refresh_tokens: OauthTokensTable;
  oauth_access_tokens: OauthTokensTable;
  ai_tokens: AiTokensTable;
  ai_changes: AiChangesTable;
  gc_schedule: GcScheduleTable;
  suspensions: SuspensionsTable;
}

/** Not a foreign key, so suspending never touches Better Auth's `users`. */
export interface SuspensionsTable {
  user_id: string;
  created_at: string;
}

export type Db = Kysely<Schema>;
