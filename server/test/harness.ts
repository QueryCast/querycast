/** With a `postgres://` `TEST_DATABASE_URL`, each test truncates that database's data tables; otherwise SQLite in memory. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { makeSignature } from "better-auth/crypto";
import { createAuth, type Auth } from "../auth";
import { sql } from "kysely";
import type { Authorise } from "../access";
import { createImporter } from "../duckdb/importer";
import type { SheetFetch } from "../google/publicSheet";
import { createApp, refresherFor, type AppEnv } from "../app";
import type { ClickHouseDeps } from "../clickhouse/connector";
import type { MysqlDeps } from "../mysql/connector";
import type { PostgresDeps } from "../postgres/connector";
import type { SnowflakeDeps } from "../snowflake/connector";
import { createAccessTokenCache } from "../google/tokenCache";
import type { ServerExtensions } from "../extensions";
import type { QueryRequestLimits } from "../live/requestLimit";
import type { Refresher } from "../bindings/refresh";
import { createLocalBlobStore, type LocalBlobStore } from "../blobs/localBlobStore";
import { createSnapshotEngine } from "../duckdb/engine";
import { openDatabase, selectDatabase, type Database } from "../db";
import { DEFAULT_WORKSPACE_ID } from "../db/schema";
import { silentLogger } from "../log";
import type { AssetSource } from "../routes/assets";
import type { Settings } from "../settings";
import type { FakeGoogle } from "./fakeGoogle";
import type { BigQueryApi } from "../bigquery/client";
import type { BigQueryRateLimiter } from "../bigquery/rateLimit";
import { createAesGcmCipher } from "../google/credentials";
import { createLogger } from "../log";
import { createEmptyReport } from "../../src/document/factory";
import type { Report } from "../../src/document/types";
import { createHttpFileRepository, createHttpReportRepository, type FetchLike } from "../../src/persistence/httpRepositories";

export type TestServer = {
  database: Database;
  blobs: LocalBlobStore;
  advanceSeconds(seconds: number): void;
  now(): Date;
  fetch: FetchLike;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  /** As if from this socket address (what Bun's `server.requestIP` gives the app). */
  requestFrom: (address: string, path: string, init?: RequestInit) => Promise<Response>;
  routes: { method: string; path: string }[];
  reports: ReturnType<typeof createHttpReportRepository>;
  files: ReturnType<typeof createHttpFileRepository>;
  waitForRefreshes(): Promise<void>;
  flushLiveCache(): Promise<void>;
  /** With `accounts`: a session for this email, making the user first if needed. Spread it into request headers. */
  signIn(email: string, options?: { verified?: boolean }): Promise<{ cookie: string }>;
  auth: Auth | undefined;
  close(): Promise<void>;
};

export type TestServerOptions = {
  settings?: Partial<
    Pick<
      Settings,
      | "auth"
      | "passwordSignIn"
      | "googleSignIn"
      | "googleClientId"
      | "googleClientSecret"
      | "googleApiKey"
      | "maxSnapshotMb"
      | "maxShareLinksPerReport"
      | "maxRefreshMb"
      | "bigqueryViewLinkPerMin"
      | "bigqueryViewLinkPerHour"
      | "bigqueryBindingPerMin"
      | "bigqueryBindingPerHour"
      | "bigqueryBindingMaxInFlight"
      | "bigqueryViewLinkMaxInFlight"
      | "baseUrl"
      | "clientIpHeader"
      | "microsoftClientId"
      | "microsoftClientSecret"
      | "oidcIssuer"
      | "oidcClientId"
      | "allowedEmails"
      | "allowedDomains"
      | "workspaces"
      | "abuseEmail"
      | "embedOrigins"
    >
  >;
  assets?: AssetSource | null;
  /** For restart tests. */
  database?: Database;
  /** For restart tests. `close()` only removes a folder the harness made itself. */
  blobDir?: string;
  authorise?: Authorise;
  extensions?: ServerExtensions;
  google?: FakeGoogle;
  bigquery?: BigQueryApi;
  bigqueryRateLimiter?: BigQueryRateLimiter;
  /** Default: a random key per fake Google; `null` leaves the feature off. */
  credentialsKey?: Uint8Array | null;
  /** Absent: PostgreSQL sources are off. The caller closes the pools. */
  postgres?: PostgresDeps;
  /** Absent: ClickHouse sources are off. The caller closes the servers. */
  clickhouse?: ClickHouseDeps;
  mysql?: MysqlDeps;
  /** Absent: Snowflake sources are off. */
  snowflake?: SnowflakeDeps;
  /** Answers for Google's public sheet pages. */
  sheetFetch?: SheetFetch;
  logLines?: string[];
  refreshLimits?: { concurrency?: number; maxQueued?: number };
  queryRequestLimits?: Partial<QueryRequestLimits>;
};

