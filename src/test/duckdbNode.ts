import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as duckdb from "@duckdb/duckdb-wasm/blocking";
import { arrowToPlain, type QueryResult } from "../data/duckdb";

// Blocking Node DuckDB-WASM instance shared per test file; each withCatalog call gets an isolated catalog.
const require = createRequire(import.meta.url);
const bundle = {
  mvp: {
    mainModule: require.resolve("@duckdb/duckdb-wasm/dist/duckdb-mvp.wasm"),
    mainWorker: require.resolve("@duckdb/duckdb-wasm/dist/duckdb-node-mvp.worker.cjs"),
  },
};

let instance: Promise<duckdb.DuckDBBindings> | null = null;
let catalogSeq = 0;

function engineInstance(): Promise<duckdb.DuckDBBindings> {
  instance ??= (async () => {
    const db = await duckdb.createDuckDB(bundle, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
    await db.instantiate();
    db.open({ query: { castBigIntToDouble: true, castDecimalToDouble: true } });
    return db;
  })();
  return instance;
}

export type TestEngine = {
  file(name: string): string;
  query(sql: string): Promise<QueryResult>;
  exec(sql: string): Promise<void>;
  takeFile(name: string): Promise<Uint8Array>;
  putFile(name: string, bytes: Uint8Array): Promise<void>;
};

export async function withCatalog<T>(run: (engine: TestEngine) => Promise<T>): Promise<T> {
  const db = await engineInstance();
  const connection = db.connect();
  const catalog = `test_${++catalogSeq}`;
  const dir = mkdtempSync(join(tmpdir(), "querycast-duckdb-"));
  connection.query(`ATTACH ':memory:' AS ${catalog}`);
  connection.query(`USE ${catalog}`);
  try {
    return await run({
      file: (name) => join(dir, name),
      query: async (sql) => arrowToPlain(connection.query(sql)),
      exec: async (sql) => {
        connection.query(sql);
      },
      takeFile: async (name) => {
        const bytes = db.copyFileToBuffer(name);
        db.dropFile(name);
        return bytes;
      },
      putFile: async (name, bytes) => {
        db.registerFileBuffer(name, bytes);
      },
    });
  } finally {
    connection.query("USE memory");
    connection.query(`DETACH ${catalog}`);
    connection.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
