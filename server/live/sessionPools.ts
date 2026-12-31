/**
 * Pools of connections to the databases people connected, for a driver that doesn't pool the way they need: one pool per
 * stored connection, whose statements are read inside a transaction that is always rolled back.
 */
import type { DatabaseLogin } from "../../src/data/databaseLogin";
import type { QueryResult } from "../../src/query/result";
import { ConnectionError } from "./connectionError";
import { resolveAllowedAddress, type PrivateNetworks, type Resolve } from "./network";

export const STATEMENT_TIMEOUT_MS = 60_000;
export const CONNECT_TIMEOUT_MS = 10_000;
/** Per saved connection: the most statements one server sees from this instance at once. The rest queue. */
const POOL_MAX = 5;
const QUEUE_WAIT_MS = STATEMENT_TIMEOUT_MS + CONNECT_TIMEOUT_MS;
const POOL_IDLE_MS = 30_000;
/** A pool connects to the address its host resolved to when it was made; a newer one resolves again (failovers move it). */
const POOL_TTL_MS = 5 * 60_000;
const MAX_POOLS = 50;

export const TIMED_OUT = `The query took longer than ${STATEMENT_TIMEOUT_MS / 1000} seconds. Narrow your filters or show fewer rows.`;
export const TOO_LARGE = "This result is too large to show. Narrow your filters, or show fewer rows, or fewer or shorter fields.";
export const RECEIVING_BUSY = "The server is busy with other large results. Try again in a moment.";
const BUSY = "The database is busy with other queries from this report. Try again in a moment.";

export type Session = {
  query(sql: string): Promise<QueryResult>;
  /** Runs `use` on this connection, and closes it if the server doesn't answer in time. */
  limited<T>(use: () => Promise<T>, timeoutMs?: number): Promise<T>;
  readonly closed: boolean;
  onClosed(listener: () => void): void;
  close(): void;
};

export type SessionEngine<S extends Session> = {
  /** A connection ready for statements. */
  open(address: string, login: DatabaseLogin): Promise<S>;
  readonly begin: string;
  readonly rollback: string;
  /** Asks the server to stop what `session` runs. Best effort. */
  stop(session: S, address: string, login: DatabaseLogin): void;
  /** Throws for anything but one statement that only reads. */
  checkStatement(sql: string): void;
  mapError(error: unknown): ConnectionError;
};

type Pool<S extends Session> = {
  readonly address: string;
  acquire(): Promise<S>;
  /** `broken`: closed instead of kept. */
  release(session: S, broken: boolean): void;
  readonly unused: boolean;
  /** Statements already waiting still run. Resolves once every connection is closed. */
  retire(): Promise<void>;
};

function createPool<S extends Session>(address: string, openReady: () => Promise<S>): Pool<S> {
  type Waiter = { resolve(session: S): void; reject(error: unknown): void; timer: ReturnType<typeof setTimeout> };
  const idle = new Map<S, ReturnType<typeof setTimeout>>();
  const waiting: Waiter[] = [];
  let open = 0;
  let whenEmpty: (() => void) | null = null;

  function drop(session: S) {
    clearTimeout(idle.get(session));
    idle.delete(session);
    session.onClosed(() => {});
    session.close();
    freed();
  }

  /** A place is free: for whoever has waited longest. */
  function freed() {
    open -= 1;
    const next = waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      openOne().then(next.resolve, next.reject);
    } else if (open === 0) whenEmpty?.();
  }

  async function openOne(): Promise<S> {
    open += 1;
    try {
      return await openReady();
    } catch (error) {
      freed();
      throw error;
    }
  }

  return {
    address,
    get unused() {
      return open === 0;
    },
    async acquire() {
      for (const [session, timer] of idle) {
        clearTimeout(timer);
        idle.delete(session);
        session.onClosed(() => {});
        return session;
      }
      if (open < POOL_MAX) return openOne();
      return new Promise((resolve, reject) => {
        const waiter: Waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            waiting.splice(waiting.indexOf(waiter), 1);
            reject(new ConnectionError("busy", BUSY));
          }, QUEUE_WAIT_MS),
        };
        waiting.push(waiter);
      });
    },
    release(session, broken) {
      if (broken || session.closed) return drop(session);
      const next = waiting.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(session);
        return;
      }
      if (whenEmpty) return drop(session);
      idle.set(session, setTimeout(() => drop(session), POOL_IDLE_MS));
      session.onClosed(() => drop(session));
    },
    retire() {
      return new Promise((resolve) => {
        whenEmpty = resolve;
        if (open === 0) resolve();
        for (const session of [...idle.keys()]) drop(session);
      });
    },
  };
}

