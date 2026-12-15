import { mkdtempSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as duckdb from "@duckdb/node-api";
import { plainValue } from "../../server/duckdb/values";
import type { QueryResult } from "../query/result";

let instance: Promise<duckdb.DuckDBInstance> | null = null;
let catalogSeq = 0;

export type TestCatalog = {
  query(sql: string): Promise<QueryResult>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
};

/** An empty catalog of its own in the DuckDB the test file shares, answering as the server does. */
export async function openCatalog(): Promise<TestCatalog> {
  instance ??= duckdb.DuckDBInstance.create(":memory:");
  const connection = await (await instance).connect();
  const catalog = `test_${++catalogSeq}`;
  await connection.run(`ATTACH ':memory:' AS ${catalog}`);
  await connection.run(`USE ${catalog}`);
  return {
    async query(sql) {
      const result = await connection.runAndReadAll(sql);
      return { columns: result.columnNames(), rows: result.getRows().map((row) => row.map((value) => plainValue(duckdb, value))) };
    },
    async exec(sql) {
      await connection.run(sql);
    },
    async close() {
      await connection.run("USE memory");
      await connection.run(`DETACH ${catalog}`);
      connection.closeSync();
    },
  };
}

export type TestEngine = Pick<TestCatalog, "query" | "exec"> & {
  /** Where a statement can write a file called `name`. */
  file(name: string): string;
  takeFile(path: string): Promise<Uint8Array>;
  /** Returns the path a statement reads it from. */
  putFile(name: string, bytes: Uint8Array): Promise<string>;
};

export async function withCatalog<T>(run: (engine: TestEngine) => Promise<T>): Promise<T> {
  const catalog = await openCatalog();
  const dir = mkdtempSync(join(tmpdir(), "querycast-duckdb-"));
  try {
    return await run({
      ...catalog,
      file: (name) => join(dir, name),
      takeFile: async (path) => new Uint8Array(await readFile(path)),
      async putFile(name, bytes) {
        await writeFile(join(dir, name), bytes);
        return join(dir, name);
      },
    });
  } finally {
    await catalog.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