export const ORIGIN = "http://querycast.test";
/** The same for every test server, so two sharing a database accept each other's sessions, as servers in production do. */
const TEST_AUTH_SECRET = "querycast-test-secret-0123456789abcdef";

export function testDatabaseUrl(env: Record<string, string | undefined> = process.env): string | null {
  return env.TEST_DATABASE_URL?.trim() || null;
}

async function clearPostgresData(database: Database): Promise<void> {
  const tables = await sql<{ tablename: string }>`
    select tablename from pg_tables
    where schemaname = current_schema()
      and tablename not in ('kysely_migration', 'kysely_migration_lock', 'workspaces')
      and tablename not like '%_migrations'
      and tablename not like '%_migrations_lock'
  `.execute(database.db);
  if (tables.rows.length > 0) {
    const quoted = tables.rows.map((row) => `"${row.tablename.replaceAll('"', '""')}"`).join(", ");
    await sql.raw(`truncate table ${quoted} cascade`).execute(database.db);
  }
  await database.db.deleteFrom("workspaces").where("id", "!=", DEFAULT_WORKSPACE_ID).execute();
  await database.db
    .insertInto("workspaces")
    .values({ id: DEFAULT_WORKSPACE_ID, name: "Default", created_at: new Date().toISOString() })
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();
}

export async function openTestDatabase(url: string | null = testDatabaseUrl()): Promise<Database> {
  if (url) {
    const target = selectDatabase({ databaseUrl: url, dataDir: "." });
    if (target.kind === "postgres") {
      const database = await openDatabase(target);
      try {
        await clearPostgresData(database);
      } catch (err) {
        await database.close().catch(() => {});
        throw err;
      }
      return database;
    }
    return openDatabase(target);
  }
  return openDatabase({ kind: "sqlite", path: ":memory:" });
}

function googleConnectFor(options: TestServerOptions) {
  if (!options.google || options.credentialsKey === null) return undefined;
  return {
    api: options.google.api,
    cipher: createAesGcmCipher(options.credentialsKey ?? sharedKeyFor(options.google)),
    ...(options.bigquery && { bigqueryApi: options.bigquery }),
    ...(options.bigqueryRateLimiter && { bigqueryRateLimiter: options.bigqueryRateLimiter }),
  };
}

