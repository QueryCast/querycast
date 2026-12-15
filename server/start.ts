
import { authSecretFor } from "./accounts";
import { createAuth } from "./auth";
import { createApp, type AppEnv } from "./app";
import { createBlobStore } from "./blobs/selectBlobStore";
import { openDatabase, selectDatabase } from "./db";
import type { Db } from "./db/schema";
import type { ExtensionsFactory } from "./extensions";
import { pruneExpiredLiveCaches } from "./live/cache";
import { join } from "node:path";
import { UNPACKED_PER_SNAPSHOT } from "../src/data/sourceProfile";
import { createSnapshotEngine } from "./duckdb/engine";
import { collectGarbage } from "./jobs/gc";
import type { Logger } from "./log";
import type { AssetSource } from "./routes/assets";
import { createAesGcmCipher, loadCredentialsKey } from "./google/credentials";
import { createGoogleApi } from "./google/google";
import type { SheetFetch } from "./google/publicSheet";
import type { GoogleConnectDeps } from "./routes/google";
import type { PostgresDeps } from "./routes/postgres";
import { createPostgresPools } from "./postgres/client";
import { serverRefreshConfigured, type Settings } from "./settings";

export type RunningServer = {
  url: string;
  port: number;
  db: Db;
  stop(): Promise<void>;
};

/** `googleConnect`, `postgres` and `sheetFetch` are for tests. `extensions` is how the hosted service adds its own layer; self-hosting sets neither. */
export type StartOverrides = { googleConnect?: GoogleConnectDeps; postgres?: PostgresDeps; sheetFetch?: SheetFetch; extensions?: ExtensionsFactory };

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
  log.info(`PostgreSQL sources: on (private network addresses ${settings.postgresPrivateNetworks === "allow" ? "allowed" : "refused"})`);
  return { cipher: createAesGcmCipher(key), pools: createPostgresPools({ privateNetworks: settings.postgresPrivateNetworks }) };
}

const BIGQUERY_CACHE_PRUNE_MS = 60 * 60_000;
/**
 * Bun's default of 10 s counts a handler still working. A BigQuery cache miss can wait 8 s for a slot and then 10 s in
 * `jobs.query`, so 10 s would reset it mid-request while its job keeps running.
 */
export const SERVER_IDLE_TIMEOUT_SECONDS = 60;

export async function startServer(settings: Settings, log: Logger, assets: AssetSource | null, overrides: StartOverrides = {}): Promise<RunningServer> {
  const googleConnect = overrides.googleConnect ?? googleConnectFrom(settings, log);
  const postgres = overrides.postgres ?? postgresFrom(settings, log);
  const { store: blobs, description: blobStoreDescription } = createBlobStore(settings);
  const target = selectDatabase(settings);
  const database = await openDatabase(target);
  log.info(target.kind === "sqlite" ? `Database: SQLite at ${target.path}` : "Database: Postgres");
  if (!assets) log.warn("The app has not been built here (no dist/index.html): only the API is served. Run `bun run build`.");

  log.info(blobStoreDescription);
  // Also the first call to the store: a bucket that is unreachable or refuses the key stops startup here.
  try { await collectGarbage(database.db, blobs); }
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
    extensions = overrides.extensions ? await overrides.extensions({ db: database.db, settings, log }) : undefined;
  } catch (err) {
    await database.close();
    throw err;
  }
  const snapshots = createSnapshotEngine({ dir: join(settings.dataDir, "query-cache"), memoryMb: settings.queryMemoryMb, diskMb: settings.queryCacheMb, log });
  const app = createApp({ db: database.db, settings, log, assets, auth, blobs, googleConnect, postgres, snapshots, sheetFetch: overrides.sheetFetch, ...(extensions && { extensions }) });
  let server;
  try {
    // Bun refuses request bodies over 128 MB by default, which is too little for an uploaded file.
    const maxRequestBodySize = Math.max(128, Math.ceil(settings.maxSnapshotMb * UNPACKED_PER_SNAPSHOT) + 1) * 1024 * 1024;
    server = Bun.serve({ hostname: settings.host, port: settings.port, fetch: (request, bunServer) => app.fetch(request, { clientAddress: bunServer.requestIP(request)?.address } satisfies AppEnv), maxRequestBodySize, idleTimeout: SERVER_IDLE_TIMEOUT_SECONDS });
  } catch (err) {
    await database.close();
    throw err;
  }
  // Expired BigQuery results are also pruned as each binding writes; this catches bindings nobody queries any more.
  const cachePruner = setInterval(() => {
    void pruneExpiredLiveCaches(database.db, new Date()).catch((err: unknown) =>
      log.warn(`BigQuery cache prune failed: ${err instanceof Error ? err.message : String(err)}`),
    );
  }, BIGQUERY_CACHE_PRUNE_MS);
  const host = settings.host.includes(":") ? `[${settings.host}]` : settings.host;
  const url = `http://${host}:${server.port}`;
  log.info(`QueryCast listening on ${url}`);
  return {
    url,
    port: server.port ?? settings.port,
    db: database.db,
    async stop() {
      clearInterval(cachePruner);
      await server.stop(true);
      await postgres?.pools.close();
      await snapshots.close();
      await database.close();
    },
  };
}
