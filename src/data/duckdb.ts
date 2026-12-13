/**
 * Result conversion everything downstream relies on: BIGINT/HUGEINT/DECIMAL -> number; DATE -> "YYYY-MM-DD"; TIMESTAMP ->
 * "YYYY-MM-DDTHH:mm:ss" (+ ".SSS" only when non-zero), naive, no zone. Timestamps are strings rather than epoch ms so they
 * round-trip into FilterClause (ISO strings) unchanged.
 */
import type { AsyncDuckDB, AsyncDuckDBConnection } from "@duckdb/duckdb-wasm";
import type { QueryResult } from "../query/result";
import { shouldRegisterAsBuffer } from "./fileSource";

export type { QueryResult } from "../query/result";

let dbPromise: Promise<AsyncDuckDB> | null = null;
let connPromise: Promise<AsyncDuckDBConnection> | null = null;

export function getDb(): Promise<AsyncDuckDB> {
  dbPromise ??= boot().catch((e) => {
    dbPromise = null; // allow retry
    throw e;
  });
  return dbPromise;
}

export const DUCKDB_EXTENSION_BASE_PATH = "/assets/duckdb-extensions";

/** Extensions come from our own origin: automatic downloads from extensions.duckdb.org are turned off. */
export function extensionInitSql(origin: string): string[] {
  const repo = `${origin.replace(/\/+$/, "")}${DUCKDB_EXTENSION_BASE_PATH}`;
  const quoted = `'${repo.replaceAll("'", "''")}'`;
  return [
    `SET custom_extension_repository = ${quoted}`,
    `SET autoinstall_extension_repository = ${quoted}`,
    `SET autoinstall_known_extensions = false`,
    `SET autoload_known_extensions = false`,
    `LOAD parquet`,
  ];
}

async function boot(): Promise<AsyncDuckDB> {
  const { duckdb, DUCKDB_BUNDLES } = await import("./duckdbBundles");
  const bundle = await duckdb.selectBundle(DUCKDB_BUNDLES);
  const worker = new Worker(bundle.mainWorker!);
  const db = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING), worker);
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  await db.open({ query: { castBigIntToDouble: true, castDecimalToDouble: true } });
  if (typeof globalThis.location !== "undefined" && /^https?:$/i.test(globalThis.location.protocol)) {
    const conn = await db.connect();
    try {
      for (const sql of extensionInitSql(globalThis.location.origin)) {
        await conn.query(sql);
      }
    } finally {
      await conn.close();
    }
  }
  return db;
}

function getConnection(): Promise<AsyncDuckDBConnection> {
  connPromise ??= getDb()
    .then((db) => db.connect())
    .catch((e) => {
      connPromise = null;
      throw e;
    });
  return connPromise;
}

export async function query(sql: string): Promise<QueryResult> {
  const conn = await getConnection();
  const table = await conn.query(sql);
  return arrowToPlain(table);
}

export async function exec(sql: string): Promise<void> {
  const conn = await getConnection();
  await conn.query(sql);
}

// Arrow Type enum ids (avoids a runtime import of apache-arrow, which is only a transitive dependency).
const T_DATE = 8;
const T_TIMESTAMP = 10;

type ArrowVector = { get(i: number): unknown; type: { typeId: number }; length: number };
type ArrowTable = {
  numRows: number;
  schema: { fields: { name: string }[] };
  getChildAt(i: number): ArrowVector | null;
};

function isoDate(ms: number): string | null {
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}
function isoTimestamp(ms: number): string | null {
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().replace(/\.000Z$/, "").replace(/Z$/, "");
}

function converterFor(typeId: number): (v: unknown) => unknown {
  switch (typeId) {
    case T_DATE:
      return (v) => (v == null ? null : isoDate(Number(v)));
    case T_TIMESTAMP:
      return (v) => (v == null ? null : isoTimestamp(Number(v)));
    default:
      return (v) => {
        if (v == null) return null;
        if (typeof v === "bigint") return Number(v);
        if (typeof v === "object" && v !== null && "toJSON" in v && typeof v.toJSON === "function") {
          return v.toJSON();
        }
        return v;
      };
  }
}

export function arrowToPlain(table: unknown): QueryResult {
  const t = table as ArrowTable;
  const columns = t.schema.fields.map((f) => f.name);
  const vectors = columns.map((_, i) => t.getChildAt(i));
  const converters = vectors.map((v) => converterFor(v?.type.typeId ?? -1));
  const rows: unknown[][] = new Array(t.numRows);
  for (let r = 0; r < t.numRows; r++) {
    const row = new Array(columns.length);
    for (let c = 0; c < columns.length; c++) row[c] = converters[c]!(vectors[c]!.get(r));
    rows[r] = row;
  }
  return { columns, rows };
}

/** Small files are copied in as a buffer (faster to read); big local CSVs stay a lazily read handle. See `fileSource.ts`. */
export async function registerBrowserFile(name: string, file: File): Promise<void> {
  const [duckdb, db] = await Promise.all([import("@duckdb/duckdb-wasm"), getDb()]);
  if (shouldRegisterAsBuffer(file)) {
    await db.registerFileBuffer(name, new Uint8Array(await file.arrayBuffer()));
    return;
  }
  await db.registerFileHandle(name, file, duckdb.DuckDBDataProtocol.BROWSER_FILEREADER, true);
}

export async function dropBrowserFile(name: string): Promise<void> {
  try {
    const db = await getDb();
    await db.dropFile(name);
  } catch {
    // already gone
  }
}
