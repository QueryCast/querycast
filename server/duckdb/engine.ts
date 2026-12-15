/**
 * Native DuckDB for local sources a view link reads. Each data snapshot becomes one DuckDB file holding its typed table,
 * attached read-only to a single instance, so many reports share one memory limit. The files are a cache: the folder is
 * emptied on first use, and a table is rebuilt from its data snapshot whenever it is missing.
 */
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import type { DuckDBConnection, DuckDBInstance, DuckDBResult } from "@duckdb/node-api";
import { quoteIdent, quoteLiteral } from "../../src/data/tables";
import type { QueryResult } from "../../src/query/result";
import type { Logger } from "../log";
import { nativeDir } from "./nativeDir";
import { plainValue } from "./values";

/** Statements at once, over all reports. DuckDB already spreads each one over its threads. */
const CONNECTIONS = 8;
const MAX_WAITING = 1_000;
const STATEMENT_TIMEOUT_MS = 30_000;
/** Others wait behind a build: storage can stall, and a tiny Parquet file can hold billions of repeated rows. */
const BUILD_TIMEOUT_MS = 120_000;
export const MAX_ROWS = 50_000;
const MB = 1024 * 1024;

export type SnapshotQueryErrorKind = "timeout" | "busy" | "cancelled" | "missing" | "too-large";

export class SnapshotQueryError extends Error {
  constructor(readonly kind: SnapshotQueryErrorKind) {
    super(`Snapshot query: ${kind}`);
    this.name = "SnapshotQueryError";
  }
}

export type SnapshotTable = {
  /** Names the table's content: the same key always holds the same rows and types. */
  key: string;
  /** Writes the data snapshot's bytes to `path`, or answers false when it is not stored. */
  download(path: string, signal: AbortSignal): Promise<boolean>;
  /** The data snapshot's columns the table reads. One it no longer has reads as NULL, as in the browser. */
  columns: string[];
  /** Creates the typed table from the view `rawTable`, which reads the data snapshot. */
  createSql: string;
  rawTable: string;
};

export type RunningQuery = { result: Promise<QueryResult>; cancel(): void };

export type SnapshotEngine = {
  query(table: SnapshotTable, sql: string): RunningQuery;
  close(): Promise<void>;
};

export type SnapshotEngineOptions = { dir: string; memoryMb: number; diskMb: number; log: Logger; buildTimeoutMs?: number };

type Api = typeof import("@duckdb/node-api") & { bindings: typeof import("@duckdb/node-bindings") };
type Attached = { alias: string; path: string; bytes: number; users: number; ready: Promise<void> };
type Waiting = { key: string; start: (connection: DuckDBConnection) => void };
/** `leave` takes a statement that is still waiting out of the queue; set only while it waits. */
type Ticket = { stopped: SnapshotQueryErrorKind | null; leave: (() => void) | null };

