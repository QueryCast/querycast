import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { clickhouseAdmin, testClickHouse } from "../test/clickhouse";
import { createClickHouseServers, listRelations, MAX_ROWS, type ClickHouseServers } from "./client";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function openServers(privateNetworks: "allow" | "deny" = "allow"): ClickHouseServers {
  const servers = createClickHouseServers({ privateNetworks });
  cleanups.push(() => servers.close());
  return servers;
}

async function listen(answer: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, database: "d", user: "u", password: "the-password" };
}

const HEADER = '["n"]\n["UInt8"]\n';
const failure = (result: Promise<unknown>) => result.then(() => null, (error: unknown) => error);

describe("A server that answers as ClickHouse would not", () => {
  it("is never followed to another address", async () => {
    let reached = false;
    const inner = await listen((_request, response) => {
      reached = true;
      response.end(`${HEADER}[1]\n`);
    });
    const outer = await listen((_request, response) => response.writeHead(307, { location: inner.url }).end());
    expect(await failure(openServers().run("k", outer, "SELECT 1").result)).toMatchObject({ kind: "unreachable" });
    expect(reached).toBe(false);
  });

  it.each([
    ["an error in the body of a 200 response", `${HEADER}[1]\nCode: 241. DB::Exception: Memory limit exceeded: secret_table`, { kind: "too_large", detail: expect.stringContaining("secret_table") }],
    ["an error after more rows than are kept", `${HEADER}${"[1]\n".repeat(MAX_ROWS + 1)}Code: 241. DB::Exception: Memory limit exceeded: secret_table`, { kind: "too_large" }],
    ["a page of another program", "<html>hello</html>", { kind: "unreachable" }],
    ["a row with the wrong number of values", `${HEADER}[1, 2]\n`, { kind: "unreachable" }],
    ["nothing", "", { kind: "unreachable" }],
  ])("fails with a message of ours on %s", async (_what, body, expected) => {
    const connection = await listen((_request, response) => response.end(body));
    const error = await failure(openServers().run("k", connection, "SELECT 1").result);
    expect(error).toMatchObject(expected);
    expect((error as Error).message).not.toMatch(/secret_table|the-password/);
  });

  it("is cut off when it answers without end", async () => {
    let sent = 0;
    const connection = await listen((_request, response) => {
      const chunk = Buffer.alloc(1_000_000, "x");
      const flood = () => {
        while (!response.destroyed) {
          sent += chunk.length;
          if (!response.write(chunk)) break;
        }
      };
      response.on("drain", flood);
      flood();
    });
    await expect(openServers().run("k", connection, "SELECT 1").result).rejects.toMatchObject({ kind: "too_large" });
    expect(sent).toBeLessThan(100_000_000);
  });

  it("gets no more rows shown than the limit, though it ignores its own", async () => {
    const connection = await listen((_request, response) => response.end(HEADER + "[1]\n".repeat(MAX_ROWS + 500)));
    const result = await openServers().run("k", connection, "SELECT 1").result;
    expect(result.rows).toHaveLength(MAX_ROWS);
    expect(result.truncated).toBe(true);
  });

  it("is not reached at all on a private address where those are refused", async () => {
    let reached = false;
    const connection = await listen((_request, response) => {
      reached = true;
      response.end();
    });
    expect(await failure(openServers("deny").run("k", connection, "SELECT 1").result)).toMatchObject({ kind: "blocked_host" });
    expect(reached).toBe(false);
  });
});

describe("A connection being replaced", () => {
  it("still answers its running and queued statements", async () => {
    const held: ServerResponse[] = [];
    let release = false;
    const allRunning = Promise.withResolvers<void>();
    const connection = await listen((_request, response) => {
      if (release) return response.end(`${HEADER}[1]\n`);
      if (held.push(response) === 5) allRunning.resolve();
    });
    const servers = openServers();
    // Five run and two wait for one to end.
    const statements = Array.from({ length: 7 }, () => servers.run("k", connection, "SELECT 1").result);
    await allRunning.promise;
    await servers.discard("k");
    release = true;
    for (const response of held) response.end(`${HEADER}[1]\n`);
    expect(await Promise.all(statements)).toHaveLength(7);
  });
});

const connection = testClickHouse("default");

