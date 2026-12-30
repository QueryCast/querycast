/**
 * DuckDB for local sources. Each data snapshot is kept as the Parquet file it is stored as, and each set of field types
 * over it as a DuckDB file holding the typed table, attached read-only to a single instance, so many reports share one
 * memory limit. The files are a cache: the folder is emptied on first use, and kept while an idle instance is closed.
 */
import { statSync } from "node:fs";
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import type { DuckDBConnection, DuckDBInstance, DuckDBResult } from "@duckdb/node-api";
import { quoteIdent, quoteLiteral } from "../../src/data/tables";
import type { QueryResult } from "../../src/query/result";
import type { Logger } from "../log";
import { nativeDir } from "./nativeDir";
import { createTurns } from "./turns";
import { plainValue } from "./values";

/** Statements at once, over all reports. DuckDB already spreads each one over its threads. */
const CONNECTIONS = 8;
const MAX_WAITING = 1_000;
const MAX_WAITING_PER_WORKSPACE = 100;
const STATEMENT_TIMEOUT_MS = 30_000;
/** An open instance holds its memory and threads, so one nobody uses is closed. */
const IDLE_MS = 60_000;
/** Others wait behind a build: storage can stall, and a tiny Parquet file can hold billions of repeated rows. */
const BUILD_TIMEOUT_MS = 120_000;
export const MAX_ROWS = 50_000;
const MB = 1024 * 1024;
const MAX_RESULT_BYTES = 32 * MB;
const RESULT = "temp.querycast_result";

export type SnapshotQueryErrorKind = "timeout" | "busy" | "cancelled" | "missing" | "too-large" | "result-too-large";

export class SnapshotQueryError extends Error {
  constructor(readonly kind: SnapshotQueryErrorKind) {
    super(`Snapshot query: ${kind}`);
    this.name = "SnapshotQueryError";
  }
}

/** A data snapshot: its columns as text, before any field types apply. */
export type Snapshot = {
  /** Names the content: the same key always holds the same rows. */
  key: string;
  /** Workspaces take turns, so one's work can't hold up the others'. */
  workspaceId: string;
  /** Writes the data snapshot's bytes to `path`, or answers false when it is not stored. */
  download(path: string, signal: AbortSignal): Promise<boolean>;
};

export type SnapshotTable = {
  /** Names the table's content: the same key always holds the same rows and types. */
  key: string;
  snapshot: Snapshot;
  /** The data snapshot's columns the table reads. One it no longer has reads as NULL, as in the browser. */
  columns: string[];
  /** Creates the typed table from the view `rawTable`, which reads the data snapshot. */
  createSql: string;
  rawTable: string;
};

export type RunningQuery = { result: Promise<QueryResult>; cancel(): void };

