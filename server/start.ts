
import { authSecretFor } from "./accounts";
import { createAuth } from "./auth";
import { createApp, refresherFor, type AppEnv } from "./app";
import { createBlobStore } from "./blobs/selectBlobStore";
import { openDatabase, selectDatabase } from "./db";
import type { Db } from "./db/schema";
import type { ExtensionsFactory } from "./extensions";
import { join } from "node:path";
import { UNPACKED_PER_SNAPSHOT } from "../src/data/sourceProfile";
import { createSnapshotEngine } from "./duckdb/engine";
import { createImporter } from "./duckdb/importer";
import { collectIfDue } from "./jobs/gc";
import { saveExistingSources } from "./sources/saved";
import type { Logger } from "./log";
import type { AssetSource } from "./routes/assets";
import { createAesGcmCipher, loadCredentialsKey } from "./google/credentials";
import { createGoogleApi } from "./google/google";
import type { SheetFetch } from "./google/publicSheet";
import { createAccessTokenCache } from "./google/tokenCache";
import type { GoogleConnectDeps } from "./routes/google";
import type { ClickHouseDeps } from "./clickhouse/connector";
import { createClickHouseServers } from "./clickhouse/client";
import { createMysqlPools } from "./mysql/client";
import type { MysqlDeps } from "./mysql/connector";
import type { MotherduckDeps } from "./motherduck/connector";
import { createMotherduckPools } from "./motherduck/client";
import type { PostgresDeps } from "./postgres/connector";
import { createPostgresPools } from "./postgres/client";
import { serverRefreshConfigured, type Settings } from "./settings";

export type RunningServer = {
  url: string;
  port: number;
  db: Db;
  stop(): Promise<void>;
};

/** `googleConnect`, `postgres`, `mysql`, `motherduck`, `sheetFetch` and `shutdownGraceMs` are for tests. `extensions` is how the hosted service adds its own layer; self-hosting sets neither. */
export type StartOverrides = {
  googleConnect?: GoogleConnectDeps;
  postgres?: PostgresDeps;
  mysql?: MysqlDeps;
  motherduck?: MotherduckDeps;
  sheetFetch?: SheetFetch;
  extensions?: ExtensionsFactory;
  shutdownGraceMs?: number;
};

/** How long shutdown waits for in-flight requests and background refreshes before force-closing. */
export const SHUTDOWN_GRACE_MS = 10_000;

async function withTimeout(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve();
    }, ms);
  });
  await Promise.race([promise, timeout]);
  clearTimeout(timer);
  return timedOut;
}

/** A key that is set but unusable stops startup, rather than quietly turning the feature off. */
export function googleConnectFrom(settings: Settings, log: Logger): GoogleConnectDeps | undefined {
  const key = loadCredentialsKey(settings);
  if (!serverRefreshConfigured(settings) || !key) return undefined;
  log.info("Google connection on the server: on");
  return { api: createGoogleApi({ clientId: settings.googleClientId!, clientSecret: settings.googleClientSecret! }), cipher: createAesGcmCipher(key) };
}

/** PostgreSQL sources need only the credentials key, which seals their stored connections. */
export function postgresFrom(settings: Settings, log: Logger): PostgresDeps | undefined {
  const key = loadCredentialsKey(settings);
  if (!key) return undefined;
  log.info(`PostgreSQL sources: on (private network addresses ${settings.privateNetworks === "allow" ? "allowed" : "refused"})`);
  return { cipher: createAesGcmCipher(key), pools: createPostgresPools({ privateNetworks: settings.privateNetworks }) };
}

/** As PostgreSQL sources, ClickHouse ones need only the credentials key. */
export function clickhouseFrom(settings: Settings, log: Logger): ClickHouseDeps | undefined {
  const key = loadCredentialsKey(settings);
  if (!key) return undefined;
  log.info(`ClickHouse sources: on (private network addresses ${settings.privateNetworks === "allow" ? "allowed" : "refused"})`);
  return { cipher: createAesGcmCipher(key), servers: createClickHouseServers({ privateNetworks: settings.privateNetworks }) };
}

/** As for PostgreSQL. */
export function mysqlFrom(settings: Settings, log: Logger): MysqlDeps | undefined {
  const key = loadCredentialsKey(settings);
  if (!key) return undefined;
  log.info(`MySQL sources: on (private network addresses ${settings.privateNetworks === "allow" ? "allowed" : "refused"})`);
  return { cipher: createAesGcmCipher(key), pools: createMysqlPools({ privateNetworks: settings.privateNetworks }) };
}

/** As `postgresFrom`. */
export function motherduckFrom(settings: Settings, log: Logger): MotherduckDeps | undefined {
  const key = loadCredentialsKey(settings);
  if (!key) return undefined;
  log.info("MotherDuck sources: on");
  return { cipher: createAesGcmCipher(key), pools: createMotherduckPools({ privateNetworks: settings.privateNetworks }) };
}

/**
 * Bun's default of 10 s counts a handler still working. A BigQuery cache miss can wait 8 s for a slot and then 10 s in
 * `jobs.query`, so 10 s would reset it mid-request while its job keeps running.
 */
export const SERVER_IDLE_TIMEOUT_SECONDS = 60;

