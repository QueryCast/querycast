import { type AddressInfo, createServer, type Socket } from "node:net";
import mysql, { type Connection } from "mysql2";
import { afterEach, describe, expect, it } from "vitest";
import { ConnectionError } from "../live/connectionError";
import { createMysqlPools } from "./client";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function client(port: number) {
  const pools = createMysqlPools({ privateNetworks: "allow" });
  cleanups.push(() => pools.close());
  const login = { host: "127.0.0.1", port, database: "d", user: "u", password: "p", sslmode: "disable" as const };
  return { pools, run: (sql: string) => pools.run("k", login, sql) };
}

const COLUMN = { catalog: "def", schema: "", name: "v", orgName: "v", table: "", orgTable: "", characterSet: 255, columnLength: 100, columnType: 253, flags: 0, decimals: 0 };
const CLIENT_SSL = 0x800;
const CLIENT_COMPRESS = 0x20;

/** A server that signs anyone in, says it is `version`, and answers what follows with `answer`. */
async function fakeServer(version: string, answer: (connection: Connection, sql: string) => void = (connection) => connection.writeOk()) {
  const statements: string[] = [];
  const server = mysql.createServer((connection) => {
    connection.on("error", () => undefined);
    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: version,
      connectionId: 1,
      statusFlags: 2,
      characterSet: 255,
      capabilityFlags: 0xffffff & ~CLIENT_SSL & ~CLIENT_COMPRESS,
    });
    // mysql2's server side doesn't restart its packet numbers with each statement.
    const numbered = connection as unknown as { sequenceId: number; _warnPacketsOutOfOrder(): void };
    numbered._warnPacketsOutOfOrder = () => undefined;
    const onStatement = (sql: string) => {
      numbered.sequenceId = 1;
      statements.push(sql);
      const value = sql === "SELECT VERSION()" ? version : sql === "SELECT @@character_set_client" ? "utf8mb4" : null;
      if (value === null) answer(connection, sql);
      else connection.writeTextResult([{ v: value }], [COLUMN]);
    };
    connection.on("query", onStatement);
    // Where it sends SET.
    connection.on("stmt_prepare", onStatement);
  });
  const { _server: listener } = server as unknown as { _server: ReturnType<typeof createServer> };
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => listener.close());
  return { statements, port: (listener.address() as AddressInfo).port };
}

describe("MySQL connections", () => {
  it.each([
    ["5.5.5-10.11.6-MariaDB-1:10.11.6+maria~ubu2204", /MariaDB/],
    ["5.7.44-log", /MySQL 8\.0 or later/],
    ["8.0.18", /8\.0\.19/],
  ])("refuse %s before running anything on it", async (version, message) => {
    const { port, statements } = await fakeServer(version);
    await expect(client(port).run("SELECT 1").result).rejects.toMatchObject({ kind: "version", message: expect.stringMatching(message) });
    expect(statements).toEqual(["SELECT VERSION()"]);
  });

  const packet = (id: number, body: Buffer) => Buffer.concat([Buffer.from([body.length & 0xff, (body.length >> 8) & 0xff, body.length >> 16, id & 0xff]), body]);
  it.each([
    { flood: "large rows", row: Buffer.concat([Buffer.from([0xfd, 0x40, 0x42, 0x0f]), Buffer.alloc(1_000_000, "x")]), most: 100_000_000 },
    // Each takes many times its size in memory.
    { flood: "tiny rows", row: Buffer.from([0xfb]), most: 20_000_000 },
  ])("close on a server that answers without end, with $flood", async ({ row, most }) => {
    let sent = 0;
    const { port } = await fakeServer("8.4.0", (connection, sql) => {
      if (sql !== "SELECT 1") return connection.writeOk();
      const { stream } = connection as unknown as { stream: Socket };
      (connection as unknown as { writeColumns(columns: unknown[]): void }).writeColumns([COLUMN]);
      // The column count, the column and its end took 1 to 3.
      let id = 4;
      const batch = Math.max(1, Math.floor(10_000 / row.length));
      const flood = () => {
        while (!stream.destroyed) {
          const rows = Buffer.concat(Array.from({ length: batch }, () => packet(id++, row)));
          sent += rows.length;
          if (!stream.write(rows)) break;
        }
      };
      stream.on("drain", flood);
      flood();
    });
    await expect(client(port).run("SELECT 1").result).rejects.toMatchObject({ kind: "too_large" });
    expect(sent).toBeLessThan(most);
  });

  it("fail when the server closes after a reply its driver can't make sense of", async () => {
    const { port } = await fakeServer("8.4.0", (connection, sql) => {
      if (sql !== "SELECT 1") return connection.writeOk();
      const { stream } = connection as unknown as { stream: Socket };
      // More columns than follow.
      stream.end(packet(1, Buffer.from([0xfd, 0xff, 0xff, 0xff])));
    });
    await expect(client(port).run("SELECT 1").result).rejects.toBeInstanceOf(ConnectionError);
  });

  it("can't end this process with a malformed packet no statement waits for", async () => {
    let closed = () => {};
    const dropped = new Promise<void>((resolve) => (closed = resolve));
    const { port } = await fakeServer("8.4.0", (connection, sql) => {
      connection.writeOk();
      if (sql !== "ROLLBACK") return;
      const { stream } = connection as unknown as { stream: Socket };
      stream.on("close", () => closed());
      // An error without its number, once the connection is idle.
      setImmediate(() => stream.write(packet(0, Buffer.from([0xff]))));
    });
    await client(port).run("SELECT 1").result;
    await expect(dropped).resolves.toBeUndefined();
  });

  it("stop a cancelled statement on the server, and don't reuse its connection", async () => {
    let started = () => {};
    const running = new Promise<void>((resolve) => (started = resolve));
    let fail = () => {};
    const { port, statements } = await fakeServer("8.4.0", (connection, sql) => {
      if (sql === "SELECT 1") {
        fail = () => connection.writeError({ code: 1317, message: "Query execution was interrupted" });
        return started();
      }
      connection.writeOk();
      if (sql.startsWith("KILL")) fail();
    });
    const { run } = client(port);
    const query = run("SELECT 1");
    const failed = query.result.catch((error: unknown) => error);
    await running;
    query.cancel();
    expect(await failed).toMatchObject({ kind: "cancelled" });
    expect(statements.at(-1)).toBe("KILL QUERY 1");
    const signIns = () => statements.filter((sql) => sql === "SELECT VERSION()").length;
    const before = signIns();
    await run("SELECT 2").result;
    expect(signIns()).toBe(before + 1);
  });

  it("finish replacing a pool when the statements queued on it can't connect", async () => {
    const held: Socket[] = [];
    let dropping = false;
    let allConnected = () => {};
    const connected = new Promise<void>((resolve) => (allConnected = resolve));
    const listener = createServer((socket) => {
      if (dropping) socket.destroy();
      else if (held.push(socket) === 5) allConnected();
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => listener.close());
    const { pools, run } = client((listener.address() as AddressInfo).port);
    const statements = Array.from({ length: 7 }, () => run("SELECT 1").result.catch((error: unknown) => error));
    // Five connect and two wait in the queue.
    await connected;
    const replaced = pools.discard("k");
    dropping = true;
    for (const socket of held) socket.destroy();
    await replaced;
    expect(await Promise.all(statements)).toEqual(Array(7).fill(expect.objectContaining({ kind: "unreachable" })));
  });
});
