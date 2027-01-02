import { type AddressInfo, createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { DatabaseLogin } from "../../src/data/databaseLogin";
import { ConnectionError } from "../live/connectionError";
import { createSqlserverPools } from "./client";
import { checkStatement } from "./statement";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function client(port: number) {
  const pools = createSqlserverPools({ privateNetworks: "allow" });
  cleanups.push(() => pools.close());
  const login: DatabaseLogin = { host: "127.0.0.1", port, database: "d", user: "u", password: "p", sslmode: "disable" };
  return { pools, run: (sql: string) => pools.run("k", login, sql) };
}

const bytes = (...parts: (number | string | Buffer)[]) =>
  Buffer.concat(parts.map((part) => (typeof part === "number" ? Buffer.from([part]) : typeof part === "string" ? Buffer.from(part, "utf16le") : part)));
const u16 = (value: number) => bytes(value & 0xff, value >> 8);
const u32 = (value: number) => bytes(u16(value & 0xffff), u16(value >>> 16));

const REPLY = 4;
const packet = (body: Buffer, last = true) => {
  const length = body.length + 8;
  return bytes(REPLY, last ? 1 : 0, length >> 8, length & 0xff, 0, 0, 1, 0, body);
};
const done = (status = 0) => bytes(0xfd, u16(status), Buffer.alloc(10));
const ATTENTION = 0x20;
const columns = (count: number) => bytes(0x81, u16(count), ...Array.from({ length: count }, () => bytes(u32(0), u16(0), 0x38, 0)));
const row = (...values: number[]) => bytes(0xd1, ...values.map(u32));
const loginAck = bytes(0xad, u16(10), 1, 0x74, 0, 0, 4, 0, 16, 0, 0, 0);

const VERSION = /ProductMajorVersion/;

/** A server that signs anyone in, says it is SQL Server `major`, and answers what follows with `answer`. */
async function fakeServer(major: number, answer: (socket: Socket, sql: string) => void = (socket) => socket.write(packet(done())), signedIn = bytes(loginAck, done())) {
  const statements: string[] = [];
  const server = createServer((socket) => {
    let received = Buffer.alloc(0);
    let message = Buffer.alloc(0);
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      while (received.length >= 8 && received.length >= received.readUInt16BE(2)) {
        const length = received.readUInt16BE(2);
        const [type, status] = received;
        message = Buffer.concat([message, received.subarray(8, length)]);
        received = received.subarray(length);
        if (!(status! & 1)) continue;
        const body = message;
        message = Buffer.alloc(0);
        // The version, then that it doesn't encrypt.
        if (type === 0x12) socket.write(packet(bytes(0, 0, 11, 0, 6, 1, 0, 17, 0, 1, 0xff, 16, 0, 0, 0, 0, 0, 2)));
        else if (type === 0x10) socket.write(packet(signedIn));
        else if (type === 6) {
          statements.push("(attention)");
          // The answer to the statement it stopped, then its own.
          socket.write(bytes(packet(done()), packet(done(ATTENTION))));
        } else {
          const sql = body.subarray(body.readUInt32LE(0)).toString("utf16le");
          statements.push(sql);
          if (VERSION.test(sql)) socket.write(packet(bytes(columns(2), row(major, 3), done())));
          else answer(socket, sql);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => server.close());
  return { statements, port: (server.address() as AddressInfo).port };
}

describe("SQL Server connections", () => {
  it("refuse a version before 2022 before running anything on it", async () => {
    const { port, statements } = await fakeServer(15);
    await expect(client(port).run("SELECT 1").result).rejects.toMatchObject({ kind: "version", message: expect.stringMatching(/SQL Server 2022 or later/) });
    expect(statements.at(-1)).toMatch(VERSION);
  });

  it("don't follow a login the server sends on to an address that isn't allowed", async () => {
    const host = "169.254.169.254";
    const route = bytes(20, u16(5 + host.length * 2), 0, u16(1433), u16(host.length), host, u16(0));
    const { port } = await fakeServer(16, undefined, bytes(loginAck, 0xe3, u16(route.length), route, done()));
    await expect(client(port).run("SELECT 1").result).rejects.toMatchObject({ kind: "blocked_host" });
  });

  it.each([
    { flood: "a long value", start: bytes(0x81, u16(1), u32(0), u16(0), 0xe7, u16(0xffff), Buffer.alloc(5), 0, 0xd1, Buffer.alloc(8, 0xff).fill(0xfe, 0, 1)), more: bytes(u32(4000), Buffer.alloc(4000, "x")), most: 100_000_000 },
    // Each takes many times its size in memory.
    { flood: "tiny rows", start: columns(1), more: Buffer.concat(Array.from({ length: 800 }, () => row(1))), most: 20_000_000 },
  ])("close on a server that answers without end, with $flood", async ({ start, more, most }) => {
    let sent = 0;
    const { port } = await fakeServer(16, (socket, sql) => {
      if (sql !== "SELECT 1") return socket.write(packet(done()));
      const flood = () => {
        while (!socket.destroyed) {
          sent += more.length;
          if (!socket.write(packet(more, false))) break;
        }
      };
      socket.write(packet(start, false));
      socket.on("drain", flood);
      flood();
    });
    await expect(client(port).run("SELECT 1").result).rejects.toMatchObject({ kind: "too_large" });
    expect(sent).toBeLessThan(most);
  });

  it.each([
    ["cuts its reply short", bytes(columns(3), row(1))],
    ["ends a reply inside a row", packet(bytes(columns(3), row(1)))],
    ["answers with an unknown token", packet(bytes(0x01, done()))],
    ["sends a packet shorter than its own header", bytes(REPLY, 1, 0, 2, 0, 0, 1, 0)],
    ["names a column type that doesn't exist", packet(bytes(0x81, u16(1), u32(0), u16(0), 0x01, 0, done()))],
  ])("fail when the server %s and closes", async (_what, reply) => {
    const { port } = await fakeServer(16, (socket, sql) => (sql === "SELECT 1" ? socket.end(reply) : socket.write(packet(done()))));
    await expect(client(port).run("SELECT 1").result).rejects.toBeInstanceOf(ConnectionError);
  });

  it("close when the server sends something no statement waits for", async () => {
    let closed = () => {};
    const dropped = new Promise<void>((resolve) => (closed = resolve));
    const { port } = await fakeServer(16, (socket, sql) => {
      socket.write(packet(done()));
      if (!sql.includes("ROLLBACK")) return;
      socket.on("close", () => closed());
      setTimeout(() => socket.write(bytes(REPLY, 1, 0, 2, 0, 0, 1, 0)), 50);
    });
    await client(port).run("SELECT 1").result;
    await expect(dropped).resolves.toBeUndefined();
  });

  it("stop a cancelled statement on the server, and don't reuse its connection", async () => {
    let started = () => {};
    const running = new Promise<void>((resolve) => (started = resolve));
    const { port, statements } = await fakeServer(16, (socket, sql) => (sql === "SELECT 1" ? started() : socket.write(packet(done()))));
    const { run } = client(port);
    const query = run("SELECT 1");
    const failed = query.result.catch((error: unknown) => error);
    await running;
    query.cancel();
    expect(await failed).toMatchObject({ kind: "cancelled" });
    expect(statements.at(-1)).toBe("(attention)");
    const signIns = () => statements.filter((sql) => VERSION.test(sql)).length;
    const before = signIns();
    await run("SELECT 2").result;
    expect(signIns()).toBe(before + 1);
  });
});

describe("the statement check", () => {
  it.each([
    "DELETE FROM [t]",
    "SELECT 1 DELETE FROM [t]",
    "SELECT 1; DELETE FROM [t]",
    "SELECT 1 SELECT 2",
    "SELECT 1 EXEC sp_who",
    "SELECT * INTO [copy] FROM [t]",
    "WITH x AS (SELECT 1 AS n) UPDATE x SET n = 2",
    "WITH x AS (SELECT 1 AS n) (SELECT 1) MERGE [t] USING x ON 1 = 1 WHEN MATCHED THEN DELETE",
    "SELECT * FROM OPENROWSET(BULK '/etc/passwd', SINGLE_CLOB) AS f",
    "SELECT 1 -- '\nDELETE FROM [t] -- '",
    "SELECT 1 /* ' */ DELETE FROM [t] /* ' */",
    'SELECT "\' DELETE FROM [t] --\'"',
    "SELECT ']' AS [a]]] WAITFOR DELAY '1:00'",
    "SELECT 'unclosed",
  ])("refuses %s", (sql) => {
    expect(() => checkStatement(sql)).toThrow(/Only queries QueryCast builds/);
  });

  it("reads quoted names and text as data", () => {
    expect(() => checkStatement("SELECT [DELETE]]; DROP] AS d0, N'it''s -- ; EXEC' AS d1 FROM [dbo].[t] UNION ALL SELECT 1, 2")).not.toThrow();
  });
});