export async function startServer(settings: Settings, log: Logger, assets: AssetSource | null, overrides: StartOverrides = {}): Promise<RunningServer> {
  const rawGoogle = overrides.googleConnect ?? googleConnectFrom(settings, log);
  const googleConnect = rawGoogle ? { ...rawGoogle, tokenCache: rawGoogle.tokenCache ?? createAccessTokenCache() } : undefined;
  const postgres = overrides.postgres ?? postgresFrom(settings, log);
  const clickhouse = clickhouseFrom(settings, log);
  const mysql = overrides.mysql ?? mysqlFrom(settings, log);
  const motherduck = overrides.motherduck ?? motherduckFrom(settings, log);
  const { store: blobs, description: blobStoreDescription } = createBlobStore(settings);
  const target = selectDatabase(settings);
  const database = await openDatabase(target);
  log.info(target.kind === "sqlite" ? `Database: SQLite at ${target.path}` : "Database: Postgres");
  if (!assets) log.warn("The app has not been built here (no dist/index.html): only the API is served. Run `bun run build`.");

  log.info(blobStoreDescription);
  // Also the first call to the store: a bucket that is unreachable or refuses the key stops startup here.
  try { await blobs.check(); }
  catch (err) { await database.close(); throw err; }
  let auth;
  try {
    auth = settings.auth === "accounts" ? createAuth(database.db, settings, authSecretFor(settings)) : undefined;
    if (auth && settings.passwordSignIn && !(await database.db.selectFrom("users").select("id").limit(1).executeTakeFirst())) {
      log.info("No accounts yet. Add the first with `querycast user add <email>`: it prints a link where its owner sets a password.");
    }
  } catch (err) {
    await database.close();
    throw err;
  }
  let extensions;
  try {
    extensions = overrides.extensions ? await overrides.extensions({ db: database.db, settings, log, migrate: "latest", purpose: "serve" }) : undefined;
  } catch (err) {
    await database.close();
    throw err;
  }
  const snapshots = createSnapshotEngine({ dir: join(settings.dataDir, "query-cache"), memoryMb: settings.queryMemoryMb, diskMb: settings.queryCacheMb, log });
  const importer = createImporter(snapshots);
  const refresher = refresherFor({ db: database.db, settings, blobs, log, googleConnect, importer, sheetFetch: overrides.sheetFetch, ...(extensions && { extensions }) });
  const liveCacheWrites = new Set<Promise<unknown>>();
  const app = createApp({ db: database.db, settings, log, assets, auth, blobs, googleConnect, postgres, clickhouse, mysql, motherduck, snapshots, importer, refresher, liveCacheWrites, sheetFetch: overrides.sheetFetch, ...(extensions && { extensions }) });
  const warmed = Promise.withResolvers<void>();
  let server;
  try {
    // Bun refuses request bodies over 128 MB by default, which is too little for an uploaded file.
    const maxRequestBodySize = Math.max(128, Math.ceil(settings.maxSnapshotMb * UNPACKED_PER_SNAPSHOT) + 1) * 1024 * 1024;
    server = Bun.serve({ hostname: settings.host, port: settings.port, fetch: async (request, bunServer) => {
      const env = { clientAddress: bunServer.requestIP(request)?.address } satisfies AppEnv;
      await warmed.promise;
      return app.fetch(request, env);
    }, maxRequestBodySize, idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS });
  } catch (err) {
    await database.close();
    throw err;
  }
  // Health checks wait too, so a deploy pays for this and no one's first report does. It empties the cache folder, which
  // a server already running on this port may be using, so it comes after taking the port.
  await snapshots.warm().catch((err: unknown) => log.warn(`The query engine could not start: ${err instanceof Error ? err.message : String(err)}`));
  warmed.resolve();
  const gcController = new AbortController();
  const runGc = () => collectIfDue(database.db, blobs, Date.now(), gcController.signal).catch((err: unknown) => log.warn(`Garbage collection failed: ${String(err)}`));
  let gc = runGc();
  const saving = saveExistingSources(database.db, log, gcController.signal).catch((err: unknown) => log.warn(`Saving existing data sources failed: ${String(err)}`));
  const timer = setInterval(() => { gc = gc.then(runGc); }, 60 * 60_000);
  const host = settings.host.includes(":") ? `[${settings.host}]` : settings.host;
  const url = `http://${host}:${server.port}`;
  log.info(`QueryCast listening on ${url}`);
  const graceMs = overrides.shutdownGraceMs ?? SHUTDOWN_GRACE_MS;
  let stopping: Promise<void> | null = null;
  return {
    url,
    port: server.port ?? settings.port,
    db: database.db,
    stop() {
      stopping ??= (async () => {
        clearInterval(timer);
        gcController.abort();
        const deadline = Date.now() + graceMs;
        if (await withTimeout(server.stop(false), graceMs)) {
          await server.stop(true);
        }
        const remaining = Math.max(0, deadline - Date.now());
        if (refresher) await withTimeout(refresher.idle(), remaining);
        if (liveCacheWrites.size > 0) await withTimeout(Promise.allSettled([...liveCacheWrites]), Math.max(0, deadline - Date.now()));
        await Promise.allSettled([postgres?.pools.close(), clickhouse?.servers.close(), mysql?.pools.close(), motherduck?.pools.close(), snapshots.close(), gc, saving]);
        await database.close();
      })();
      return stopping;
    },
  };
}
