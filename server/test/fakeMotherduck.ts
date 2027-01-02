/**
 * Stands in for MotherDuck's PostgreSQL endpoint: TLS only, a token as the password, and DuckDB SQL answered by a
 * DuckDB in memory. It refuses what the endpoint's documentation says it doesn't take, so a client can't come to rely on it.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { DuckDBInstance, DuckDBTypeId, type DuckDBConnection } from "@duckdb/node-api";
import { TIMESTAMP_NS_TYPE } from "../motherduck/client";

export const FAKE_HOST = "pg.test-1-aws.motherduck.com";
export const FAKE_TOKEN = "fake.read_scaling.token";

const OIDS: Partial<Record<DuckDBTypeId, number>> = {
  [DuckDBTypeId.BOOLEAN]: 16,
  [DuckDBTypeId.TINYINT]: 21,
  [DuckDBTypeId.SMALLINT]: 21,
  [DuckDBTypeId.INTEGER]: 23,
  [DuckDBTypeId.BIGINT]: 20,
  [DuckDBTypeId.HUGEINT]: 1700,
  [DuckDBTypeId.UTINYINT]: 21,
  [DuckDBTypeId.USMALLINT]: 23,
  [DuckDBTypeId.UINTEGER]: 20,
  [DuckDBTypeId.UBIGINT]: 1700,
  [DuckDBTypeId.UHUGEINT]: 1700,
  [DuckDBTypeId.DECIMAL]: 1700,
  [DuckDBTypeId.FLOAT]: 700,
  [DuckDBTypeId.DOUBLE]: 701,
  [DuckDBTypeId.DATE]: 1082,
  [DuckDBTypeId.TIMESTAMP]: 1114,
  [DuckDBTypeId.TIMESTAMP_S]: 1114,
  [DuckDBTypeId.TIMESTAMP_MS]: 1114,
  [DuckDBTypeId.TIMESTAMP_NS]: TIMESTAMP_NS_TYPE,
  [DuckDBTypeId.TIMESTAMP_TZ]: 1184,
};

const int32 = (n: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(n);
  return buffer;
};
const int16 = (n: number) => {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(n);
  return buffer;
};
const text = (value: string) => Buffer.from(`${value}\0`);
export const message = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), int32(body.length + 4), body]);
};
const failure = (code: string, detail: string) => message("E", text("SERROR"), text(`C${code}`), text(`M${detail}`), Buffer.from([0]));
const READY = message("Z", Buffer.from("I"));

/** One certificate for `FAKE_HOST`, which is its own authority. */
function certificate(): { key: string; cert: string } {
  const folder = mkdtempSync(join(tmpdir(), "querycast-cert-"));
  try {
    const [key, cert] = [join(folder, "key.pem"), join(folder, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${FAKE_HOST}`, "-addext", `subjectAltName=DNS:${FAKE_HOST}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export type FakeMotherduck = {
  port: number;
  ca: string;
  /** What each connection sent to open its session. */
  startups: Record<string, string>[];
  /** Statements in the order they arrived. */
  statements: string[];
  /** Resolves once a statement containing `part` has arrived. */
  reached(part: string): Promise<void>;
  /** Cancel requests, and whether each came over TLS and named a live connection. */
  cancels: { encrypted: boolean; known: boolean }[];
  /** Runs setup statements on its DuckDB. */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
};

/** `answer` replaces what a statement gets, for a server that misbehaves. Return false to let DuckDB answer. */
export async function startFakeMotherduck(options: { answer?: (sql: string, socket: Socket) => boolean; ignoreCancels?: boolean; timeZone?: string } = {}): Promise<FakeMotherduck> {
  const { key, cert } = certificate();
  const db = await DuckDBInstance.create(":memory:", { threads: "2", memory_limit: "512MB", TimeZone: options.timeZone ?? "UTC" });
  const setup = await db.connect();
  const live = new Map<number, DuckDBConnection>();
  const sockets = new Set<Socket>();
  const fake = { startups: [], statements: [], cancels: [] } as Pick<FakeMotherduck, "startups" | "statements" | "cancels">;
  const waits: { part: string; resolve: () => void }[] = [];
  let nextId = 1;

  async function run(duck: DuckDBConnection, sql: string, socket: TLSSocket): Promise<Buffer> {
    fake.statements.push(sql);
    for (const wait of waits) if (sql.includes(wait.part)) wait.resolve();
    if (options.answer?.(sql, socket)) return new Promise(() => undefined);
    if (/^\s*SET\b/i.test(sql)) return failure("0A000", "Permission Error: Cannot change configuration in SaaS mode");
    try {
      const reader = await duck.runAndReadAll(sql);
      const types = reader.columnTypes();
      const header = message("T", int16(types.length), ...reader.columnNames().flatMap((name, i) =>
        [text(name), int32(0), int16(0), int32(OIDS[types[i]!.typeId] ?? 25), int16(-1), int32(-1), int16(0)]));
      const rows = reader.getRows().map((row) => message("D", int16(row.length), ...row.flatMap((value, i) => {
        if (value === null) return [int32(-1)];
        const written = Buffer.from(typeof value === "boolean" ? (value ? "t" : "f") : types[i]!.typeId === DuckDBTypeId.TIMESTAMP_TZ ? String(value).replace(/\+00:?0*$/, "+00") : String(value));
        return [int32(written.length), written];
      })));
      return Buffer.concat([header, ...rows, message("C", text(`SELECT ${rows.length}`))]);
    } catch (error) {
      return failure("XX000", (error as Error).message);
    }
  }

  function serve(socket: TLSSocket) {
    let pending = Buffer.alloc(0);
    let duck: DuckDBConnection | null = null;
    let id = 0;
    let started = false;
    let parsed = "";
    let turn = Promise.resolve();
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => {
      sockets.delete(socket);
      live.delete(id);
      duck?.interrupt();
      duck?.closeSync();
      duck = null;
    });
    const handle = async (type: string, body: Buffer) => {
      if (type === "p") {
        if (body.subarray(0, -1).toString() !== FAKE_TOKEN) return void socket.end(failure("28P01", "Invalid MotherDuck token"));
        duck = await db.connect();
        id = nextId++;
        live.set(id, duck);
        socket.write(Buffer.concat([message("R", int32(0)), message("K", int32(id), int32(id * 7)), READY]));
      } else if (type === "Q" && duck) {
        socket.write(Buffer.concat([await run(duck, body.subarray(0, -1).toString(), socket), READY]));
      } else if (type === "P") {
        const afterName = body.indexOf(0) + 1;
        parsed = body.subarray(afterName, body.indexOf(0, afterName)).toString();
        socket.write(message("1"));
      } else if (type === "B") socket.write(message("2"));
      else if (type === "E" && duck) socket.write(await run(duck, parsed, socket));
      else if (type === "S") socket.write(READY);
      else if (type === "X") socket.end();
    };
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= (started ? 5 : 8)) {
        const length = started ? pending.readInt32BE(1) + 1 : pending.readInt32BE(0);
        if (pending.length < length) return;
        const frame = pending.subarray(0, length);
        pending = pending.subarray(length);
        if (started) {
          const type = String.fromCharCode(frame[0]!);
          turn = turn.then(() => handle(type, frame.subarray(5)));
        } else if (frame.readInt32BE(4) === 80877102) {
          const target = live.get(frame.readInt32BE(8));
          fake.cancels.push({ encrypted: true, known: target !== undefined && frame.readInt32BE(12) === frame.readInt32BE(8) * 7 });
          if (!options.ignoreCancels) target?.interrupt();
          return void socket.end();
        } else {
          started = true;
          const parts = frame.subarray(8).toString().split("\0");
          fake.startups.push(Object.fromEntries(parts.flatMap((k, i) => (i % 2 === 0 && k ? [[k, parts[i + 1]!]] : []))));
          socket.write(message("R", int32(3)));
        }
      }
    });
  }

  const listen = async (server: ReturnType<typeof createServer>) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  };
  const inner = createTlsServer({ key, cert }, serve);
  const innerPort = await listen(inner);
  const outer = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.once("data", (first: Buffer) => {
      if (first.length !== 8 || first.readInt32BE(4) !== 80877103) {
        if (first.length === 16) fake.cancels.push({ encrypted: false, known: false });
        return void socket.end(failure("28000", "TLS is required"));
      }
      const through = connect(innerPort, "127.0.0.1", () => {
        socket.pipe(through).pipe(socket);
        socket.write("S");
      });
      through.on("error", () => socket.destroy());
      through.on("close", () => socket.destroy());
      socket.on("close", () => through.destroy());
    });
  });

  return {
    ...fake,
    port: await listen(outer),
    ca: cert,
    reached: (part) => new Promise((resolve) => (fake.statements.some((sql) => sql.includes(part)) ? resolve() : waits.push({ part, resolve }))),
    exec: async (sql) => void (await setup.run(sql)),
    async close() {
      for (const socket of sockets) socket.destroy();
      await Promise.all([outer, inner].map((server) => new Promise((resolve) => server.close(resolve))));
      setup.closeSync();
    },
  };
}