async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    controller.abort();
    late.reject(new SnapshotQueryError("timeout"));
  }, ms);
  try {
    return await Promise.race([work(controller.signal), late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs a statement on DuckDB's own threads. `connection.run` would hold one of the few threads Bun shares with file
 * access and password hashing for as long as it takes, so a few slow charts would stall the whole server.
 */
async function execute({ bindings }: Api, connection: DuckDBConnection, sql: string, stopped = () => false): Promise<DuckDBResult> {
  const pending = await connection.start(sql);
  try {
    const startedAt = performance.now();
    for (;;) {
      if (stopped()) connection.interrupt();
      const state = bindings.pending_execute_check_state(pending["pending_result"]);
      if (state === bindings.PendingState.RESULT_READY) return await pending.getResult();
      if (state === bindings.PendingState.ERROR) throw new Error(bindings.pending_error(pending["pending_result"]));
      await Bun.sleep(Math.min(20, 1 + (performance.now() - startedAt) / 20));
    }
  } finally {
    pending.closeSync();
  }
}

export function createSnapshotEngine(options: SnapshotEngineOptions): SnapshotEngine {
  const dir = resolve(options.dir);
  const limits = {
    memory_limit: `${Math.floor(options.memoryMb)}MB`,
    max_temp_directory_size: `${Math.floor(options.diskMb)}MB`,
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "false",
    // DuckDB counts the calling thread, which `execute` never lends it.
    threads: String(availableParallelism() + 1),
    // Without this a few slow statements keep every thread until they finish.
    scheduler_process_partial: "true",
  };
  const tables = new Map<string, Attached>();
  const running = new Map<string, number>();
  const waiting: Waiting[] = [];
  let sequence = 0;
  let builds: Promise<unknown> = Promise.resolve();
  let started: Promise<Engine> | null = null;

  type Engine = { api: Api; instance: DuckDBInstance; admin: DuckDBConnection; idle: DuckDBConnection[] };

  async function start(): Promise<Engine> {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    nativeDir.path = dir;
    const api = { ...(await import("@duckdb/node-api")), bindings: (await import("@duckdb/node-bindings")).default };
    const instance = await api.DuckDBInstance.create(":memory:", {
      ...limits,
      temp_directory: join(dir, "spill"),
    });
    const admin = await instance.connect();
    // The planner builds every statement; this keeps files and the network out of reach should one ever go wrong.
    await admin.run(`SET allowed_directories = [${quoteLiteral(join(dir, "tables"))}]`);
    await admin.run("SET enable_external_access = false");
    await admin.run("SET lock_configuration = true");
    await mkdir(join(dir, "tables"));
    const idle = await Promise.all(Array.from({ length: CONNECTIONS }, () => instance.connect()));
    return { api, instance, admin, idle };
  }

  function engine(): Promise<Engine> {
    started ??= start().catch((error: unknown) => {
      started = null;
      throw error;
    });
    return started;
  }

  /** An instance of its own, closed with the build, so a large one never holds memory afterwards. */
  async function build({ api }: Engine, table: SnapshotTable, path: string): Promise<void> {
    const raw = `${path}.parquet`;
    const partial = `${path}.partial`;
    try {
      const timeoutMs = options.buildTimeoutMs ?? BUILD_TIMEOUT_MS;
      if (!(await within(timeoutMs, (signal) => table.download(raw, signal)))) throw new SnapshotQueryError("missing");
      const instance = await api.DuckDBInstance.create(partial, {
        ...limits,
        temp_directory: `${path}.spill`,
      });
      const connection = await instance.connect();
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        connection.interrupt();
      }, timeoutMs);
      try {
        const source = `read_parquet(${quoteLiteral(raw)})`;
        const stored = new Set((await connection.run(`SELECT * FROM ${source} LIMIT 0`)).columnNames().map((name) => name.toLowerCase()));
        const missing = new Map(table.columns.filter((name) => !stored.has(name.toLowerCase())).map((name) => [name.toLowerCase(), name]));
        const columns = ["*", ...[...missing.values()].map((name) => `NULL::VARCHAR AS ${quoteIdent(name)}`)];
        await connection.run(`CREATE TEMP VIEW ${quoteIdent(table.rawTable)} AS SELECT ${columns.join(", ")} FROM ${source}`);
        await execute(api, connection, table.createSql, () => late);
        await execute(api, connection, "CHECKPOINT", () => late);
      } catch (error) {
        throw late ? new SnapshotQueryError("too-large") : error;
      } finally {
        clearTimeout(timer);
        connection.closeSync();
        instance.closeSync();
      }
      await rename(partial, path);
    } finally {
      await Promise.all([raw, partial, `${partial}.wal`, `${path}.spill`].map((file) => rm(file, { recursive: true, force: true })));
    }
  }

  /** Least recently used first, never one a statement is reading. */
  async function evict({ admin }: Engine): Promise<void> {
    let total = [...tables.values()].reduce((sum, table) => sum + table.bytes, 0);
    for (const [key, table] of tables) {
      if (total <= options.diskMb * MB) return;
      if (table.users > 0 || table.bytes === 0) continue;
      tables.delete(key);
      total -= table.bytes;
      await admin.run(`DETACH ${quoteIdent(table.alias)}`);
      await rm(table.path, { force: true });
    }
  }

  function attach(current: Engine, table: SnapshotTable): Attached {
    const alias = `snapshot_${++sequence}`;
    const path = join(dir, "tables", `${alias}.duckdb`);
    const entry: Attached = { alias, path, bytes: 0, users: 0, ready: Promise.resolve() };
    // One at a time: a build may use the whole memory limit.
    entry.ready = builds.then(async () => {
      const startedAt = performance.now();
      await build(current, table, path);
      await current.admin.run(`ATTACH ${quoteLiteral(path)} AS ${quoteIdent(alias)} (READ_ONLY)`);
      entry.bytes = (await stat(path)).size;
      options.log.debug(`prepared a data snapshot for view links in ${Math.round(performance.now() - startedAt)} ms`);
      await evict(current);
    });
    builds = entry.ready.catch(async (error: unknown) => {
      await rm(path, { force: true }).catch(() => undefined);
      // One that took too long would again: keep refusing it instead of holding up everyone's builds each time.
      if (error instanceof SnapshotQueryError && error.kind === "too-large") return;
      if (tables.get(table.key) === entry) tables.delete(table.key);
    });
    return entry;
  }

  async function withTable<T>(current: Engine, table: SnapshotTable, use: (alias: string) => Promise<T>): Promise<T> {
    const entry = tables.get(table.key) ?? attach(current, table);
    tables.delete(table.key);
    tables.set(table.key, entry);
    entry.users += 1;
    try {
      await entry.ready;
      return await use(entry.alias);
    } finally {
      entry.users -= 1;
    }
  }

  /** The waiting statement whose snapshot has the fewest running goes first, so one busy report can't hold up the rest. */
  function next(current: Engine): void {
    while (waiting.length > 0 && current.idle.length > 0) {
      let pick = 0;
      waiting.forEach((item, i) => {
        if ((running.get(item.key) ?? 0) < (running.get(waiting[pick]!.key) ?? 0)) pick = i;
      });
      const [item] = waiting.splice(pick, 1);
      running.set(item!.key, (running.get(item!.key) ?? 0) + 1);
      item!.start(current.idle.pop()!);
    }
  }

  async function withConnection<T>(current: Engine, key: string, ticket: Ticket, use: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    if (ticket.stopped) throw new SnapshotQueryError(ticket.stopped);
    if (waiting.length >= MAX_WAITING) throw new SnapshotQueryError("busy");
    const connection = await new Promise<DuckDBConnection>((start, reject) => {
      const item = { key, start };
      ticket.leave = () => {
        const at = waiting.indexOf(item);
        if (at === -1) return;
        waiting.splice(at, 1);
        reject(new SnapshotQueryError(ticket.stopped!));
      };
      waiting.push(item);
      next(current);
    });
    ticket.leave = null;
    try {
      return await use(connection);
    } finally {
      current.idle.push(connection);
      const left = running.get(key)! - 1;
      if (left > 0) running.set(key, left);
      else running.delete(key);
      next(current);
    }
  }

  return {
    query(table, sql) {
      const ticket: Ticket = { stopped: null, leave: null };
      let active: DuckDBConnection | null = null;
      const stop = (kind: SnapshotQueryErrorKind) => {
        ticket.stopped ??= kind;
        active?.interrupt();
        ticket.leave?.();
      };
      const run = async ({ api }: Engine, connection: DuckDBConnection, alias: string): Promise<QueryResult> => {
        if (ticket.stopped) throw new SnapshotQueryError(ticket.stopped);
        active = connection;
        const timer = setTimeout(() => stop("timeout"), STATEMENT_TIMEOUT_MS);
        try {
          await connection.run(`USE ${quoteIdent(alias)}`);
          // The whole result is held in memory before it is read, so the cap has to be in the statement.
          const capped = `SELECT * FROM (${sql}) LIMIT ${MAX_ROWS + 1}`;
          const reader = new api.DuckDBResultReader(await execute(api, connection, capped, () => ticket.stopped !== null));
          await reader.readAll();
          const rows = reader.getRows();
          const truncated = rows.length > MAX_ROWS;
          return {
            columns: reader.columnNames(),
            rows: rows.slice(0, MAX_ROWS).map((row) => row.map((value) => plainValue(api, value))),
            ...(truncated && { truncated }),
          };
        } catch (error) {
          throw ticket.stopped ? new SnapshotQueryError(ticket.stopped) : error;
        } finally {
          clearTimeout(timer);
          active = null;
          await connection.run("USE memory").catch(() => undefined);
        }
      };
      const result = engine().then((current) =>
        withTable(current, table, (alias) => withConnection(current, table.key, ticket, (connection) => run(current, connection, alias))),
      );
      return { result, cancel: () => stop("cancelled") };
    },

    async close() {
      if (!started) return;
      const current = await started.catch(() => null);
      started = null;
      if (!current) return;
      await builds;
      for (const connection of [...current.idle, current.admin]) connection.closeSync();
      current.instance.closeSync();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