/** Per fake Google, so a restarted server on the same database still opens its tokens. */
const keys = new WeakMap<FakeGoogle, Uint8Array>();
function sharedKeyFor(google: FakeGoogle): Uint8Array {
  let key = keys.get(google);
  if (!key) keys.set(google, (key = new Uint8Array(randomBytes(32))));
  return key;
}

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const database = options.database ?? (await openTestDatabase());
  const dir = options.blobDir ?? mkdtempSync(join(tmpdir(), "querycast-blobs-"));
  let nowMs = Date.now();
  const blobs = createLocalBlobStore({ dir, baseUrl: options.settings?.baseUrl ?? null, now: () => nowMs });
  const cacheDir = mkdtempSync(join(tmpdir(), "querycast-queries-"));
  const snapshots = createSnapshotEngine({ dir: cacheDir, memoryMb: 512, diskMb: 512, log: silentLogger });
  const liveCacheWrites = new Set<Promise<unknown>>();
  const flushLiveCache = async () => {
    while (liveCacheWrites.size > 0) {
      await Promise.allSettled([...liveCacheWrites]);
    }
  };
  let app: ReturnType<typeof createApp>;
  let refresher: Refresher | null = null;
  let auth: Auth | undefined;
  try {
    const now = () => new Date(nowMs);
    const rawGoogleConnect = googleConnectFor(options);
    const googleConnect = rawGoogleConnect ? { ...rawGoogleConnect, tokenCache: createAccessTokenCache(now) } : undefined;
    const settings = {
      auth: options.settings?.auth ?? "none",
      googleClientId: options.settings && "googleClientId" in options.settings ? options.settings.googleClientId : (options.google?.clientId ?? null),
      googleApiKey: options.settings && "googleApiKey" in options.settings ? options.settings.googleApiKey : options.google ? "fake-picker-key" : null,
      maxSnapshotMb: options.settings?.maxSnapshotMb ?? 500,
      maxShareLinksPerReport: options.settings?.maxShareLinksPerReport ?? 20,
      maxRefreshMb: options.settings?.maxRefreshMb ?? 50,
      ...(options.settings?.bigqueryViewLinkPerMin !== undefined && { bigqueryViewLinkPerMin: options.settings.bigqueryViewLinkPerMin }),
      ...(options.settings?.bigqueryViewLinkPerHour !== undefined && { bigqueryViewLinkPerHour: options.settings.bigqueryViewLinkPerHour }),
      ...(options.settings?.bigqueryBindingPerMin !== undefined && { bigqueryBindingPerMin: options.settings.bigqueryBindingPerMin }),
      ...(options.settings?.bigqueryBindingPerHour !== undefined && { bigqueryBindingPerHour: options.settings.bigqueryBindingPerHour }),
      ...(options.settings?.bigqueryBindingMaxInFlight !== undefined && { bigqueryBindingMaxInFlight: options.settings.bigqueryBindingMaxInFlight }),
      ...(options.settings?.bigqueryViewLinkMaxInFlight != null && { bigqueryViewLinkMaxInFlight: options.settings.bigqueryViewLinkMaxInFlight }),
      baseUrl: options.settings?.baseUrl ?? (options.settings?.auth === "accounts" ? ORIGIN : null),
      ...(options.settings?.clientIpHeader !== undefined && { clientIpHeader: options.settings.clientIpHeader }),
      googleClientSecret: options.settings?.googleClientSecret ?? null,
      passwordSignIn: options.settings?.passwordSignIn ?? true,
      googleSignIn: options.settings?.googleSignIn ?? false,
      microsoftClientId: options.settings?.microsoftClientId ?? null,
      microsoftClientSecret: options.settings?.microsoftClientSecret ?? null,
      microsoftTenant: "common",
      oidcIssuer: options.settings?.oidcIssuer ?? null,
      oidcClientId: options.settings?.oidcClientId ?? null,
      oidcClientSecret: null,
      allowedEmails: options.settings?.allowedEmails ?? [],
      allowedDomains: options.settings?.allowedDomains ?? [],
      workspaces: options.settings?.workspaces ?? "shared",
      abuseEmail: options.settings?.abuseEmail ?? null,
      embedOrigins: options.settings?.embedOrigins ?? [],
    };
    if (settings.auth === "accounts") auth = createAuth(database.db, { ...settings, googleClientId: settings.googleClientId ?? null }, TEST_AUTH_SECRET);
    const log = options.logLines ? createLogger("debug", (line) => options.logLines!.push(line)) : silentLogger;
    const importer = createImporter(snapshots);
    // A test that forgets to answer for Google fails instead of reaching it.
    const sheetFetch = options.sheetFetch ?? (() => Promise.reject(new Error("no sheetFetch in this test")));
    refresher = refresherFor({
      importer,
      sheetFetch,
      db: database.db,
      settings,
      blobs,
      log,
      googleConnect,
      ...(options.refreshLimits && { refreshLimits: options.refreshLimits }),
      now,
      ...(options.extensions && { extensions: options.extensions }),
    });
    app = createApp({
      db: database.db,
      settings,
      auth,
      blobs,
      log,
      googleConnect,
      ...(options.postgres && { postgres: options.postgres }),
      ...(options.clickhouse && { clickhouse: options.clickhouse }),
      ...(options.mysql && { mysql: options.mysql }),
      ...(options.snowflake && { snowflake: options.snowflake }),
      snapshots,
      importer,
      refresher,
      ...(options.refreshLimits && { refreshLimits: options.refreshLimits }),
      ...(options.queryRequestLimits && { queryRequestLimits: options.queryRequestLimits }),
      liveCacheWrites,
      now,
      assets: options.assets ?? null,
      authorise: options.authorise,
      ...(options.extensions && { extensions: options.extensions }),
    });
  } catch (err) {
    if (!options.database) await database.close();
    if (!options.blobDir) rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  const inProcess: FetchLike = (url, init) => Promise.resolve(app.fetch(new Request(url, init)));
  const from = (address: string, path: string, init?: RequestInit) =>
    Promise.resolve(app.fetch(new Request(`${ORIGIN}${path}`, init), { clientAddress: address } satisfies AppEnv));
  return {
    database,
    blobs,
    now: () => new Date(nowMs),
    advanceSeconds: (seconds) => {
      nowMs += seconds * 1000;
    },
    fetch: inProcess,
    request: (path, init) => inProcess(`${ORIGIN}${path}`, init),
    requestFrom: from,
    routes: app.routes.map(({ method, path }) => ({ method, path })),
    reports: createHttpReportRepository({ baseUrl: ORIGIN, fetch: inProcess }),
    files: createHttpFileRepository({ baseUrl: ORIGIN, fetch: inProcess }),
    waitForRefreshes: () => refresher?.idle() ?? Promise.resolve(),
    flushLiveCache,
    auth,
    async signIn(email, { verified = true } = {}) {
      if (!auth) throw new Error("signIn needs auth: accounts");
      const context = await auth.$context;
      const address = email.toLowerCase();
      const found = await context.internalAdapter.findUserByEmail(address);
      const now = new Date();
      // Unverified users can't be made through Better Auth's hooks, so they go straight to its adapter.
      const user =
        found?.user ??
        (verified
          ? await context.internalAdapter.createUser({ email: address, name: address, emailVerified: true }, { method: "admin" })
          : await context.adapter.create<{ id: string }>({ model: "user", data: { email: address, name: address, emailVerified: false, createdAt: now, updatedAt: now } }));
      const session = await context.internalAdapter.createSession(user.id);
      const token = session!.token;
      return { cookie: `${context.authCookies.sessionToken.name}=${token}.${await makeSignature(token, context.secret)}` };
    },
    async close() {
      await flushLiveCache();
      await snapshots.close();
      rmSync(cacheDir, { recursive: true, force: true });
      await database.close();
      if (!options.blobDir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A binding counts only while its data source is in the report. */
export function sheetReport(name: string, ids: readonly string[] = ["ds1", "ds2"]): Report {
  return {
    ...createEmptyReport(name),
    dataSources: ids.map((id) => ({
      id,
      name: `Sheet ${id}`,
      kind: "sheets" as const,
      fileName: `Sheet ${id}`,
      fields: [{ id: "f_region", name: "region", sourceName: "region", type: "text" as const, role: "dimension" as const }],
      sheet: { id: "1AbcFile", published: false, private: true, gid: "7" },
    })),
  };
}