export type SnapshotEngine = {
  /**
   * Loads DuckDB and answers one small query, so the first person's doesn't wait for it. A compiled server unpacks a
   * 96 MB library first, and a virtual machine that grows its memory on demand can take many seconds over that.
   */
  warm(): Promise<void>;
  query(table: SnapshotTable, sql: string): RunningQuery;
  /** Queries the data snapshot's text columns; `sql` gets what to select from. */
  queryRaw(snapshot: Snapshot, sql: (from: string) => string): RunningQuery;
  /** An empty folder for one uploaded file, where `toParquet` may read. The caller removes it. */
  scratch(): Promise<string>;
  /** Writes what `select` reads to `to`. Both stay inside `folder`, which is all the statement can reach. */
  toParquet(folder: string, select: string, to: string, maxBytes: number, signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
};

export type SnapshotEngineOptions = {
  dir: string;
  memoryMb: number;
  diskMb: number;
  log: Logger;
  buildTimeoutMs?: number;
  idleMs?: number;
  maxRunningPerWorkspace?: number;
  maxWaitingPerWorkspace?: number;
};

type Api = typeof import("@duckdb/node-api") & { bindings: typeof import("@duckdb/node-bindings") };
/** `alias`: the name a typed table's file is attached under; a data snapshot's own file has none. */
type Cached = { path: string; alias?: string; bytes: number; users: number; ready: Promise<void> };
type Waiting = { snapshot: Snapshot; start: (connection: DuckDBConnection) => void };
/** `halted` rejects when the statement is stopped; `leave` takes it out of the queue, and is set only while it waits there. */
type Ticket = { stopped: SnapshotQueryErrorKind | null; halted: Promise<never>; leave: (() => void) | null };

async function within<T>(ms: number, closing: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (closing.aborted) throw new SnapshotQueryError("cancelled");
  const controller = new AbortController();
  const halted = Promise.withResolvers<never>();
  const halt = (kind: SnapshotQueryErrorKind) => {
    controller.abort();
    halted.reject(new SnapshotQueryError(kind));
  };
  const onClose = () => halt("cancelled");
  closing.addEventListener("abort", onClose);
  const timer = setTimeout(() => halt("busy"), ms);
  try {
    return await Promise.race([work(controller.signal), halted.promise]);
  } finally {
    clearTimeout(timer);
    closing.removeEventListener("abort", onClose);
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
  /** Leave at least half the connections and cores open for other workspaces (1 on a 1–2 core host, up to half of `CONNECTIONS`). */
  const maxRunningPerWorkspace =
    options.maxRunningPerWorkspace ?? Math.min(CONNECTIONS / 2, Math.max(1, Math.floor(availableParallelism() / 2)));
  const maxWaitingPerWorkspace = options.maxWaitingPerWorkspace ?? MAX_WAITING_PER_WORKSPACE;
  const threadsFor = (memoryMb: number) => String(Math.min(availableParallelism(), Math.max(1, Math.floor(memoryMb / 256))) + 1);
  const limits = {
    memory_limit: `${Math.floor(options.memoryMb)}MB`,
    max_temp_directory_size: `${Math.floor(options.diskMb)}MB`,
    autoinstall_known_extensions: "false",
    autoload_known_extensions: "false",
    // DuckDB counts the calling thread, which `execute` never lends it.
    threads: threadsFor(options.memoryMb),
    // Without this a few slow statements keep every thread until they finish.
    scheduler_process_partial: "true",
  };
  const cache = new Map<string, Cached>();
  /** Statements running per data snapshot, and per workspace. */
  const running = new Map<string, number>();
  /** Statements waiting per workspace, so one workspace gets "busy" before filling the shared line. */
  const waitingByWorkspace = new Map<string, number>();
  const waiting: Waiting[] = [];
  let sequence = 0;
  const builds = createTurns();
  const stops = new Set<(kind: SnapshotQueryErrorKind) => void>();
  const closing = new AbortController();
  let started: Promise<Engine> | null = null;
  let opened: Engine | null = null;
  let emptied = false;
  let activeWork = 0;
  let drained = Promise.withResolvers<void>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  type Engine = { api: Api; instance: DuckDBInstance; admin: DuckDBConnection; idle: DuckDBConnection[] };

  /** The planner builds every statement; this keeps other files and the network out of reach should one ever go wrong. */
  async function confine(connection: DuckDBConnection, folder = join(dir, "tables")): Promise<void> {
    await connection.run(`SET allowed_directories = [${quoteLiteral(folder)}]`);
    await connection.run("SET enable_external_access = false");
    await connection.run("SET lock_configuration = true");
  }

  async function start(): Promise<Engine> {
    if (!emptied) {
      await rm(dir, { recursive: true, force: true });
      await mkdir(join(dir, "tables"), { recursive: true });
      nativeDir.path = dir;
      emptied = true;
    }
    const api = { ...(await import("@duckdb/node-api")), bindings: (await import("@duckdb/node-bindings")).default };
    const instance = await api.DuckDBInstance.create(":memory:", {
      ...limits,
      temp_directory: join(dir, "spill"),
    });
    const admin = await instance.connect();
    await confine(admin);
    for (const [key, entry] of cache) {
      if (entry.alias && entry.bytes > 0) await attach(admin, entry.path, entry.alias).catch(() => cache.delete(key));
    }
    const idle = await Promise.all(Array.from({ length: CONNECTIONS }, () => instance.connect()));
    return (opened = { api, instance, admin, idle });
  }

  const attach = (admin: DuckDBConnection, path: string, alias: string) => admin.run(`ATTACH ${quoteLiteral(path)} AS ${quoteIdent(alias)} (READ_ONLY)`);

  /** The files stay, and the next start attaches them again. */
  function closeInstance(): void {
    if (!opened) return;
    for (const connection of [...opened.idle, opened.admin]) connection.closeSync();
    opened.instance.closeSync();
    opened = null;
    started = null;
  }

  /** Keeps the instance open. A cancelled statement can leave a shared download or build running, so those count too. */
  async function track<T>(work: () => Promise<T>): Promise<T> {
    clearTimeout(idleTimer);
    activeWork += 1;
    try {
      return await work();
    } finally {
      activeWork -= 1;
      if (activeWork === 0) {
        drained.resolve();
        drained = Promise.withResolvers();
        idleTimer = setTimeout(() => {
          closeInstance();
          options.log.debug("closed the idle query engine");
        }, options.idleMs ?? IDLE_MS);
        idleTimer.unref();
      }
    }
  }

  async function engine(): Promise<Engine> {
    if (closing.signal.aborted) throw new SnapshotQueryError("cancelled");
    started ??= start().catch((error: unknown) => {
      started = null;
      throw error;
    });
    return started;
  }

  /** An instance of its own, closed with the build, so a large one never holds memory afterwards. */
  async function build({ api }: Engine, table: SnapshotTable, raw: string, path: string): Promise<void> {
    const partial = `${path}.partial`;
    const { signal } = closing;
    if (signal.aborted) throw new SnapshotQueryError("cancelled");
    try {
      const instance = await api.DuckDBInstance.create(partial, {
        ...limits,
        temp_directory: `${path}.spill`,
      });
      const connection = await instance.connect();
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        connection.interrupt();
      }, options.buildTimeoutMs ?? BUILD_TIMEOUT_MS);
      try {
        await confine(connection);
        const source = `read_parquet(${quoteLiteral(raw)})`;
        const stored = new Set((await connection.run(`SELECT * FROM ${source} LIMIT 0`)).columnNames().map((name) => name.toLowerCase()));
        const missing = new Map(table.columns.filter((name) => !stored.has(name.toLowerCase())).map((name) => [name.toLowerCase(), name]));
        const columns = ["*", ...[...missing.values()].map((name) => `NULL::VARCHAR AS ${quoteIdent(name)}`)];
        await connection.run(`CREATE TEMP VIEW ${quoteIdent(table.rawTable)} AS SELECT ${columns.join(", ")} FROM ${source}`);
        await execute(api, connection, table.createSql, () => late || signal.aborted);
        await execute(api, connection, "CHECKPOINT", () => late || signal.aborted);
      } catch (error) {
        if (signal.aborted) throw new SnapshotQueryError("cancelled");
        throw late ? new SnapshotQueryError("too-large") : error;
      } finally {
        clearTimeout(timer);
        connection.closeSync();
        instance.closeSync();
      }
      await rename(partial, path);
    } finally {
      await Promise.all([partial, `${partial}.wal`, `${path}.spill`].map((file) => rm(file, { recursive: true, force: true })));
    }
  }

  /** Least recently used first, never one a statement is reading. */
  async function evict({ admin }: Engine): Promise<void> {
    let total = [...cache.values()].reduce((sum, entry) => sum + entry.bytes, 0);
    for (const [key, entry] of cache) {
      if (total <= options.diskMb * MB) return;
      if (entry.users > 0 || entry.bytes === 0) continue;
      cache.delete(key);
      total -= entry.bytes;
      if (entry.alias) await admin.run(`DETACH ${quoteIdent(entry.alias)}`);
      await rm(entry.path, { force: true });
    }
  }

  function add(key: string, entry: Cached, make: () => Promise<void>): Cached {
    entry.ready = track(make);
    entry.ready.catch(async (error: unknown) => {
      // One that took too long would again: keep refusing it instead of holding up everyone's builds each time.
      if (!(error instanceof SnapshotQueryError && error.kind === "too-large") && cache.get(key) === entry) cache.delete(key);
      await rm(entry.path, { force: true }).catch(() => undefined);
    });
    return entry;
  }

  function fetchSnapshot(current: Engine, snapshot: Snapshot): Cached {
    const path = join(dir, "tables", `raw_${++sequence}.parquet`);
    const entry: Cached = { path, bytes: 0, users: 0, ready: Promise.resolve() };
    return add(snapshot.key, entry, async () => {
      if (!(await within(options.buildTimeoutMs ?? BUILD_TIMEOUT_MS, closing.signal, (signal) => snapshot.download(path, signal)))) throw new SnapshotQueryError("missing");
      entry.bytes = (await stat(path)).size;
      await evict(current);
    });
  }

  function buildTable(current: Engine, table: SnapshotTable): Cached {
    const alias = `snapshot_${++sequence}`;
    const path = join(dir, "tables", `${alias}.duckdb`);
    const entry: Cached = { alias, path, bytes: 0, users: 0, ready: Promise.resolve() };
    return add(table.key, entry, () =>
      withSnapshot(current, table.snapshot, null, (raw) =>
        // One at a time: a build may use the whole memory limit.
        builds.run(table.snapshot.workspaceId, async () => {
          // Everyone who asked has gone, as when an editor changes a type again while this one was waiting.
          if (entry.users === 0) {
            cache.delete(table.key);
            throw new SnapshotQueryError("cancelled");
          }
          const startedAt = performance.now();
          await build(current, table, raw, path);
          await attach(current.admin, path, alias);
          entry.bytes = (await stat(path)).size;
          options.log.debug(`prepared a data snapshot in ${Math.round(performance.now() - startedAt)} ms`);
          await evict(current);
        }),
      ),
    );
  }

  async function withCached<T>(key: string, ticket: Ticket | null, make: () => Cached, use: (entry: Cached) => Promise<T>): Promise<T> {
    let entry = cache.get(key);
    if (entry) cache.delete(key);
    else entry = make();
    cache.set(key, entry);
    entry.users += 1;
    try {
      await (ticket ? Promise.race([entry.ready, ticket.halted]) : entry.ready);
      return await use(entry);
    } finally {
      entry.users -= 1;
    }
  }

  const withSnapshot = <T>(current: Engine, snapshot: Snapshot, ticket: Ticket | null, use: (path: string) => Promise<T>): Promise<T> =>
    withCached(snapshot.key, ticket, () => fetchSnapshot(current, snapshot), (entry) => use(entry.path));

  const bump = (counts: Map<string, number>, key: string, by: number) => {
    const left = (counts.get(key) ?? 0) + by;
    if (left > 0) counts.set(key, left);
    else counts.delete(key);
  };

  /** The workspace with the fewest statements running goes first, then its snapshot with the fewest, so nothing busy holds up the rest. */
  function next(current: Engine): void {
    while (waiting.length > 0 && current.idle.length > 0) {
      let pick = -1;
      const load = ({ snapshot }: Waiting) => [running.get(snapshot.workspaceId) ?? 0, running.get(snapshot.key) ?? 0] as const;
      for (let i = 0; i < waiting.length; i++) {
        const [workspace, own] = load(waiting[i]!);
        if (workspace >= maxRunningPerWorkspace) continue;
        if (pick === -1) {
          pick = i;
          continue;
        }
        const [bestWorkspace, bestOwn] = load(waiting[pick]!);
        if (workspace < bestWorkspace || (workspace === bestWorkspace && own < bestOwn)) pick = i;
      }
      if (pick === -1) return;
      const [item] = waiting.splice(pick, 1);
      bump(waitingByWorkspace, item!.snapshot.workspaceId, -1);
      bump(running, item!.snapshot.workspaceId, 1);
      bump(running, item!.snapshot.key, 1);
      item!.start(current.idle.pop()!);
    }
  }

  async function withConnection<T>(current: Engine, snapshot: Snapshot, ticket: Ticket, use: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
    if (ticket.stopped) throw new SnapshotQueryError(ticket.stopped);
    if (waiting.length >= MAX_WAITING || (waitingByWorkspace.get(snapshot.workspaceId) ?? 0) >= maxWaitingPerWorkspace) {
      throw new SnapshotQueryError("busy");
    }
    const connection = await new Promise<DuckDBConnection>((start, reject) => {
      const item = { snapshot, start };
      ticket.leave = () => {
        const at = waiting.indexOf(item);
        if (at === -1) return;
        waiting.splice(at, 1);
        bump(waitingByWorkspace, snapshot.workspaceId, -1);
        reject(new SnapshotQueryError(ticket.stopped!));
      };
      waiting.push(item);
      bump(waitingByWorkspace, snapshot.workspaceId, 1);
      next(current);
    });
    ticket.leave = null;
    try {
      return await use(connection);
    } finally {
      current.idle.push(connection);
      bump(running, snapshot.workspaceId, -1);
      bump(running, snapshot.key, -1);
      next(current);
    }
  }

  /** `prepare` makes ready what the statement reads and passes on the statement to run on `alias`, or on no database. */
  function startStatement(snapshot: Snapshot, prepare: (current: Engine, ticket: Ticket, run: (sql: string, alias?: string) => Promise<QueryResult>) => Promise<QueryResult>): RunningQuery {
    const halt = Promise.withResolvers<never>();
    halt.promise.catch(() => undefined);
    const ticket: Ticket = { stopped: null, halted: halt.promise, leave: null };
    let active: DuckDBConnection | null = null;
    const stop = (kind: SnapshotQueryErrorKind) => {
      ticket.stopped ??= kind;
      halt.reject(new SnapshotQueryError(ticket.stopped));
      active?.interrupt();
      ticket.leave?.();
    };
    stops.add(stop);
    const statement = async ({ api }: Engine, connection: DuckDBConnection, sql: string, alias?: string): Promise<QueryResult> => {
      if (ticket.stopped) throw new SnapshotQueryError(ticket.stopped);
      active = connection;
      const timer = setTimeout(() => stop("timeout"), STATEMENT_TIMEOUT_MS);
      try {
        if (alias) await connection.run(`USE ${quoteIdent(alias)}`);
        const read = async (text: string) => {
          const reader = new api.DuckDBResultReader(await execute(api, connection, text, () => ticket.stopped !== null));
          await reader.readAll();
          return reader;
        };
        // A result is held whole, outside DuckDB's memory limit, before any of it can be read. A table is inside it.
        await read(`CREATE OR REPLACE TEMP TABLE querycast_result AS SELECT * FROM (${sql}) LIMIT ${MAX_ROWS + 1}`);
        const size = await read(`SELECT sum(strlen(row(*COLUMNS(*))::VARCHAR)) FROM ${RESULT}`);
        if (Number(size.getRows()[0]?.[0] ?? 0) > MAX_RESULT_BYTES) throw new SnapshotQueryError("result-too-large");
        const reader = await read(`SELECT * FROM ${RESULT}`);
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
        await connection.run(`DROP TABLE IF EXISTS ${RESULT}`).catch(() => undefined);
        if (alias) await connection.run("USE memory").catch(() => undefined);
      }
    };
    const result = track(async () => {
      const current = await engine();
      return prepare(current, ticket, (sql, alias) => withConnection(current, snapshot, ticket, (connection) => statement(current, connection, sql, alias)));
    }).finally(() => stops.delete(stop));
    return { result, cancel: () => stop("cancelled") };
  }

  return {
    async warm() {
      const folder = await this.scratch();
      const file = join(folder, "warm.parquet");
      try {
        await this.toParquet(folder, "SELECT '2024-01-01' AS day, '1' AS amount", file, MB);
        const table: SnapshotTable = {
          key: "warm table",
          snapshot: { key: "warm", workspaceId: "warm", download: (path) => copyFile(file, path).then(() => true) },
          columns: [],
          rawTable: "warm_raw",
          createSql: "CREATE TABLE warm AS SELECT day::DATE AS day, amount::DOUBLE AS amount FROM warm_raw ORDER BY day",
        };
        await this.query(table, "SELECT day, sum(amount) FROM warm GROUP BY day ORDER BY day").result;
      } finally {
        await rm(folder, { recursive: true, force: true });
      }
    },

    query: (table, sql) =>
      startStatement(table.snapshot, (current, ticket, run) => withCached(table.key, ticket, () => buildTable(current, table), (entry) => run(sql, entry.alias))),

    queryRaw: (snapshot, sql) =>
      startStatement(snapshot, (current, ticket, run) => withSnapshot(current, snapshot, ticket, (path) => run(sql(`read_parquet(${quoteLiteral(path)})`)))),

    async scratch() {
      await track(engine);
      const folder = join(dir, "uploads", String(++sequence));
      await mkdir(folder, { recursive: true });
      return folder;
    },

    async toParquet(folder, select, to, maxBytes, signal) {
      const { api } = await track(engine);
      const memoryMb = Math.max(1, Math.floor(options.memoryMb / 2));
      // Half the memory, so an upload leaves room for the charts being drawn meanwhile.
      const instance = await api.DuckDBInstance.create(":memory:", { ...limits, memory_limit: `${memoryMb}MB`, threads: threadsFor(memoryMb), temp_directory: join(folder, "spill") });
      const connection = await instance.connect();
      const startedAt = performance.now();
      let stopped = false;
      try {
        await confine(connection, folder);
        await execute(api, connection, `COPY (${select}) TO ${quoteLiteral(to)} (FORMAT PARQUET, COMPRESSION ZSTD)`, () => {
          stopped ||= performance.now() - startedAt > (options.buildTimeoutMs ?? BUILD_TIMEOUT_MS) || (statSync(to, { throwIfNoEntry: false })?.size ?? 0) > maxBytes;
          return stopped || Boolean(signal?.aborted);
        });
      } catch (error) {
        if (signal?.aborted) throw new SnapshotQueryError("cancelled");
        throw stopped ? new SnapshotQueryError("too-large") : error;
      } finally {
        connection.closeSync();
        instance.closeSync();
      }
    },

    async close() {
      closing.abort();
      for (const stop of stops) stop("cancelled");
      while (activeWork > 0) await drained.promise;
      clearTimeout(idleTimer);
      closeInstance();
      if (emptied) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}
