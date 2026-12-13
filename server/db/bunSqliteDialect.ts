/** Kysely's stock SqliteDialect expects better-sqlite3's API. One connection, one query at a time, as SQLite wants. */

import { Database as BunDatabase } from "bun:sqlite";
import {
  CompiledQuery,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type Dialect,
  type DialectAdapter,
  type Driver,
  type Kysely,
  type QueryCompiler,
  type QueryResult,
  type TransactionSettings,
} from "kysely";

export const BUSY_TIMEOUT_MS = 5000;

export type BunSqliteDialectConfig = {
  path: string;
};

export class BunSqliteDialect implements Dialect {
  constructor(private readonly config: BunSqliteDialectConfig) {}
  createDriver(): Driver {
    return new BunSqliteDriver(this.config);
  }
  createQueryCompiler(): QueryCompiler {
    return new SqliteQueryCompiler();
  }
  createAdapter(): DialectAdapter {
    return new SqliteAdapter();
  }
  createIntrospector(db: Kysely<any>): DatabaseIntrospector {
    return new SqliteIntrospector(db);
  }
}

class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async lock(): Promise<() => void> {
    let release!: () => void;
    const previous = this.tail;
    this.tail = new Promise<void>((resolve) => (release = resolve));
    await previous;
    return release;
  }
}

class BunSqliteDriver implements Driver {
  private db!: BunDatabase;
  private connection!: BunSqliteConnection;
  private readonly mutex = new Mutex();
  private release: (() => void) | undefined;

  constructor(private readonly config: BunSqliteDialectConfig) {}

  async init(): Promise<void> {
    this.db = new BunDatabase(this.config.path);
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA foreign_keys = ON");
    this.db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    this.db.run("PRAGMA synchronous = NORMAL");
    this.connection = new BunSqliteConnection(this.db);
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    this.release = await this.mutex.lock();
    return this.connection;
  }

  // IMMEDIATE takes the write lock up front, so a transaction never fails halfway with SQLITE_BUSY when it upgrades.
  async beginTransaction(connection: DatabaseConnection, _settings: TransactionSettings): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("begin immediate"));
  }
  async commitTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("commit"));
  }
  async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("rollback"));
  }

  async releaseConnection(): Promise<void> {
    this.release?.();
    this.release = undefined;
  }

  async destroy(): Promise<void> {
    this.db?.close();
  }
}

class BunSqliteConnection implements DatabaseConnection {
  constructor(private readonly db: BunDatabase) {}

  async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
    const statement = this.db.prepare(compiled.sql);
    try {
      const params = compiled.parameters as never[];
      if (statement.columnNames.length > 0) {
        return { rows: statement.all(...params) as R[] };
      }
      const result = statement.run(...params);
      return {
        rows: [],
        numAffectedRows: BigInt(result.changes),
        insertId: BigInt(result.lastInsertRowid),
      };
    } finally {
      // bun:sqlite's close() uses sqlite3_close_v2, which keeps file handles open until every statement is finalized
      // (causing EBUSY on Windows when a directory is removed right after close).
      statement.finalize();
    }
  }

  // eslint-disable-next-line require-yield -- Kysely's interface needs a generator; streaming is unsupported
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("The bun:sqlite dialect does not support streaming queries.");
  }
}