export type RunningQuery = {
  result: Promise<QueryResult>;
  /** Asks the server to stop the statement; its connection is freed only once it has stopped. */
  cancel(): void;
};

export type SessionPools = {
  readonly privateNetworks: PrivateNetworks;
  /** Runs `sql` read-only; the rows are capped at `MAX_ROWS`. */
  run(key: string, login: DatabaseLogin, sql: string): RunningQuery;
  /** A short read-only session for setup: listing tables, reading a table's columns. */
  withSession<T>(key: string, login: DatabaseLogin, use: (session: Pick<Session, "query">) => Promise<T>): Promise<T>;
  /** Closes the pool for `key` once its running statements finish. */
  discard(key: string): Promise<void>;
  close(): Promise<void>;
};

/** One pool per stored connection (its key changes whenever the login does), least recently used closed first. */
export function createSessionPools<S extends Session>(engine: SessionEngine<S>, options: { privateNetworks: PrivateNetworks; resolve?: Resolve }): SessionPools {
  const pools = new Map<string, { pool: Pool<S>; madeAtMs: number }>();
  const opening = new Map<string, Promise<Pool<S>>>();

  function retire(key: string): Promise<void> {
    const entry = pools.get(key);
    pools.delete(key);
    return entry ? entry.pool.retire() : Promise.resolve();
  }

  function poolFor(key: string, login: DatabaseLogin): Promise<Pool<S>> {
    const existing = pools.get(key);
    if (existing && Date.now() - existing.madeAtMs < POOL_TTL_MS) {
      pools.delete(key);
      pools.set(key, existing);
      return Promise.resolve(existing.pool);
    }
    // Statements that arrive while the host resolves share the one pool it makes, so POOL_MAX holds.
    let pending = opening.get(key);
    if (!pending) {
      if (existing) void retire(key);
      pending = openPool(key, login).finally(() => opening.delete(key));
      opening.set(key, pending);
    }
    return pending;
  }

  async function openPool(key: string, login: DatabaseLogin): Promise<Pool<S>> {
    const address = await resolveAllowedAddress(login.host, options.privateNetworks, options.resolve);
    const pool = createPool(address, () => engine.open(address, login));
    pools.set(key, { pool, madeAtMs: Date.now() });
    while (pools.size > MAX_POOLS) void retire(pools.keys().next().value!);
    return pool;
  }

  /** Runs `use` in a read-only transaction. `onReady` gets the connection once its statement can be stopped. */
  async function transact<T>(key: string, login: DatabaseLogin, use: (session: S, pool: Pool<S>) => Promise<T>, mustClose = () => false): Promise<T> {
    let pool: Pool<S> | null = null;
    let session: S | null = null;
    let finished = false;
    try {
      pool = await poolFor(key, login);
      session = await pool.acquire();
      const held = session;
      const from = pool;
      const result = await held.limited(async () => {
        await held.query(engine.begin);
        return use(held, from);
      });
      finished = true;
      return result;
    } catch (error) {
      // A pool that couldn't connect is dropped, so the next attempt resolves the host again.
      if (pool && !session && pool.unused && pools.get(key)?.pool === pool) void retire(key);
      throw engine.mapError(error);
    } finally {
      if (pool && session) {
        const held = session;
        const kept = finished && !mustClose() && (await held.limited(() => held.query(engine.rollback), CONNECT_TIMEOUT_MS).then(() => true, () => false));
        pool.release(held, !kept || mustClose());
      }
    }
  }

  return {
    privateNetworks: options.privateNetworks,

    run(key, login, sql) {
      let cancelled = false;
      let stop: (() => void) | null = null;
      const result = (async () => {
        engine.checkStatement(sql);
        return transact(
          key,
          login,
          async (session, pool) => {
            if (cancelled) throw new ConnectionError("cancelled", "The query was cancelled.");
            stop = () => engine.stop(session, pool.address, login);
            try {
              return await session.query(sql);
            } finally {
              stop = null;
            }
          },
          // A request to stop may arrive late, and must not stop whatever this connection would run next.
          () => cancelled,
        );
      })();
      return {
        result,
        cancel() {
          if (cancelled) return;
          cancelled = true;
          stop?.();
        },
      };
    },

    withSession: (key, login, use) => transact(key, login, (session) => use(session)),

    discard: retire,

    async close() {
      await Promise.allSettled(opening.values());
      await Promise.all([...pools.keys()].map(retire));
    },
  };
}