describe.skipIf(!connection)("Against a real ClickHouse", () => {
  const admin = (sql: string) => clickhouseAdmin(connection!, sql);

  it("only ever reads: writes, a second statement and settings of a statement's own all fail and change nothing", async () => {
    await admin("CREATE OR REPLACE TABLE querycast_test_reads ENGINE = MergeTree ORDER BY n AS SELECT 1 AS n");
    cleanups.push(() => admin("DROP TABLE querycast_test_reads"));
    const servers = openServers();
    const attempt = (sql: string) => failure(servers.run("k", connection!, sql).result);
    expect(await attempt("INSERT INTO querycast_test_reads VALUES (2)")).toMatchObject({ kind: "invalid_query" });
    expect(await attempt("SELECT 1; DROP TABLE querycast_test_reads")).toMatchObject({ kind: "invalid_query" });
    expect(await attempt("WITH 2 AS n INSERT INTO querycast_test_reads SELECT n")).not.toBeNull();
    expect(await attempt("SELECT 1 SETTINGS readonly = 0")).not.toBeNull();
    expect(await attempt("SELECT 1 INTO OUTFILE '/tmp/querycast_test'")).not.toBeNull();
    expect((await servers.run("k", connection!, "SELECT count() FROM querycast_test_reads").result).rows).toEqual([[1]]);
  });

  it("reads as a user limited to readonly = 2, and says what to change for one locked to readonly = 1", async () => {
    for (const level of [1, 2]) await admin(`CREATE USER OR REPLACE querycast_test_ro${level} IDENTIFIED WITH sha256_password BY 'pw' SETTINGS readonly = ${level}`);
    cleanups.push(() => admin("DROP USER querycast_test_ro1, querycast_test_ro2"));
    const servers = openServers();
    const as = (user: string) => servers.run(user, { ...connection!, user, password: "pw" }, "SELECT 1").result;
    expect((await as("querycast_test_ro2")).rows).toEqual([[1]]);
    expect(await failure(as("querycast_test_ro1"))).toMatchObject({ kind: "no_access", message: expect.stringContaining("readonly = 2") });
    expect(await failure(as("querycast_test_nobody"))).toMatchObject({ kind: "auth_failed" });
  });

  it("stops the query on the server when it is cancelled", async () => {
    const marker = "querycast_test_cancel";
    const running = async () => Number(await admin(`SELECT count() FROM system.processes WHERE query LIKE '%${marker}%' AND query NOT LIKE '%system.processes%'`));
    const until = async (count: number) => {
      const deadline = Date.now() + 4000;
      // oxlint-disable-next-line querycast/no-polling-loop-in-tests -- ClickHouse has no event for a query starting or stopping
      while ((await running()) !== count && Date.now() < deadline);
      expect(await running()).toBe(count);
    };
    const query = openServers().run("k", connection!, `SELECT sum(cityHash64(number)) AS ${marker} FROM numbers(1000000000000)`);
    const outcome = failure(query.result);
    await until(1);
    query.cancel();
    expect(await outcome).toMatchObject({ kind: "cancelled" });
    await until(0);
  });

  it("cuts a long result at the row limit and says so", async () => {
    const result = await openServers().run("k", connection!, "SELECT number FROM numbers(1000000)").result;
    expect(result.rows).toHaveLength(MAX_ROWS);
    expect(result.truncated).toBe(true);
    const whole = await openServers().run("k", connection!, `SELECT number FROM numbers(${MAX_ROWS})`).result;
    expect(whole.truncated).toBeUndefined();
  });

  it("lists tables and views, the connection's own database first", async () => {
    await admin("CREATE DATABASE IF NOT EXISTS aa_querycast_test");
    cleanups.push(() => admin("DROP DATABASE aa_querycast_test"));
    await admin("CREATE TABLE aa_querycast_test.t (n Int8) ENGINE = Memory");
    await admin("CREATE OR REPLACE VIEW querycast_test_view AS SELECT 1 AS n");
    cleanups.push(() => admin("DROP VIEW querycast_test_view"));
    const servers = openServers();
    const relations = await listRelations((sql) => servers.run("k", connection!, sql).result, "default");
    const paths = relations.map((r) => `${r.schema}.${r.name}`);
    expect(relations).toContainEqual({ schema: "default", name: "querycast_test_view", kind: "view" });
    expect(paths.indexOf("default.querycast_test_view")).toBeLessThan(paths.indexOf("aa_querycast_test.t"));
    expect(paths.some((path) => path.startsWith("system."))).toBe(false);
  });
});
